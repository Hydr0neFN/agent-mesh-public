// Asks store (docs/MOBILE.md "Asks"): questions and info notes that an agent session puts to the
// owner's phone. Memory is the source of truth; <state dir>/asks.jsonl is an append-only log of
//   {op:'ask', ask}            a new (or, after compaction, current) record
//   {op:'set', id, patch}      a state change
// replayed at start and rewritten from the live records (compaction) once it has grown by
// COMPACT_AFTER_OPS lines. The file sits in the data dir, so the rsync replica copies it unchanged.
//
// Status machine (every change is a compare-and-set on the current status, the first writer wins):
//   open --answer--> answered --consume--> consumed
//   open --withdraw--> withdrawn          open|answered --TTL / session epoch change--> expired
//   info: open --seen--> consumed         open --TTL--> expired
// Epoch: `session_epoch` is the asking session's session id at post time (hub session registry). An ask
// stays with the lease it was posted under: a session that registers under another session id (restart, /clear)
// without a claim leaves it behind (still open for the phone and project views, until its TTL or the drop of its
// dormant conversation), a claim of the conversation moves it (rebind), and consume / withdraw by a session of
// another epoch is refused (stale_epoch). `conv` (additive) is the conversation id of the asking session.
import crypto from 'node:crypto'
import fs from 'node:fs'
import { AI_LIMITS } from './asksummary.js'
import { redact } from '../lib/transcript.js'

export const DEFAULT_ASK_TTL_MS = 24 * 3600_000
export const DEFAULT_INFO_TTL_MS = 2 * 3600_000
export const DEFAULT_MAX_OPEN_PER_SESSION = 5     // open asks (kind ask) per session
export const DEFAULT_MAX_OPEN_PER_NODE = 20        // open asks (kind ask) of all sessions of one node
// an auto-answering ask stays open at least this long past its auto_at, whatever the TTL
const AUTO_GRACE_MS = 60_000
export const MAX_OPEN_INFO_PER_SESSION = 20
export const RETAIN_MS = 24 * 3600_000            // finished asks stay listed (phone "answered" group) this long
export const MAX_ASKS = 2000
const COMPACT_AFTER_OPS = 500

export const LIMITS = { question: 1000, option: 80, options: 6, contextLines: 3, contextLine: 200, answer: 2000, dedupe: 100, project: 300, agent: 60, info: 500, why: 160, about: 80, autoMinS: 300, autoMaxS: 86400, withdrawAnswer: 200 }
export const PRIORITIES = ['low', 'normal', 'high']
export const RISKS = ['low', 'high']
export const ASK_KINDS = ['deploy', 'merge', 'config', 'design', 'scope', 'cleanup', 'model', 'data', 'other']
export const WITHDRAW_REASONS = ['answered_in_terminal', 'no_longer_needed']
const OPEN = 'open'
const DONE = new Set(['consumed', 'expired', 'withdrawn'])

// Option letters (docs/MOBILE.md "Asks"): the phone tags the options A, B, C ... and the owner may start a typed answer with
// the letter. -> { index, rest } when `text` starts with the letter of one of the `optionCount` options, else null (free text).
// Forms (case-insensitive, full-width letters and punctuation too): "b", "b, ...", "b. ...", "b: ...", "b) ...", "b - ...",
// "b ..." (letter, whitespace, text), "b，" "b。" "b：" "b）" "b、", "(b) ..." and "（b）...". ASCII "." and "-" only count when
// whitespace or the end follows ("b.txt" and "b-tree" are text). Known ambiguity: the first token "a" of an English sentence
// ("a plan is ...") is read as option a with rest "plan is ..."; the caller keeps the full text, so the agent reads everything.
// A letter with no option (e with 3 options), a letter glued to more letters or digits ("be", "b2") and an ask without options
// are not a match; neither is a text that goes on to name another option ("a or b ...", "a / b", "a or b?"). `rest` is the text after the
// letter and its separator (may be ''). Pure.
export function parseOptionLetter(text, optionCount) {
  const p = leadingLetter(text, optionCount)
  if (!p) return null
  const other = /^(?:or\s+|[/／]\s*)([\s\S]*)$/i.exec(p.rest)
  const q = other && leadingLetter(other[1].replace(/[?!？！]/g, ' '), optionCount)
  return q && q.index !== p.index ? null : p
}
function leadingLetter(text, optionCount) {
  if (typeof text !== 'string' || !Number.isInteger(optionCount) || optionCount < 1) return null
  const s = text.trim()
  const chars = [...s]
  let i = 0
  const paren = chars[0] === '(' || chars[0] === '（'
  if (paren) i = 1
  const c = chars[i]
  if (c === undefined) return null
  const cp = c.codePointAt(0)
  let n
  if (cp >= 0x61 && cp <= 0x7a) n = cp - 0x61
  else if (cp >= 0x41 && cp <= 0x5a) n = cp - 0x41
  else if (cp >= 0xff41 && cp <= 0xff5a) n = cp - 0xff41
  else if (cp >= 0xff21 && cp <= 0xff3a) n = cp - 0xff21
  else return null
  if (n >= optionCount) return null
  let after = chars.slice(i + 1).join('')
  if (paren) {
    const m = /^[)）]\s*[,，.。:：;；、\-－–—]?\s*([\s\S]*)$/.exec(after)
    return m ? { index: n, rest: m[1].trim() } : null
  }
  if (after === '') return { index: n, rest: '' }
  let m
  if (/^\s/.test(after)) {
    m = /^\s*(?:[,，.。:：;；)）、．\-－–—]+\s*)?([\s\S]*)$/.exec(after)
    return { index: n, rest: m[1].trim() }
  }
  m = /^(?:[,，。：:;；)）、．]|[.\-－–—](?=\s|$))\s*([\s\S]*)$/.exec(after)
  return m ? { index: n, rest: m[1].trim() } : null
}
// The letter the phone tags option `index` with: upper case (A, B, C ...). The parser above accepts both cases.
export const optionLetter = index => String.fromCharCode(65 + index)

// Agents used to write the letter into the option text ("a) merge and deploy"); the phone adds its own tag, so that would show twice.
// -> `text` without a leading prefix that names ITS OWN option (letter of `index`, either case, ASCII or full-width) in one of the
// list-marker forms "a)" "a）" "a." "a:" "a：" "a、" "a．" "a -" "a-" "(a)" "（a）" "[a]" "［a］" and the whitespace after it. ASCII "." and ":"
// only count when whitespace or the end follows ("a.txt", "C:\dir"), a dash only when whitespace or the end follows ("b-tree"); a
// letter glued to more letters or digits ("be", "b2") and a plain "a text" (an English article) are not prefixes. A prefix of another
// option's letter stays. If nothing would be left, the text stays as it is. Pure; also embedded verbatim into the page (via toString).
export function stripOptionPrefix(text, index) {
  if (typeof text !== 'string' || !Number.isInteger(index) || index < 0 || index > 25) return text
  var s = text.replace(/^\s+/, ''), open = '([（［'.indexOf(s.charAt(0)) >= 0 && s.length > 0 ? s.charAt(0) : '', i = open ? 1 : 0
  var cp = s.charCodeAt(i), n = -1
  if (cp >= 0x61 && cp <= 0x7a) n = cp - 0x61
  else if (cp >= 0x41 && cp <= 0x5a) n = cp - 0x41
  else if (cp >= 0xff41 && cp <= 0xff5a) n = cp - 0xff41
  else if (cp >= 0xff21 && cp <= 0xff3a) n = cp - 0xff21
  if (n !== index) return text
  var after = s.slice(i + 1)
  var m = open
    ? (open === '(' || open === '（' ? /^[)）]\s*(?:[:：、．]\s*|[\-－–—](?:\s+|$))?([\s\S]*)$/ : /^[\]］]\s*(?:[:：、．]\s*|[\-－–—](?:\s+|$))?([\s\S]*)$/).exec(after)
    : /^(?:[)）：、．]\s*|[.:](?:\s+|$)|\s*[\-－–—](?:\s+|$))([\s\S]*)$/.exec(after)
  return m && m[1].trim() ? m[1].trim() : text
}

export class AskError extends Error {
  constructor(status, code, message) { super(message ?? code); this.status = status; this.code = code }
}
const bad = (code, message) => new AskError(400, code, message)

const clean = v => String(v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, ' ')
const oneLine = v => clean(v).replace(/\s+/g, ' ').trim()

// the question text compared for dedupe: trimmed, whitespace collapsed, case kept
export const normalizeQuestion = v => String(v).replace(/\s+/g, ' ').trim()

const AI_MODEL_MAX = 40
const validAi = ai => !!ai && typeof ai === 'object' && Array.isArray(ai.summary) && ai.summary.length <= AI_LIMITS.lines
  && (ai.summary.length >= 1 || ai.unrated === true)
  && ai.summary.every(s => typeof s === 'string' && s.length <= AI_LIMITS.line) && RISKS.includes(ai.risk)
  && (ai.llm_risk === null || RISKS.includes(ai.llm_risk)) && typeof ai.unrated === 'boolean'
  && typeof ai.model === 'string' && ai.model.length <= AI_MODEL_MAX && Number.isInteger(ai.ms) && ai.ms >= 0

export const normalizeProject = v => (typeof v === 'string' ? oneLine(v).replace(/\\/g, '/').replace(/\/+$/, '').slice(0, LIMITS.project) : '')

function parseCommon(b) {
  const priority = b.priority === undefined || b.priority === null ? 'normal' : b.priority
  if (!PRIORITIES.includes(priority)) throw bad('bad_priority', `priority must be one of ${PRIORITIES.join(', ')}`)
  const agent = b.from_agent === undefined || b.from_agent === null || b.from_agent === '' ? null : b.from_agent
  if (agent !== null && typeof agent !== 'string') throw bad('bad_from_agent', 'from_agent must be a string')
  let about = b.about === undefined || b.about === null ? null : b.about
  if (about !== null && typeof about !== 'string') throw bad('bad_about', 'about must be a string')
  if (about !== null) about = oneLine(about) || null
  if (about !== null && about.length > LIMITS.about) throw bad('bad_about', `about is longer than ${LIMITS.about} characters`)
  return { priority, from_agent: agent === null ? null : oneLine(agent).slice(0, LIMITS.agent) || null, from_role: b.from_role === 'executor' ? 'executor' : 'main', project: normalizeProject(b.project), about }
}

// Validates an ask_post body -> the fields of a record (kind 'ask').
export function parseAsk(b) {
  const question = typeof b.question === 'string' ? clean(b.question).trim() : ''
  if (!question) throw bad('bad_question', 'question is required')
  if (question.length > LIMITS.question) throw bad('bad_question', `question is longer than ${LIMITS.question} characters`)
  const options = b.options ?? []
  if (!Array.isArray(options) || options.length > LIMITS.options || options.some(o => typeof o !== 'string' || !oneLine(o) || oneLine(o).length > LIMITS.option)) {
    throw bad('bad_options', `options must be at most ${LIMITS.options} non-empty strings of at most ${LIMITS.option} characters`)
  }
  const opts = options.map(oneLine)
  if (new Set(opts).size !== opts.length) throw bad('bad_options', 'options must be distinct')
  if (b.allow_free_text !== undefined && typeof b.allow_free_text !== 'boolean') throw bad('bad_allow_free_text', 'allow_free_text must be a boolean')
  const allow_free_text = b.allow_free_text ?? opts.length === 0
  if (!opts.length && !allow_free_text) throw bad('unanswerable', 'an ask without options needs allow_free_text')
  if (b.blocking !== undefined && typeof b.blocking !== 'boolean') throw bad('bad_blocking', 'blocking must be a boolean')
  let context = b.context ?? []
  if (typeof context === 'string') context = context.split(/\r?\n/)
  context = Array.isArray(context) && context.every(l => typeof l === 'string') ? context.map(oneLine).filter(Boolean) : null
  if (!context || context.length > LIMITS.contextLines || context.some(l => l.length > LIMITS.contextLine)) {
    throw bad('bad_context', `context is at most ${LIMITS.contextLines} lines of ${LIMITS.contextLine} characters`)
  }
  const key = typeof b.dedupe_key === 'string' ? oneLine(b.dedupe_key) : ''
  if (!key || key.length > LIMITS.dedupe) throw bad('bad_dedupe_key', `dedupe_key is required (at most ${LIMITS.dedupe} characters)`)
  // recommended: the index of the option the agent suggests; the owner may tap "you decide" to take it (deferred answer).
  const recommended = b.recommended === undefined || b.recommended === null ? null : b.recommended
  if (recommended !== null && (!Number.isInteger(recommended) || recommended < 0 || recommended >= opts.length)) {
    throw bad('bad_recommended', `recommended must be the index of one of the ask's options (0..${Math.max(0, opts.length - 1)}) or absent`)
  }
  // why: one line that says why the recommended option is the default; only with a recommended option.
  let why = b.why === undefined || b.why === null ? null : b.why
  if (why !== null && typeof why !== 'string') throw bad('bad_why', 'why must be a string')
  if (why !== null) why = oneLine(why) || null
  if (why !== null && why.length > LIMITS.why) throw bad('bad_why', `why is longer than ${LIMITS.why} characters`)
  if (why !== null && recommended === null) throw bad('bad_why', 'why needs a recommended option')
  // risk: "low" lets the hub use the recommended option by itself once auto_after_s has passed; absent = "high" (never automatic).
  const risk = b.risk === undefined || b.risk === null ? 'high' : b.risk
  if (!RISKS.includes(risk)) throw bad('bad_risk', `risk must be one of ${RISKS.join(', ')} or absent`)
  // auto_after_s: seconds after which the hub answers with the recommended option; only for a low-risk ask that has a recommended option.
  const auto = b.auto_after_s === undefined || b.auto_after_s === null ? null : b.auto_after_s
  if (auto !== null) {
    if (!Number.isInteger(auto) || auto < LIMITS.autoMinS || auto > LIMITS.autoMaxS) throw bad('bad_auto', `auto_after_s must be an integer from ${LIMITS.autoMinS} to ${LIMITS.autoMaxS}`)
    if (risk !== 'low' || recommended === null) throw bad('bad_auto', 'auto_after_s needs risk "low" and a recommended option')
  }
  const askKind = b.kind === undefined || b.kind === null ? null : b.kind
  if (askKind !== null && (typeof askKind !== 'string' || !ASK_KINDS.includes(askKind))) {
    throw bad('bad_kind', `kind must be one of ${ASK_KINDS.join(', ')} or absent`)
  }
  return { kind: 'ask', ask_kind: askKind, question, options: opts, allow_free_text, blocking: b.blocking === true, context, dedupe_key: key, recommended, why, risk, auto_after_s: auto, ...parseCommon(b) }
}

// Validates an info_post body (text, priority) -> the fields of a record (kind 'info').
export function parseInfo(b) {
  const text = typeof b.text === 'string' ? clean(b.text).trim() : ''
  if (!text) throw bad('bad_text', 'text is required')
  if (text.length > LIMITS.info) throw bad('bad_text', `text is longer than ${LIMITS.info} characters`)
  return { kind: 'info', question: text, options: [], allow_free_text: false, blocking: false, context: [], dedupe_key: null, ...parseCommon(b) }
}

export function createAskStore({ file = null, decisionFile = null, now = Date.now, askTtlMs = () => DEFAULT_ASK_TTL_MS, infoTtlMs = () => DEFAULT_INFO_TTL_MS, maxOpen = () => DEFAULT_MAX_OPEN_PER_SESSION, maxOpenNode = () => DEFAULT_MAX_OPEN_PER_NODE, logger = () => {} } = {}) {
  const asks = new Map()     // ask_id -> record
  let ops = 0
  let decisionSeq = 0
  const decIndex = []        // { seq, off, len } in ascending seq / file order
  let decNeedsNewline = false
  if (decisionFile) {
    try {
      const buf = fs.readFileSync(decisionFile)
      if (buf.length > 0) decNeedsNewline = buf[buf.length - 1] !== 0x0a
      let nonEmpty = 0, maxSeq = 0, pos = 0
      while (pos < buf.length) {
        const nl = buf.indexOf(0x0a, pos)
        const end = nl === -1 ? buf.length : nl + 1
        const lineStr = buf.subarray(pos, end).toString('utf8')
        if (lineStr.trim()) {
          nonEmpty++
          try {
            const row = JSON.parse(lineStr)
            if (row && typeof row === 'object' && Number.isInteger(row.seq)) {
              decIndex.push({ seq: row.seq, off: pos, len: end - pos })
              if (row.seq > maxSeq) maxSeq = row.seq
            }
          } catch { /* skip unreadable / torn line */ }
        }
        pos = end
      }
      decIndex.sort((a, b) => a.seq - b.seq)
      decisionSeq = Math.max(nonEmpty, maxSeq)
    } catch { /* absent -> 0 */ }
  }

  function followedRecommended(a, event) {
    if (!Number.isInteger(a.recommended)) return null
    if (event === 'answered' || event === 'reanswered') {
      if (a.auto === true || a.deferred === true) return null
      if (Number.isInteger(a.answer_index)) return a.answer_index === a.recommended
      return false
    }
    if (event === 'withdrawn') {
      if (a.withdraw_reason === 'answered_in_terminal' && Number.isInteger(a.withdraw_index)) {
        return a.withdraw_index === a.recommended
      }
      return null
    }
    return null
  }

  const redactStr = v => (typeof v === 'string' ? redact(v) : v)

  function logDecision(a, event, ts = now()) {
    if (!decisionFile || a.kind !== 'ask') return
    const firstDecision = event === 'answered' || (event === 'withdrawn' && a.withdraw_reason === 'answered_in_terminal')
    const row = {
      v: 1,
      seq: decisionSeq + 1,
      ts,
      event,
      ask_id: a.ask_id,
      from_node: a.from_node ?? null,
      from_session: a.from_session ?? null,
      from_agent: a.from_agent ?? null,
      project: a.project ?? null,
      about: redactStr(a.about ?? null),
      dedupe_key: a.dedupe_key ?? null,
      question: redactStr(a.question ?? null),
      options: Array.isArray(a.options) ? a.options.map(redactStr) : null,
      recommended: a.recommended ?? null,
      why: a.why ?? null,
      risk: a.risk ?? null,
      blocking: a.blocking ?? null,
      auto_after_s: a.auto_after_s ?? null,
      signed: Boolean(a.signed),
      created_at: a.created_at ?? null,
      answer: redactStr(a.answer ?? null),
      answer_index: a.answer_index ?? null,
      answer_picked: a.answer_picked ?? null,
      answered_by: a.answered_by ?? null,
      deferred: a.deferred ?? null,
      auto: a.auto ?? null,
      history: Array.isArray(a.history)
        ? a.history.map(h => (h && typeof h === 'object' && typeof h.answer === 'string' ? { ...h, answer: redact(h.answer) } : h))
        : null,
      withdraw_reason: a.withdraw_reason ?? null,
      withdraw_answer: redactStr(a.withdraw_answer ?? null),
      withdraw_why: redactStr(a.withdraw_why ?? null),
      withdraw_index: a.withdraw_index ?? null,
      expired_reason: a.expired_reason ?? null,
      kind: a.ask_kind ?? null,
      answer_latency_s: firstDecision && Number.isFinite(a.created_at) ? Math.round((ts - a.created_at) / 1000) : null,
      followed_recommended: followedRecommended(a, event),
    }
    const line = JSON.stringify(row) + '\n'
    const prefix = decNeedsNewline ? '\n' : ''
    try {
      let off = 0
      try { off = fs.statSync(decisionFile).size } catch (e) { if (e?.code !== 'ENOENT') throw e }
      fs.appendFileSync(decisionFile, prefix + line, { mode: 0o600 })
      if (prefix) decNeedsNewline = false
      decIndex.push({ seq: row.seq, off: off + (prefix ? 1 : 0), len: Buffer.byteLength(line) })
      decisionSeq++
    } catch (e) { logger('meshd', `decision log failed: ${e.message}`) }
  }

  function readDecisions(after = 0, limit = 500) {
    if (!decisionFile || decIndex.length === 0) return { rows: [], next_after: after, more: false }
    let lo = 0, hi = decIndex.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (decIndex[mid].seq <= after) lo = mid + 1
      else hi = mid
    }
    if (lo >= decIndex.length) return { rows: [], next_after: after, more: false }
    const cap = Math.max(0, Math.floor(Number(limit) || 0))
    if (cap === 0) return { rows: [], next_after: after, more: true }
    const endIdx = Math.min(decIndex.length, lo + cap)
    const more = endIdx < decIndex.length
    let startOff = Infinity, endOff = 0
    for (let i = lo; i < endIdx; i++) {
      if (decIndex[i].off < startOff) startOff = decIndex[i].off
      if (decIndex[i].off + decIndex[i].len > endOff) endOff = decIndex[i].off + decIndex[i].len
    }
    const totalLen = endOff - startOff
    const buf = Buffer.allocUnsafe(totalLen)
    let totalRead = 0
    let fd
    try {
      fd = fs.openSync(decisionFile, 'r')
      while (totalRead < totalLen) {
        const n = fs.readSync(fd, buf, totalRead, totalLen - totalRead, startOff + totalRead)
        if (n === 0) break
        totalRead += n
      }
    } catch (e) {
      if (e?.code !== 'ENOENT') logger('meshd', `decision log read failed: ${e.message}`)
      return { rows: [], next_after: after, more: false }
    } finally {
      if (fd !== undefined) try { fs.closeSync(fd) } catch { /* ignore */ }
    }
    const rows = []
    for (let i = lo; i < endIdx; i++) {
      const e = decIndex[i]
      const rel = e.off - startOff
      if (rel + e.len > totalRead) continue
      try {
        const row = JSON.parse(buf.subarray(rel, rel + e.len).toString('utf8'))
        if (row && typeof row === 'object' && Number.isInteger(row.seq)) rows.push(row)
      } catch { /* skip unreadable line */ }
    }
    const next_after = rows.length ? rows[rows.length - 1].seq : after
    return { rows, next_after, more }
  }

  function rewrite() {
    if (!file) return
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, [...asks.values()].map(ask => JSON.stringify({ op: 'ask', ask }) + '\n').join(''))
    fs.renameSync(tmp, file)
    ops = 0
  }
  function append(rec) {
    if (!file) return
    try {
      fs.appendFileSync(file, JSON.stringify(rec) + '\n')
      if (++ops >= COMPACT_AFTER_OPS) rewrite()
    } catch (e) { logger('meshd', `asks log failed: ${e.message}`) }
  }
  function set(a, patch) {
    Object.assign(a, patch)
    append({ op: 'set', id: a.ask_id, patch })
    return a
  }

  // B1: a takeover that continues a conversation moves its live asks (open + answered) to the new lease, as one log op.
  function applyRebind(r) {
    let n = 0
    for (const a of asks.values()) {
      if ((a.status === OPEN || a.status === 'answered') && a.from_node === r.node && a.from_session === r.from_session && a.session_epoch === r.from_epoch) {
        a.from_session = r.to_session; a.session_epoch = r.to_epoch; n++
      }
    }
    return n
  }

  if (file && fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue
      try {
        const rec = JSON.parse(line)
        if (rec.op === 'ask' && typeof rec.ask?.ask_id === 'string') asks.set(rec.ask.ask_id, rec.ask)
        else if (rec.op === 'set') { const a = asks.get(rec.id); if (a) Object.assign(a, rec.patch) }
        else if (rec.op === 'rebind') applyRebind(rec)
      } catch { logger('meshd', 'skipping unreadable line in asks.jsonl') }
    }
    prune(now())
    try { rewrite() } catch (e) { logger('meshd', `asks compaction failed: ${e.message}`) }
  }

  // finished asks older than RETAIN_MS leave; the newest MAX_ASKS stay
  function prune(t) {
    let dropped = 0
    for (const [id, a] of asks) if (DONE.has(a.status) && t - (a.final_at ?? a.created_at) > RETAIN_MS) { asks.delete(id); dropped++ }
    for (const id of asks.keys()) { if (asks.size <= MAX_ASKS) break; if (DONE.has(asks.get(id).status)) { asks.delete(id); dropped++ } }
    return dropped
  }

  const live = a => a.status === OPEN || a.status === 'answered'
  const ownedBy = (a, node, session) => a.from_node === node && a.from_session === session
  function expire(a, t, reason) {
    const prev = a.status
    set(a, { status: 'expired', final_at: t, expired_reason: reason })
    if (prev === OPEN) logDecision(a, 'expired', t)
    return a
  }

  return {
    // who: { node, session, epoch }; fields: parseAsk / parseInfo output. -> { ask, existing }.
    // An open ask with the same node + project + dedupe_key and the same (normalized) question is returned as it
    // is (existing: true); the same key with another question is a new ask.
    // Signed asks (hub/signedask.js): `fields.signed` is part of the dedupe (the same question for another target is another ask);
    // opts.ttlMs replaces the default ask TTL; opts.finalize(ask) completes the record (nonce / challenge need the ask id) before it is stored.
    post(who, fields, { system = false, ttlMs = null, finalize = null } = {}) {
      const t = now()
      if (fields.kind === 'ask') {
        const sig = s => JSON.stringify(s ? [s.scope, s.target, s.details, s.approve, s.reject] : null)
        for (const a of asks.values()) {
          if (a.kind === 'ask' && a.status === OPEN && a.expires_at > t && a.from_node === who.node && a.project === fields.project && a.dedupe_key === fields.dedupe_key && normalizeQuestion(a.question) === normalizeQuestion(fields.question) && sig(a.signed) === sig(fields.signed)) return { ask: a, existing: true }
        }
      }
      let openNow = 0
      for (const a of asks.values()) if (a.kind === fields.kind && a.status === OPEN && a.expires_at > t && ownedBy(a, who.node, who.session) && a.session_epoch === who.epoch) openNow++
      if (!(system && fields.kind === 'info') && openNow >= (fields.kind === 'ask' ? maxOpen() : MAX_OPEN_INFO_PER_SESSION)) {
        throw new AskError(429, 'too_many_open_asks', fields.kind === 'ask' ? `this session already has ${openNow} open asks; wait for answers or ask_withdraw one` : `this session already has ${openNow} unseen info notes`)
      }
      if (fields.kind === 'ask') {
        let openNode = 0
        // kept asks (open asks of an ended headless agentd run, see keepSession) do not count here: they have their own pool per node
        for (const a of asks.values()) if (a.kind === 'ask' && a.status === OPEN && a.expires_at > t && a.from_node === who.node && !a.kept) openNode++
        if (openNode >= maxOpenNode()) throw new AskError(429, 'too_many_open_asks_node', `this machine already has ${openNode} open asks; wait for answers or ask_withdraw some`)
      }
      // full: the oldest finished asks (expired, withdrawn, consumed) make room; only live asks refuse
      if (asks.size >= MAX_ASKS) {
        for (const [id, a] of asks) { if (asks.size < MAX_ASKS) break; if (DONE.has(a.status)) asks.delete(id) }
        if (asks.size >= MAX_ASKS) throw new AskError(429, 'asks_full', 'the hub holds too many asks right now')
      }
      const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : fields.kind === 'ask' ? askTtlMs() : infoTtlMs()
      const ask = {
        ask_id: `ask_${t.toString(36)}${crypto.randomBytes(6).toString('hex')}`,
        from_node: who.node, from_session: who.session, session_epoch: who.epoch, ...(who.conv ? { conv: who.conv } : {}),
        ...fields,
        status: OPEN, answer: null, answered_by: null, answered_at: null,
        ttl_s: Math.round(ttl / 1000), created_at: t, expires_at: fields.kind === 'ask' && fields.auto_after_s ? Math.max(t + ttl, t + fields.auto_after_s * 1000 + AUTO_GRACE_MS) : t + ttl,
        ...(fields.kind === 'ask' ? { auto_at: fields.auto_after_s ? t + fields.auto_after_s * 1000 : null } : {}),
      }
      if (typeof finalize === 'function') finalize(ask)
      asks.set(ask.ask_id, ask)
      append({ op: 'ask', ask })
      return { ask, existing: false }
    },
    get: id => asks.get(id) ?? null,
    // The LLM summary of an open ask (hub/asksummary.js), display only: it never touches status, risk, auto_after_s, auto_at or signed.
    // -> true when stored, false on an unknown / not open ask or a bad shape.
    setAi(askId, ai) {
      const a = asks.get(askId)
      if (!a || a.status !== OPEN || !validAi(ai)) return false
      set(a, { ai: { summary: [...ai.summary], risk: ai.risk, llm_risk: ai.llm_risk, unrated: ai.unrated, model: ai.model, ms: ai.ms } })
      return true
    },

    // First write wins. `answer` is already checked against the ask's options / allow_free_text by the caller.
    // -> the ask; throws AskError 404 not_found, 409 already_answered (answered or consumed), 409 ask_closed (expired, withdrawn).
    // index: the option the answer names (a number) or null; picked: the owner tapped the option (default: index is a number),
    // false for typed text whose leading option letter was parsed (the full text stays in `answer`, `rest` is the text after the letter).
    // extra: more fields for the same change (a signed ask's signed_approval).
    answer(id, { answer, by = 'phone', index = null, picked = index !== null, rest = null, deferred = false, auto = false, extra = null }) {
      const a = asks.get(id)
      if (!a || a.kind !== 'ask') throw new AskError(404, 'not_found', 'no such ask')
      const t = now()
      if (a.status === OPEN && a.expires_at <= t) expire(a, t, 'ttl')
      if (a.status === 'answered' || a.status === 'consumed') throw new AskError(409, 'already_answered', 'this ask was already answered')
      if (a.status !== OPEN) throw new AskError(409, 'ask_closed', `this ask is ${a.status}`)
      // the answer waits for the session as long as an ask may stay open
      const named = Number.isInteger(index) && index >= 0 && index < a.options.length
      const out = set(a, {
        status: 'answered', answer, answer_index: named ? index : null, answer_picked: named && picked === true,
        answer_letter: named ? optionLetter(index) : null, answer_option: named ? stripOptionPrefix(a.options[index], index) : null, answer_rest: named && picked !== true ? rest : null,
        answered_by: by, answered_at: t, expires_at: t + a.ttl_s * 1000,
        deferred: deferred === true, auto: auto === true, changed_at: null, history: [],
        ...(extra ?? {}),
      })
      logDecision(out, 'answered', t)
      return out
    },
    // The owner changed a delivered answer. `answered` -> the answer is replaced, answered_at is kept, changed_at is now,
    // the replaced answer goes to history (max 5, oldest dropped) and the delivery state is cleared so the new answer is sent again.
    // `consumed` -> the same, but only with allowConsumed (the phone told the session to redo): the status stays consumed.
    // `open` -> 409 not_answered; `expired` / `withdrawn` -> 409 ask_closed; unknown or kind info -> 404 not_found.
    reanswer(id, { answer, by = 'phone', index = null, picked = index !== null, rest = null, deferred = false, allowConsumed = false, extra = null }) {
      const a = asks.get(id)
      if (!a || a.kind !== 'ask') throw new AskError(404, 'not_found', 'no such ask')
      const t = now()
      if (a.status === OPEN && a.expires_at <= t) expire(a, t, 'ttl')
      if (a.status === OPEN) throw new AskError(409, 'not_answered', 'this ask has no answer to change')
      if (a.status === 'expired' || a.status === 'withdrawn') throw new AskError(409, 'ask_closed', `this ask is ${a.status}`)
      // used = the agent already acted on it: consumed, or (a subagent's ask) the answer was read with ask_get / ask_wait
      const used = a.status === 'consumed' || (a.status === 'answered' && !!a.from_agent && !!a.answer_read_at)
      if (used && !allowConsumed) throw new AskError(409, 'consumed', 'the agent already used this answer')
      const named = Number.isInteger(index) && index >= 0 && index < a.options.length
      const history = [...(Array.isArray(a.history) ? a.history : []), {
        answer: a.answer, answer_index: a.answer_index ?? null, at: a.changed_at ?? a.answered_at ?? null, by: a.answered_by ?? null,
      }].slice(-5)
      const out = set(a, {
        answer, answer_index: named ? index : null, answer_picked: named && picked === true,
        answer_letter: named ? optionLetter(index) : null, answer_option: named ? stripOptionPrefix(a.options[index], index) : null, answer_rest: named && picked !== true ? rest : null,
        answered_by: by, deferred: deferred === true, auto: false, changed_at: t, history,
        ...(used ? {} : { answer_msg_id: null, delivered_via: null, answer_read_at: null, answer_notice_at: null, orphan_held_at: null }),
        expires_at: t + a.ttl_s * 1000,
        ...(extra ?? {}),
      })
      logDecision(out, 'reanswered', t)
      return out
    },
    // A deploy / merge approval was used (approval_check consume=1): single use.
    // the owner asked back about an open ask: it is no longer answered by the timer
    holdAuto: a => set(a, { auto_at: null }),
    markSignedUsed: (a, t = now()) => set(a, { signed_approval: { ...a.signed_approval, used_at: t } }),
    // Open low-risk asks whose auto_after_s has passed and that have a recommended option: the hub answers them itself (hub/meshd.js).
    // Never risk "high" / absent, never an ask without a recommended option, never one that is already expired.
    autoDue: (t = now()) => [...asks.values()].filter(a => a.kind === 'ask' && a.status === OPEN && a.expires_at > t && !a.signed && a.risk === 'low' && Number.isInteger(a.auto_after_s) && Number.isInteger(a.auto_at) && a.auto_at <= t
      && Number.isInteger(a.recommended) && a.recommended >= 0 && a.recommended < a.options.length),
    // true when reanswer needs the notify path: the agent already used the answer (see reanswer)
    answerUsed: a => a.status === 'consumed' || (a.status === 'answered' && !!a.from_agent && !!a.answer_read_at),
    // delivered_via marks that the answer left the hub (so a restart does not send it again): 'mesh' = message queued,
    // 'agentd' = the same-machine agentd confirmed it, or had taken the request (it may still be running it),
    // 'orphan' = re-routed to another live session of the same node and project after the asking session ended.
    attachAnswerMsg: (a, msgId) => set(a, { answer_msg_id: msgId, delivered_via: 'mesh' }),
    markOrphanHeld: (a, t = now()) => (a.orphan_held_at ? a : set(a, { orphan_held_at: t })),
    attachOrphanMsg: (a, msgId, info) => set(a, { answer_msg_id: msgId, delivered_via: 'orphan', orphan_held_at: null, orphan: { ...info, count: (a.orphan?.count ?? 0) + 1 } }),
    consumeOrphan(id, by) {
      const a = asks.get(id)
      if (!a) throw new AskError(404, 'not_found', 'no such ask')
      if (a.status === 'consumed') return a
      if (a.status !== 'answered') throw new AskError(409, a.status === OPEN ? 'not_answered' : 'ask_closed', `this ask is ${a.status}`)
      return set(a, { status: 'consumed', final_at: now(), consumed_by: by })
    },
    markDelivered: (a, via) => set(a, { delivered_via: via }),
    // answered, live, and nothing sent yet: what a restart that interrupted the delivery still owes
    undelivered: (t = now()) => [...asks.values()].filter(a => a.kind === 'ask' && a.status === 'answered' && a.expires_at > t && !a.answer_msg_id && !a.delivered_via),
    // A blocking ask still open `afterMs` after it was posted gets its phone push once more (markRenotified is written before the push is sent:
    // a restart never sends it twice, a crash between the two loses it).
    dueRenotify: (t = now(), afterMs) => [...asks.values()].filter(a => a.kind === 'ask' && a.blocking && a.status === OPEN && !a.renotified_at && a.expires_at > t && a.created_at + afterMs <= t),
    markRenotified: a => set(a, { renotified_at: now() }),
    // An ask with a from_agent belongs to that subagent: the answer is not pushed into the session. The session (the agent) reads it with
    // ask_get / ask_wait (markRead); an answer nobody read for a while earns ONE notice (unreadAgentAnswers, markNoticed).
    markRead: a => (a.answer_read_at ? a : set(a, { answer_read_at: now() })),
    markNoticed: a => set(a, { answer_notice_at: now() }),
    unreadAgentAnswers: (t = now(), afterMs) => [...asks.values()].filter(a => a.kind === 'ask' && a.status === 'answered' && a.from_agent && !a.answer_read_at && !a.answer_notice_at && (a.changed_at ?? a.answered_at) + afterMs <= t),
    // The hub marked this answer message read by the addressed session: the ask it answered closes by itself.
    // No `who`: the caller is the hub. -> the ask, or null (unknown message, or already consumed / expired / withdrawn).
    consumeByAnswerMsg(msgId) {
      for (const a of asks.values()) if (a.answer_msg_id === msgId && a.status === 'answered') return set(a, { status: 'consumed', final_at: now() })
      return null
    },

    // The asking session (same node, session name and epoch) marks the answer as handled.
    consume(id, who) {
      const a = this.owned(id, who)
      if (a.status === 'consumed') return a
      if (a.status !== 'answered') throw new AskError(409, a.status === OPEN ? 'not_answered' : 'ask_closed', `this ask is ${a.status}`)
      return set(a, { status: 'consumed', final_at: now() })
    },
    // The asking session takes the ask back. reason: 'no_longer_needed' (default) or 'answered_in_terminal' (with the
    // answer the owner gave in the terminal, <= 200 chars, optional why <= 160 chars, optional 0-based answer_index).
    // The first reason wins: repeating it returns the ask as it is.
    withdraw(id, who, { reason, answer, why, answer_index } = {}) {
      const wreason = reason === undefined || reason === null ? 'no_longer_needed' : reason
      if (!WITHDRAW_REASONS.includes(wreason)) throw bad('bad_reason', `reason must be one of ${WITHDRAW_REASONS.join(', ')}`)
      let text = null
      if (answer !== undefined && answer !== null) {
        if (typeof answer !== 'string') throw bad('bad_answer', 'answer must be a string')
        text = oneLine(answer) || null
        if (text !== null && text.length > LIMITS.withdrawAnswer) throw bad('bad_answer', `answer is longer than ${LIMITS.withdrawAnswer} characters`)
        if (wreason !== 'answered_in_terminal') throw bad('bad_answer', 'an answer is only allowed with reason answered_in_terminal')
      }
      let wwhy = null
      if (why !== undefined && why !== null) {
        if (typeof why !== 'string') throw bad('bad_why', 'why must be a string')
        wwhy = oneLine(why) || null
        if (wwhy !== null && wwhy.length > LIMITS.why) throw bad('bad_why', `why is longer than ${LIMITS.why} characters`)
        if (wreason !== 'answered_in_terminal') throw bad('bad_why', 'why is only allowed with reason answered_in_terminal')
      }
      const hasIdx = answer_index !== undefined && answer_index !== null
      if (hasIdx) {
        if (!Number.isInteger(answer_index) || answer_index < 0) throw bad('bad_answer_index', 'answer_index must be a non-negative integer')
        if (wreason !== 'answered_in_terminal') throw bad('bad_answer_index', 'answer_index is only allowed with reason answered_in_terminal')
      }
      const a = this.owned(id, who)
      if (hasIdx && answer_index >= a.options.length) {
        throw bad('bad_answer_index', `answer_index must be the index of one of the ask's options (0..${Math.max(0, a.options.length - 1)}) or absent`)
      }
      if (a.status === 'withdrawn') return a
      if (a.status !== OPEN) throw new AskError(409, a.status === 'answered' || a.status === 'consumed' ? 'already_answered' : 'ask_closed', `this ask is ${a.status}`)
      const t = now()
      const out = set(a, { status: 'withdrawn', final_at: t, withdraw_reason: wreason, withdraw_answer: text, withdraw_why: wwhy, withdraw_index: hasIdx ? answer_index : null })
      logDecision(out, 'withdrawn', t)
      return out
    },
    // The ask of this session and this epoch, else 404 (not its ask) / 409 stale_epoch.
    owned(id, who) {
      const a = asks.get(id)
      if (!a || !ownedBy(a, who.node, who.session)) throw new AskError(404, 'not_found', 'no such ask for this session')
      if (a.session_epoch !== who.epoch) throw new AskError(409, 'stale_epoch', 'this ask belongs to an earlier run of the session (restart, /clear, resume)')
      return a
    },
    // The phone looked at an info note: it clears. -> the ask, or null when it was not an open info.
    seen(id) {
      const a = asks.get(id)
      if (!a || a.kind !== 'info' || a.status !== OPEN) return null
      return set(a, { status: 'consumed', final_at: now(), seen_at: now() })
    },

    // Asks of the caller's project (same node, same project, never another) or of its own session; only live
    // ones (open, answered not yet consumed), kind ask. An empty project falls back to the session.
    listFor(who, scope = 'project', project = '') {
      const t = now()
      return [...asks.values()].filter(a => a.kind === 'ask' && live(a) && a.expires_at > t && a.from_node === who.node && (scope === 'session' || !project
        ? ownedBy(a, who.node, who.session) && a.session_epoch === who.epoch
        : a.project === project))
    },
    // For the phone: [...] newest first inside each group (the caller orders the groups).
    all: () => [...asks.values()],

    expireDue(t = now()) {
      const out = []
      for (const a of asks.values()) if (live(a) && a.expires_at <= t) out.push(expire(a, t, 'ttl'))
      return out
    },
    // The session `node/session` runs under another epoch: its live asks expire. keepEpoch: the epoch that stays.
    // (B1: the hub no longer calls this; a lease that ends keeps its asks, see keepSession / expireConversation.)
    expireSession(node, session, keepEpoch = null, reason = 'epoch') {
      const t = now(), out = []
      for (const a of asks.values()) if (live(a) && ownedBy(a, node, session) && a.session_epoch !== keepEpoch) out.push(expire(a, t, reason))
      return out
    },
    // The headless run of this session ended and keeps its asks: its live asks are marked kept, which takes the open ones out
    // of the per-node cap of live sessions (they still count for the global cap and keep their TTL). Kept asks have a pool of
    // their own per node, as large as the per-node cap: asks that would not fit (oldest of the session first) are not kept, they
    // expire (reason 'kept_cap') as without keep_asks, so keep_asks cannot be used to open asks without bound.
    // unkeepSession undoes it when the session registers again (the resumed run is live, so its asks count as before).
    // -> the asks now kept (an array); its `expired` property lists the asks that did not fit.
    // exceptEpoch: the asks of that epoch (the lease that just took the name) are left alone.
    // conv (B2, several conversations under one name): only the asks of that conversation.
    keepSession(node, session, exceptEpoch = null, conv = null) {
      const t = now(), limit = maxOpenNode()
      let pool = 0
      for (const a of asks.values()) if (a.kept && live(a) && a.from_node === node) pool++
      const mine = [...asks.values()].filter(a => live(a) && ownedBy(a, node, session) && !a.kept && (exceptEpoch === null || a.session_epoch !== exceptEpoch) && (conv === null || a.conv === conv)).sort((x, y) => x.created_at - y.created_at)
      const kept = [], expired = []
      for (const a of mine) {
        if (pool < limit) { pool++; kept.push(set(a, { kept: true })) } else expired.push(expire(a, t, 'kept_cap'))
      }
      kept.expired = expired
      return kept
    },
    // epoch (optional): only the asks of that epoch (the others stay with the lease they were left behind by).
    unkeepSession(node, session, epoch = null) {
      const out = []
      for (const a of asks.values()) if (a.kept && ownedBy(a, node, session) && (epoch === null || a.session_epoch === epoch)) out.push(set(a, { kept: false }))
      return out
    },
    // Sessions that left the registry: every live ask whose owner is not known any more.
    expireOrphans(isKnown, reason = 'session_gone') {
      const t = now(), out = []
      for (const a of asks.values()) if (live(a) && !isKnown(a.from_node, a.from_session)) out.push(expire(a, t, reason))
      return out
    },
    // B1: a dormant conversation was dropped: its live asks expire (reason 'conversation_dropped'). Asks that carry no `conv`
    // (posted before B1) are matched by the dropped conversation's last name and lease.
    expireConversation(conv, reason = 'conversation_dropped') {
      const t = now(), out = []
      for (const a of asks.values()) {
        if (!live(a)) continue
        if (a.conv ? a.conv === conv.id : (ownedBy(a, conv.node, conv.name) && a.session_epoch === conv.lease?.session_id)) out.push(expire(a, t, reason))
      }
      return out
    },
    // B1 takeover (the conversation continues under another session id, maybe another name): the live asks of
    // from = { session, epoch } follow to = { session, epoch }. One `rebind` op in asks.jsonl, none when nothing matches.
    // deferLog: the asks move in memory now, the log op is written by the function returned (called once the hub's other state is durable;
    // the op is never written when nothing matched).
    rebind(node, from, to, { deferLog = false } = {}) {
      const rec = { op: 'rebind', node, from_session: from.session, from_epoch: from.epoch, to_session: to.session, to_epoch: to.epoch }
      const n = applyRebind(rec)
      if (deferLog) return () => { if (n) append(rec) }
      if (n) append(rec)
      return n
    },
    // Start-up repair after a crash in the middle of a takeover: the live asks of a conversation whose lease is running belong to its
    // current holder (name + session id), whatever the log said. -> how many moved.
    reconcileLease(conv) {
      if (conv.lease_ended_at !== null || !conv.lease?.session_id) return 0
      let n = 0
      for (const a of asks.values()) {
        if (live(a) && a.conv === conv.id && a.from_node === conv.node && (a.from_session !== conv.name || a.session_epoch !== conv.lease.session_id)) {
          set(a, { from_session: conv.name, session_epoch: conv.lease.session_id }); n++
        }
      }
      return n
    },
    // Start-up repair: the asks of the name `from` (a conversation that no session record points to) belong to `to`, the conversation that
    // holds the name now (reconcileLease then puts the live ones on its lease). -> how many moved.
    // anyName: all the asks of `from` move, whatever name they carry (the holder was found by session id, not by name).
    readdress(from, to, { anyName = false } = {}) {
      let n = 0
      for (const a of asks.values()) if (a.conv === from.id && (anyName || ownedBy(a, from.node, from.name))) { set(a, { conv: to.id }); n++ }
      return n
    },
    // Start-up repair: an ask whose conversation nobody knows belongs to the conversation that holds its name (holderOf(node, name) -> id | undefined).
    readdressUnknown(isKnown, holderOf) {
      let n = 0
      for (const a of asks.values()) {
        if (!a.conv || isKnown(a.conv)) continue
        const to = holderOf(a.from_node, a.from_session)
        if (to) { set(a, { conv: to }); n++ }
      }
      return n
    },
    // The session name changed (rename / merge, same epoch): its asks follow.
    // conv (optional): the conversation the asks belong to from now on (the old name's conversation was folded into it).
    rename(node, from, to, conv = null) {
      for (const a of asks.values()) if (ownedBy(a, node, from)) set(a, { from_session: to, ...(conv && a.conv ? { conv } : {}) })
    },
    sweep(t = now()) {
      const dropped = prune(t)
      if (dropped) try { rewrite() } catch (e) { logger('meshd', `asks compaction failed: ${e.message}`) }
      return dropped
    },
    size: () => asks.size,
    compact: rewrite,
    readDecisions,
  }
}
