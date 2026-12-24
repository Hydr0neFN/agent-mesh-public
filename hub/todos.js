// The owner's backlog. Session writes can park work or report a result, but only the owner closes a todo.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { HttpError, registerPublicRoute } from './auth.js'
import { EFFORTS, MODEL_RE } from './control.js'
import { redact } from '../lib/transcript.js'

const ID_RE = /^td_[0-9a-f]{12}$/
const SEND_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_QUESTIONS = 10, MAX_OPTIONS = 6, MAX_SENDS = 20
const NODE_RE = /^[A-Za-z0-9._-]{1,64}$/
const STATUSES = new Set(['open', 'done', 'dropped'])
const MAX_NOTIFY_AT = 4_102_444_800_000   // 2100-01-01 UTC
const notifyAt = v => Number.isInteger(v) && v > 0 && v < MAX_NOTIFY_AT
const DAY = 24 * 3600_000
const KEY_MS = 10 * 60_000
const MAX_ITEMS = 300, MAX_NODE_OPEN = 30, MAX_SESSION_ADDS = 10, MAX_NODE_ADDS = 30, MAX_RUNS = 20
const bad = (code, message) => new HttpError(400, code, message)
const full = message => new HttpError(409, 'todo_full', message)
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v)
const text = (v, min, max) => typeof v === 'string' && v.length >= min && v.length <= max
// a CLI todo ('node') is the node's: the conversation it may name only says where the answers go by default
const sameOrigin = (a, b) => a.kind === b.kind && (a.kind === 'owner' || (a.node === b.node && (a.kind === 'node' || a.conv === b.conv)))
const kept = (item, t) => item.status === 'open' || item.closed_at >= t - 30 * DAY
const nodeOpen = (items, node) => items.filter(it => it.status === 'open' && it.origin.kind !== 'owner' && it.origin.node === node).length

function targetOf(value, sessionNode, allowMode) {
  if (!object(value)) throw bad('bad_target', 'target must be an object')
  const { node = sessionNode, dir, model, effort, mode } = value
  if ((node !== undefined && (typeof node !== 'string' || !NODE_RE.test(node))) ||
      (dir !== undefined && !text(dir, 1, 400)) ||
      (model !== undefined && (typeof model !== 'string' || !MODEL_RE.test(model))) ||
      (effort !== undefined && !EFFORTS.has(effort)) ||
      (allowMode && mode !== undefined && mode !== 'headless' && mode !== 'window')) {
    throw bad('bad_target', 'invalid todo target')
  }
  return { ...(node !== undefined ? { node } : {}), ...(dir !== undefined ? { dir } : {}),
    ...(model !== undefined ? { model } : {}), ...(effort !== undefined ? { effort } : {}),
    ...(allowMode && mode !== undefined ? { mode } : {}) }
}

function fields(body, { adding = false, sessionNode, allowMode = true } = {}) {
  const out = {}
  if (adding || body.title !== undefined) {
    const title = typeof body.title === 'string' ? body.title.replace(/\r\n|[\r\n\u2028\u2029]/g, ' ')
      .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '').trim() : ''
    if (!text(title, 1, 160)) throw bad('bad_title', 'title must be 1 to 160 characters')
    out.title = title
  }
  if (body.handoff !== undefined) {
    if (typeof body.handoff !== 'string') throw bad('bad_handoff', 'handoff must be a string')
    if (body.handoff.length > 8000) throw bad('handoff_too_long', 'handoff must be at most 8000 characters')
    out.handoff = body.handoff
  }
  if (allowMode && body.notify_at !== undefined && !(adding && body.notify_at === null)) {
    if (body.notify_at !== null && !notifyAt(body.notify_at)) throw bad('bad_notify_at', 'notify_at must be a UTC time in ms, or null')
    out.notify_at = body.notify_at
  }
  if (!adding && body.target === null) out.target = {}
  else if (adding || body.target !== undefined) out.target = targetOf(body.target === undefined ? {} : body.target, sessionNode, allowMode)
  return out
}

// One line each: agent text must not be able to fake a frame line of the message the hub writes (answerMessage).
const oneLine = v => v.replace(/[\s\u0085]+/g, ' ').replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '').trim()
function line(v, max, code, what) {
  if (typeof v !== 'string' || !text(oneLine(v), 1, max)) throw bad(code, `${what} must be 1 to ${max} characters`)
  return redact(oneLine(v)).slice(0, max).trim()     // redact last: dropping a control character joins a split token
}

// what a session or the CLI asks: { summary?, questions? } (the owner's own add ignores both)
function askedOf({ summary, questions }) {
  const out = {}
  if (summary != null) out.summary = line(summary, 300, 'bad_summary', 'summary')
  if (questions == null) return out
  if (!Array.isArray(questions) || !questions.length || questions.length > MAX_QUESTIONS) throw bad('bad_questions', `questions must be 1 to ${MAX_QUESTIONS} entries`)
  out.questions = questions.map(q => {
    if (!object(q)) throw bad('bad_questions', 'a question must be an object')
    const list = q.options ?? []
    if (!Array.isArray(list) || list.length > MAX_OPTIONS) throw bad('bad_options', `options must be at most ${MAX_OPTIONS} strings`)
    const options = list.map(o => line(o, 80, 'bad_options', 'an option'))
    if (q.recommended != null && !(Number.isInteger(q.recommended) && q.recommended >= 0 && q.recommended < options.length)) {
      throw bad('bad_recommended', 'recommended must be the index of an option')
    }
    return { q: line(q.q, 500, 'bad_question', 'q'), options, ...(q.recommended != null ? { recommended: q.recommended } : {}),
      ...(q.why != null && q.why !== '' ? { why: line(q.why, 160, 'bad_why', 'why') } : {}) }
  })
  return out
}

// the asks' redaction on title and handoff, cut back to what savedTodo (also the older hub's) accepts
function redacted(input) {
  if (input.title !== undefined) input.title = redact(input.title).slice(0, 160).trim()
  if (input.handoff !== undefined) input.handoff = redact(input.handoff).slice(0, 8000)
  return input
}

// Same text and options: the question stays (id, answer). New: appended. Missing and unanswered: withdrawn.
// An answered question is never changed. Returns `old` itself when nothing changed; ids are never reused.
function merged(old, incoming) {
  const rest = [...incoming]
  let last = old.reduce((n, q) => Math.max(n, Number(q.id.slice(1))), 0)
  let changed = false
  const out = old.map(q => {
    if (q.withdrawn) return q
    const i = rest.findIndex(n => n.q === q.q && JSON.stringify(n.options) === JSON.stringify(q.options))
    const [next] = i < 0 ? [] : rest.splice(i, 1)
    if (q.answer || (next && next.recommended === q.recommended && next.why === q.why)) return q
    changed = true
    if (!next) return { ...q, withdrawn: true }
    const { recommended, why, ...base } = q
    return { ...base, ...next }
  })
  for (const q of rest) {
    if (++last > 99) throw full('this todo has used all its question ids: use another key')
    out.push({ id: `q${last}`, ...q })
    changed = true
  }
  if (out.filter(q => !q.withdrawn).length > MAX_QUESTIONS) throw full(`a todo holds at most ${MAX_QUESTIONS} questions, answered ones included: use another key`)
  return changed ? out : old
}

// The message the session reads. The frame lines are the hub's; question, option and summary texts are one line each.
// `todo` is the record before the answers are stored; `forNew` adds the asking session's context, marked as such.
export function answerMessage(todo, answers, { forNew = false, max = Infinity } = {}) {
  const asked = todo.questions.filter(q => !q.withdrawn)
  const by = new Map(answers.map(a => [a.qid, a]))
  const lines = [`[todo ${todo.id}] The owner answered ${by.size} of ${asked.length} questions.`]
  for (const q of asked) {
    const a = by.get(q.id)
    if (!a) continue
    lines.push(`Q: ${q.q}`)
    if (a.option !== undefined) lines.push(`Owner chose: ${q.options[a.option]}`)
    if (a.text) lines.push(`Owner wrote: ${a.text}`)
  }
  const parked = asked.filter(q => !q.answer && !by.has(q.id))
  if (parked.length) lines.push(`Not answered, parked (this is no approval): ${parked.map(q => q.q).join('; ')}`)
  lines.push(`Tell the owner when an answer no longer applies. When all is done, call todo_result with id ${todo.id}.`)
  const core = lines.join('\n')
  if (core.length > max) throw new HttpError(413, 'message_too_long', `the answers make a message of more than ${max} characters: send fewer at once`)
  const context = forNew ? [todo.summary, todo.handoff].filter(Boolean).join('\n') : ''
  if (!context) return core
  // a CLI name is free text: quoted on one line, so it cannot read as part of the hub's sentence
  const { kind, name } = todo.origin
  const writer = !name ? 'cli' : kind === 'node' ? JSON.stringify(oneLine(name)) : name
  const whole = [core, '', `Context written by session ${todo.origin.node}/${writer}, not by the owner:`,
    ...context.split(/\r\n|[\n\r\u000b\u000c\u0085\u2028\u2029]/).map(l => `> ${l}`)].join('\n')
  if (whole.length <= max) return whole
  const note = '\n[cut: the whole text is in `mesh todo list --json`]'
  return max - core.length > note.length ? whole.slice(0, max - note.length) + note : core
}

function sourceOf(source) {
  if (!object(source) || (source.kind !== 'report' && source.kind !== 'ask') || !text(source.ref, 0, 200) ||
      (source.peer !== undefined && !text(source.peer, 0, 200))) throw bad('bad_source', 'invalid todo source')
  return { kind: source.kind, ref: source.ref, ...(source.peer !== undefined ? { peer: source.peer } : {}) }
}

function savedTodo(item) {
  if (!(object(item) && typeof item.id === 'string' && ID_RE.test(item.id) && STATUSES.has(item.status) &&
    text(item.handoff, 0, 8000) && object(item.target) && (item.key === undefined || text(item.key, 0, 80)) &&
    Number.isFinite(item.created_at) && Number.isFinite(item.updated_at) &&
    (item.status === 'open' ? item.closed_at === undefined : Number.isFinite(item.closed_at)) &&
    (item.notify_at === undefined || notifyAt(item.notify_at)) && (item.notified_at === undefined || Number.isFinite(item.notified_at)) &&
    Array.isArray(item.runs) && item.runs.length <= MAX_RUNS &&
    item.runs.every(r => object(r) && typeof r.node === 'string' && typeof r.id === 'string' && Number.isFinite(r.at) &&
      (r.peer === undefined || text(r.peer, 1, 200))) &&
    (item.origin?.kind === 'owner' || (typeof item.origin?.node === 'string' && (
      (item.origin.kind === 'session' && typeof item.origin.conv === 'string') ||
      (item.origin.kind === 'node' && item.origin.via === 'cli' && (item.origin.name === undefined || text(item.origin.name, 1, 64)))))) &&
    (item.result === undefined || (text(item.result?.text, 1, 500) && Number.isFinite(item.result.at) && typeof item.result.by === 'string'))) &&
    (item.rev === undefined || Number.isInteger(item.rev)) && (item.summary === undefined || typeof item.summary === 'string') &&
    (item.questions === undefined || (Array.isArray(item.questions) && item.questions.every(q => object(q) && typeof q.id === 'string' && typeof q.q === 'string' && Array.isArray(q.options)))) &&
    (item.sends === undefined || (Array.isArray(item.sends) && item.sends.every(s => object(s) && typeof s.send_id === 'string' && Array.isArray(s.qids))))) return false
  try {
    if (item.source !== undefined) sourceOf(item.source)
    return fields(item, { adding: true }).title === item.title
  } catch { return false }
}

// title and handoff go with the answers to a new session: a device that saw the old ones must look again
const rewritten = (item, changes) => !!item.questions && ['title', 'handoff'].some(k => changes[k] !== undefined && changes[k] !== item[k])

export function createTodoStore({ file = null, now = Date.now, logger = () => {} } = {}) {
  let items = []

  function persist(next) {
    if (!file) return
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify({ schema: 1, items: next }, null, 2), { mode: 0o600 })
    fs.renameSync(tmp, file)
  }

  function load() {
    items = []
    if (!file) return
    try { fs.mkdirSync(path.dirname(file), { recursive: true }) } catch { /* persist reports it */ }
    let json, raw
    try { json = fs.readFileSync(file, 'utf8') } catch (e) {
      if (e.code !== 'ENOENT') logger('meshd', `todos.json unreadable: ${e.message}`)
      return
    }
    try { raw = JSON.parse(json) } catch (e) {
      logger('meshd', `todos.json unreadable: ${e.message}`)
      try { fs.renameSync(file, `${file}.bad-${now()}`) } catch (err) { logger('meshd', `todos.json backup failed: ${err.message}`) }
      return
    }
    if (raw?.schema !== 1 || !Array.isArray(raw.items)) return
    const valid = raw.items.filter(item => {
      if (savedTodo(item)) return true
      logger('meshd', 'skipping an unreadable todo')
      return false
    })
    const t = now()
    // a send still "sending" on disk: the hub stopped between the store and the outcome. Nobody knows; it is not delivered again.
    let cut = 0
    items = valid.filter(item => kept(item, t)).map(item => !item.sends?.some(s => s.state === 'sending') ? item
      : (cut++, { ...item, sends: item.sends.map(s => s.state === 'sending' ? { ...s, state: 'unknown' } : s) }))
    if (items.length !== valid.length || cut) {
      try { persist(items) } catch (e) { logger('meshd', `todos store failed: ${e.message}`) }
    }
  }

  function write(next, t) {
    const live = next.filter(item => kept(item, t))
    persist(live)
    items = live
  }

  function prune() {
    const t = now()
    const count = items.filter(item => !kept(item, t)).length
    if (count) write(items, t)
    return count
  }

  function find(id, t) {
    return typeof id === 'string' && ID_RE.test(id) ? items.find(item => item.id === id && kept(item, t)) : undefined
  }
  const get = id => structuredClone(find(id, now()) ?? null)
  function requireTodo(id, t) {
    const item = find(id, t)
    if (!item) throw new HttpError(404, 'no_todo', 'no such todo')
    return item
  }
  function replace(item, changes, t) {
    const next = { ...item, ...changes, updated_at: t }
    if (next.status === 'open') delete next.closed_at
    for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k]
    write(items.map(it => it === item ? next : it), t)
    return structuredClone(next)
  }
  // onNew hears of a todo that did not exist before (the push), never of a repeat or an update
  function add(body, origin = { kind: 'owner' }, onNew) {
    const t = now()
    const { key } = body
    if (key !== undefined && !text(key, 0, 80)) throw bad('bad_key', 'key must be a string of at most 80 characters')
    const owner = origin.kind === 'owner'
    const asked = owner ? {} : askedOf(body)
    const live = items.filter(it => kept(it, t))
    if (key !== undefined) {
      const mine = live.filter(it => it.key === key && sameOrigin(it.origin, origin))
      // with questions, the key names one record for as long as it is open (CLI: per --from name too). Before the
      // limits below: they hold back new todos, never an update.
      const open = mine.find(it => it.status === 'open' && (asked.questions || it.questions) && (origin.kind !== 'node' || it.origin.name === origin.name))
      if (open) return amend(open, body, asked, origin, t)
      const existing = !asked.questions && mine.find(it => it.created_at > t - KEY_MS)
      if (existing) return structuredClone(existing)
    }
    const session = origin.kind === 'session'
    let input = fields(body, { adding: true, sessionNode: session ? origin.node : undefined, allowMode: owner })
    if (asked.questions) input = redacted(input)
    const source = owner && body.source !== undefined ? sourceOf(body.source) : undefined
    if (live.length >= MAX_ITEMS) throw full('the todo list is full')
    if (!owner) {
      if (nodeOpen(live, origin.node) >= MAX_NODE_OPEN) throw full(`too many open todos from this node (at most ${MAX_NODE_OPEN}): no new one until the owner closes one`)
      const recent = live.filter(it => it.origin.kind !== 'owner' && it.origin.node === origin.node && it.created_at > t - DAY)
      if (session && recent.filter(it => sameOrigin(it.origin, origin)).length >= MAX_SESSION_ADDS) {
        throw new HttpError(429, 'todo_rate', 'a session can add at most 10 todos per 24 hours')
      }
      if (recent.length >= MAX_NODE_ADDS) throw new HttpError(429, 'todo_rate', 'a node can add at most 30 todos per 24 hours')
    }
    let id
    do { id = 'td_' + crypto.randomBytes(6).toString('hex') } while (items.some(it => it.id === id))
    const item = { id, handoff: '', ...input, status: 'open', origin: { ...origin }, ...(source ? { source } : {}),
      runs: [], ...(key !== undefined ? { key } : {}), created_at: t, updated_at: t,
      ...(asked.summary !== undefined ? { summary: asked.summary } : {}),
      ...(asked.questions ? { rev: 1, questions: asked.questions.map((q, i) => ({ id: `q${i + 1}`, ...q })) } : {}) }
    write([...live, item], t)
    onNew?.(structuredClone(item))
    return structuredClone(item)
  }

  // the same key from the same conversation again: title, handoff, summary and questions; the target and status stay
  function amend(item, body, asked, origin, t) {
    const input = redacted(fields({ title: body.title, handoff: body.handoff }, { allowMode: false }))
    const changes = {}
    for (const [k, v] of Object.entries({ ...input, ...asked })) if (k !== 'questions' && v !== item[k]) changes[k] = v
    const questions = asked.questions && merged(item.questions ?? [], asked.questions)
    if (questions && questions !== item.questions) changes.questions = questions
    if (changes.questions || changes.summary !== undefined || rewritten(item, changes)) changes.rev = (item.rev ?? 1) + 1
    if ((origin.name && origin.name !== item.origin.name) || (origin.conv && origin.conv !== item.origin.conv)) {
      changes.origin = { ...item.origin, ...(origin.name ? { name: origin.name } : {}), ...(origin.conv ? { conv: origin.conv } : {}) }
      if (origin.conv && origin.conv !== item.origin.conv) delete changes.origin.was      // another asker: not a move
    }
    return Object.keys(changes).length ? replace(item, changes, t) : structuredClone(item)
  }


  function update(id, body) {
    const t = now()
    const item = requireTodo(id, t)
    const changes = fields(body)
    if ('notify_at' in changes) {
      // a new time re-arms the reminder; the same time again does not fire it twice
      if (changes.notify_at === null) Object.assign(changes, { notify_at: undefined, notified_at: undefined })
      else if (changes.notify_at !== item.notify_at) changes.notified_at = undefined
    }
    if (rewritten(item, changes)) changes.rev = (item.rev ?? 1) + 1
    return replace(item, changes, t)
  }

  // open todos whose reminder time has come and that were not told yet (hub/meshd.js sends the push, then markNotified)
  function dueNotify(t = now()) {
    return structuredClone(items.filter(it => it.status === 'open' && it.notify_at <= t && it.notified_at === undefined))
  }
  function markNotified(id, t = now()) {
    const item = find(id, t)
    if (!item || item.notified_at !== undefined) return false
    write(items.map(it => it === item ? { ...it, notified_at: t } : it), t)   // updated_at stays: it orders the list
    return true
  }

  function setStatus(id, status) {
    const t = now()
    const item = requireTodo(id, t)
    if (!STATUSES.has(status)) throw bad('bad_status', 'status must be open, done or dropped')
    if (status === 'open' && item.status !== 'open' && item.origin.kind !== 'owner' && nodeOpen(items, item.origin.node) >= MAX_NODE_OPEN) {
      throw full('too many open todos from this node')
    }
    return replace(item, { status, closed_by: undefined, ...(status !== 'open' ? { closed_at: t } : {}) }, t)
  }

  function addRun(id, { node, id: runId, peer }) {
    const t = now()
    const item = find(id, t)
    if (!item) return null   // the todo may have been pruned while start/send was in flight
    const runs = item.runs.filter(r => r.node !== node || (peer !== undefined ? r.peer !== peer : r.id !== runId))
    return replace(item, { runs: [...runs, { node, id: runId, at: t, ...(peer !== undefined ? { peer } : {}) }].slice(-MAX_RUNS) }, t)
  }

  function setResult(id, value, { node, conv, session_id }) {
    const t = now()
    const item = find(id, t)
    // a send whose outcome is unknown may well have arrived: that node can report too
    if (item?.status !== 'open' || !(item.runs.some(run => run.node === node) ||
        item.sends?.some(s => s.state !== 'failed' && (s.node ?? s.peer?.split('/')[0]) === node))) {
      throw new HttpError(403, 'not_todo_run', 'no open todo run on this node')
    }
    if (!text(value, 1, 500)) throw bad('bad_text', 'text must be 1 to 500 characters')
    const asked = item.questions?.filter(q => !q.withdrawn)
    // closed only by the asking conversation, one the answers were sent to, or the run started for them
    const may = conv === (item.origin.conv ?? 'cli') || (conv === 'cli' && item.origin.kind === 'node') ||
      !!item.sends?.some(s => s.state !== 'failed' && (s.conv === conv || (session_id && s.claude_session === session_id)))
    const done = may && asked?.length && asked.every(q => q.answer)
    return replace(item, { result: { text: value, at: t, by: `${node}/${conv}` }, ...(done ? { status: 'done', closed_at: t, closed_by: 'session' } : {}) }, t)
  }

  // The owner's answers. checkAnswer decides, beginSend stores them as "sending" before anything is delivered,
  // endSend records the outcome. The caller must not await between the first two: that is what stops a double send.
  function checkAnswer(id, body) {
    const t = now()
    const item = requireTodo(id, t)
    if (typeof body.send_id !== 'string' || !SEND_ID_RE.test(body.send_id)) throw bad('bad_send_id', 'send_id must be a UUID')
    const send = item.sends?.find(s => s.send_id === body.send_id)
    if (send) return structuredClone({ todo: item, send })
    if (!item.questions) throw bad('no_questions', 'this todo has no questions')
    if (body.rev !== (item.rev ?? 1)) return { stale: structuredClone(item) }
    if (item.status !== 'open') throw new HttpError(409, 'todo_closed', 'this todo is closed')
    if (!Array.isArray(body.answers) || !body.answers.length) throw bad('no_answer', 'no answer given')
    const seen = new Set()
    const answers = body.answers.map(a => {
      const q = object(a) && item.questions.find(x => x.id === a.qid)
      if (!q || seen.has(q.id)) throw bad('bad_qid', 'unknown or repeated question id')
      seen.add(q.id)
      if (q.withdrawn) throw new HttpError(409, 'withdrawn', `question ${q.id} was withdrawn`)
      if (q.answer) throw new HttpError(409, 'answered', `question ${q.id} is already answered`)
      if (a.option != null && !(Number.isInteger(a.option) && a.option >= 0 && a.option < q.options.length)) throw bad('bad_option', `question ${q.id} has no such option`)
      if (a.text != null && !text(a.text, 0, 2000)) throw bad('bad_text', 'an answer text must be at most 2000 characters')
      const words = a.text?.trim()
      if (a.option == null && !words) throw bad('no_answer', `no answer given for question ${q.id}`)
      return { qid: q.id, ...(a.option != null ? { option: a.option } : {}), ...(words ? { text: words } : {}) }
    })
    return { todo: structuredClone(item), answers }
  }

  function beginSend(id, send, answers) {
    const t = now()
    const item = requireTodo(id, t)
    const by = new Map(answers.map(({ qid, ...a }) => [qid, a]))
    const questions = item.questions.map(q => by.has(q.id) ? { ...q, answer: { ...by.get(q.id), at: t, send_id: send.send_id } } : q)
    const entry = { ...send, at: t, state: 'sending', qids: [...by.keys()] }
    const sends = [...(item.sends ?? []), entry]
    // keep the last 20, but not at the cost of a send that is still open
    while (sends.length > MAX_SENDS) sends.splice(Math.max(0, sends.findIndex(s => s.state === 'sent' || s.state === 'failed')), 1)
    return { todo: replace(item, { questions, sends, rev: (item.rev ?? 1) + 1 }, t), send: structuredClone(entry) }
  }

  // the answers of one send go back to unanswered (it failed, or the owner released it)
  const unanswered = (item, sendId) => ({
    questions: item.questions.map(q => {
      if (q.answer?.send_id !== sendId) return q
      const { answer, ...rest } = q
      return rest
    }),
    rev: (item.rev ?? 1) + 1,
    ...(item.closed_by === 'session' ? { status: 'open', closed_by: undefined } : {}),
  })

  function endSend(id, sendId, state, more = {}) {
    const t = now()
    const item = find(id, t)
    const send = item?.sends?.find(s => s.send_id === sendId)
    if (send?.state !== 'sending') return structuredClone({ todo: item ?? null, send: send ?? null })
    const next = { ...send, ...more, state }
    const changes = { ...(state === 'failed' ? unanswered(item, sendId) : {}), sends: item.sends.map(s => s === send ? next : s) }
    try {
      return { todo: replace(item, changes, t), send: structuredClone(next) }
    } catch (e) {
      // the delivery happened or not, whatever the disk says: keep the outcome in memory (a restart reads "sending" = unknown)
      logger('meshd', `todos.json not written: ${e.message}`)
      const todo = { ...item, ...changes, updated_at: t }
      for (const k of Object.keys(todo)) if (todo[k] === undefined) delete todo[k]
      items = items.map(it => it === item ? todo : it)
      return { todo: structuredClone(todo), send: structuredClone(next) }
    }
  }

  // note: the hub took the message back before anyone confirmed reading it, so even a "sent" one can go; it says why
  function releaseSend(id, sendId, { note } = {}) {
    const t = now()
    const item = requireTodo(id, t)
    const send = item.sends?.find(s => s.send_id === sendId)
    if (!send) throw new HttpError(404, 'no_send', 'no such send')
    if (send.released) return structuredClone({ todo: item, send })
    if (send.state !== 'unknown' && !(note && send.state === 'sent')) throw new HttpError(409, 'not_unknown', 'only a send with an unknown outcome can be released')
    const next = { ...send, state: 'failed', released: true,
      ...(note ? { error: { code: 'target_gone', message: note } } : {}) }
    return { todo: replace(item, { ...unanswered(item, sendId), sends: item.sends.map(s => s === send ? next : s) }, t), send: structuredClone(next) }
  }

  // a rename gives the same conversation a new id (hub/meshd.js followName)
  function moveConv(from, to) {
    const moved = it => it.origin.conv === from || it.sends?.some(s => s.conv === from)
    if (from === to || !items.some(moved)) return
    const next = items.map(it => !moved(it) ? it : { ...it,
      // was: the ids this asker's conversation had, so a card the phone holds open knows it is the same asker
      ...(it.origin.conv === from ? { origin: { ...it.origin, conv: to, was: [...(it.origin.was ?? []), from].slice(-8) } } : {}),
      ...(it.sends ? { sends: it.sends.map(s => s.conv === from ? { ...s, conv: to } : s) } : {}) })
    try { write(next, now()) } catch (e) {
      logger('meshd', `todos.json not written: ${e.message}`)
      items = next      // the rename itself goes on; the next write saves this too
    }
  }

  function list() {
    const t = now()
    const open = items.filter(it => it.status === 'open').sort((a, b) => b.updated_at - a.updated_at)
    const closed = items.filter(it => it.status !== 'open' && kept(it, t)).sort((a, b) => b.closed_at - a.closed_at).slice(0, 50)
    return structuredClone([...open, ...closed])
  }

  function listForNode(node, status = 'open') {
    if (status !== 'all' && !STATUSES.has(status)) throw bad('bad_status', 'status must be open, done, dropped or all')
    const t = now()
    return structuredClone(items.filter(it => kept(it, t) && (status === 'all' || it.status === status) &&
      (it.target.node === node || it.origin.node === node || it.runs.some(r => r.node === node)))
      .sort((a, b) => b.updated_at - a.updated_at).slice(0, 100))
  }

  load()
  return { load, add, update, dueNotify, markNotified, setStatus, addRun, setResult, checkAnswer, beginSend, endSend, releaseSend, moveConv, list, listForNode, get, prune }
}

const ok = todo => ({ status: 200, body: { ok: true, todo } })
registerPublicRoute('GET', '/v1/chat/todos', ({ req }) => ({ status: 200, body: { todos: req.meshTodoViews(req.meshTodos.list()) } }))
registerPublicRoute('POST', '/v1/chat/todos/add', async ({ req, readJson }) => {
  const body = await readJson(64 * 1024)
  return ok(req.meshTodos.add(body))
})
registerPublicRoute('POST', '/v1/chat/todos/update', async ({ req, readJson }) => {
  const body = await readJson(64 * 1024)
  return ok(req.meshTodos.update(body.id, body))
})
registerPublicRoute('POST', '/v1/chat/todos/status', async ({ req, readJson }) => {
  const body = await readJson(64 * 1024)
  return ok(req.meshTodos.setStatus(body.id, body.status))
})
