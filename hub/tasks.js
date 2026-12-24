// Task lists (hub side): one list per agent session, keyed by the conversation id the caller passes.
// The store knows nothing about conversations; `me` = { key, node, session, project } names the caller's list
// and is refreshed into its meta on every write.
//
// List shape:
//   { key, node, session, project, scope, revision, next_id, created_at, updated_at, touched_at,
//     archived_at, handed_to, items: [{ id, title, status, order, owner, created_at, updated_at, completed_at }] }
// - revision: 0 while the list was never written (set with base_revision 0 creates it), +1 on every write that
//   changes content and never down. Callers pass base_revision to get a 409 instead of overwriting a newer list.
// - id: 't1', 't2' ... from next_id (generated ids are never reused) or a caller-given id. order is the 1-based
//   index in items and is renumbered on every write.
// - status: todo | doing | blocked | done | cancelled ("open" = the first three). completed_at is set while an
//   item is done or cancelled; reopening clears it.
// - archived_at / handed_to: handoff moved the open items to another list and left this one behind.
// - touched_at: the last write by the owner, a no-op write included; updated_at only moves with content.
//
// A sub-agent (actor.agent = a non-empty name) may only change the STATUS of items whose owner is that name
// (todo | doing | blocked | done, not cancelled): no title, owner, scope, add, set or handoff.
//
// No secret is stored in memory or on disk: every title, scope and owner is whitespace-collapsed, control
// characters become one space and the text goes through redact() before the limits are checked.
//
// <data dir>/tasks.json = { schema: 1, lists: { <key>: list } }, written atomically (tmp + rename) after every
// changing operation. A missing, torn or garbage file starts empty and never throws; malformed lists and items
// are dropped or clamped.
import fs from 'node:fs'
import path from 'node:path'
import { redact } from '../lib/transcript.js'

export const TASK_LIMITS = { title: 200, scope: 200, owner: 60, open: 100, total: 300, lists: 1000, retainMs: 30 * 24 * 3600_000 }
export const STATUSES = ['todo', 'doing', 'blocked', 'done', 'cancelled']
export const OPEN_STATUSES = ['todo', 'doing', 'blocked']
const TERMINAL = new Set(['done', 'cancelled'])
const OPEN = new Set(OPEN_STATUSES)
const SUBAGENT_STATUSES = new Set(['todo', 'doing', 'blocked', 'done'])
const ID_RE = /^[A-Za-z0-9_-]{1,40}$/
// at most 9 digits: a longer one would push next_id past the safe integers and hang the id scan
const GENERATED_ID_RE = /^t(\d{1,9})$/

export class TaskError extends Error {
  constructor(status, code, message, extra) {
    super(message ?? code)
    this.status = status
    this.code = code
    if (extra) { this.extra = extra; Object.assign(this, extra) }
  }
}
const bad = (code, message) => new TaskError(400, code, message)
const idOk = id => typeof id === 'string' && ID_RE.test(id) && redact(id) === id
const forbidden = message => new TaskError(403, 'forbidden', message)

// control characters (newlines too) become one space; then whitespace is collapsed and trimmed
const cleanText = v => String(v).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
const str = v => (v === undefined || v === null ? '' : String(v))
const copyItem = it => ({ ...it })
const copyList = list => ({ ...list, items: list.items.map(copyItem) })

function titleOf(v) {
  const title = typeof v === 'string' ? redact(cleanText(v)) : ''
  if (!title) throw bad('bad_title', 'title is required')
  if (title.length > TASK_LIMITS.title) throw bad('bad_title', `title is longer than ${TASK_LIMITS.title} characters`)
  return title
}
function statusOf(v) {
  if (typeof v !== 'string' || !STATUSES.includes(v)) throw bad('bad_status', `status must be one of ${STATUSES.join(', ')}`)
  return v
}
function ownerOf(v) {
  if (v === undefined || v === null) return null
  if (typeof v !== 'string') throw bad('bad_owner', 'owner must be a string')
  const owner = redact(cleanText(v))
  if (owner.length > TASK_LIMITS.owner) throw bad('bad_owner', `owner is longer than ${TASK_LIMITS.owner} characters`)
  return owner || null
}
function scopeOf(v) {
  if (v === undefined || v === null) return ''
  if (typeof v !== 'string') throw bad('bad_scope', 'scope must be a string')
  const scope = redact(cleanText(v))
  if (scope.length > TASK_LIMITS.scope) throw bad('bad_scope', `scope is longer than ${TASK_LIMITS.scope} characters`)
  return scope
}
const agentOf = actor => (actor && typeof actor.agent === 'string' && actor.agent ? actor.agent : null)
const renumber = list => { list.items.forEach((it, i) => { it.order = i + 1 }) }

// The public shape: the list fields without next_id, plus the counts.
function publicView(list) {
  if (!list) return null
  const items = list.items.map(copyItem)
  return {
    key: list.key, node: list.node, session: list.session, project: list.project, scope: list.scope,
    revision: list.revision, created_at: list.created_at, updated_at: list.updated_at, touched_at: list.touched_at,
    archived_at: list.archived_at, handed_to: list.handed_to, items,
    counts: { open: items.filter(it => OPEN.has(it.status)).length, total: items.length },
  }
}

function blankList(key, me, t) {
  return {
    key, node: str(me.node), session: str(me.session), project: str(me.project),
    scope: '', revision: 0, next_id: 1,
    created_at: t, updated_at: t, touched_at: t, archived_at: null, handed_to: null, items: [],
  }
}
function refreshMeta(list, me) {
  list.key = me.key
  list.node = str(me.node)
  list.session = str(me.session)
  list.project = str(me.project)
}
function sameContent(list, scope, items) {
  if (list.scope !== scope || list.items.length !== items.length) return false
  for (let i = 0; i < items.length; i++) {
    const a = list.items[i], b = items[i]
    if (a.id !== b.id || a.title !== b.title || a.status !== b.status || a.owner !== b.owner) return false
  }
  return true
}

// set() replaces the whole list: validate every item into a fresh array before anything is touched.
function buildItems(raw, prev, seed, t) {
  if (!Array.isArray(raw)) throw bad('bad_items', 'items must be an array')
  const given = new Set()
  for (const item of raw) {
    if (!item || typeof item !== 'object') throw bad('bad_title', 'each item needs a title')
    if (item.id === undefined || item.id === null) continue
    if (!idOk(item.id)) throw bad('bad_id', 'id must be 1-40 letters, digits, "_" or "-"')
    if (given.has(item.id)) throw bad('duplicate_id', `duplicate id ${item.id}`)
    given.add(item.id)
  }
  let next = seed
  const gen = () => { for (;;) { const id = `t${next++}`; if (!given.has(id)) return id } }
  const items = []
  for (const rawItem of raw) {
    const id = rawItem.id === undefined || rawItem.id === null ? gen() : rawItem.id
    const title = titleOf(rawItem.title)
    const status = rawItem.status === undefined || rawItem.status === null ? 'todo' : statusOf(rawItem.status)
    const owner = ownerOf(rawItem.owner)
    const old = prev.get(id)
    const keepsCompletion = old && TERMINAL.has(old.status) && TERMINAL.has(status)
    items.push({
      id, title, status, order: items.length + 1, owner,
      created_at: old ? old.created_at : t,
      updated_at: old && old.title === title && old.status === status && old.owner === owner ? old.updated_at : t,
      completed_at: TERMINAL.has(status) ? (keepsCompletion && Number.isFinite(old.completed_at) ? old.completed_at : t) : null,
    })
  }
  for (const id of given) { const m = GENERATED_ID_RE.exec(id); if (m) next = Math.max(next, Number(m[1]) + 1) }
  return { items, next }
}

// A saved list, made safe: unknown fields go, bad items are dropped, numbers and text are clamped.
function loadList(key, raw, t) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const list = {
    key,
    node: typeof raw.node === 'string' ? raw.node : '',
    session: typeof raw.session === 'string' ? raw.session : '',
    project: typeof raw.project === 'string' ? raw.project : '',
    scope: typeof raw.scope === 'string' ? redact(cleanText(raw.scope)).slice(0, TASK_LIMITS.scope) : '',
    revision: Number.isInteger(raw.revision) && raw.revision >= 0 ? raw.revision : 0,
    next_id: Number.isInteger(raw.next_id) && raw.next_id >= 1 && raw.next_id <= 1e10 ? raw.next_id : 1,
    created_at: Number.isFinite(raw.created_at) ? raw.created_at : t,
    updated_at: Number.isFinite(raw.updated_at) ? raw.updated_at : t,
    touched_at: Number.isFinite(raw.touched_at) ? raw.touched_at : t,
    archived_at: Number.isFinite(raw.archived_at) ? raw.archived_at : null,
    handed_to: typeof raw.handed_to === 'string' ? raw.handed_to : null,
    items: [],
  }
  const seen = new Set()
  for (const it of Array.isArray(raw.items) ? raw.items : []) {
    if (list.items.length >= TASK_LIMITS.total) break
    if (!it || typeof it !== 'object') continue
    if (typeof it.id !== 'string' || !ID_RE.test(it.id) || seen.has(it.id)) continue
    if (typeof it.title !== 'string') continue
    const title = redact(cleanText(it.title)).slice(0, TASK_LIMITS.title)
    if (!title) continue
    const owner = typeof it.owner === 'string' ? redact(cleanText(it.owner)).slice(0, TASK_LIMITS.owner) : ''
    seen.add(it.id)
    list.items.push({
      id: it.id, title,
      status: STATUSES.includes(it.status) ? it.status : 'todo',
      order: list.items.length + 1,
      owner: owner || null,
      created_at: Number.isFinite(it.created_at) ? it.created_at : t,
      updated_at: Number.isFinite(it.updated_at) ? it.updated_at : t,
      completed_at: Number.isFinite(it.completed_at) ? it.completed_at : null,
    })
    const m = GENERATED_ID_RE.exec(it.id)
    if (m) list.next_id = Math.max(list.next_id, Number(m[1]) + 1)
  }
  return list
}

export function createTaskStore({ file = null, now = Date.now, logger = () => {} } = {}) {
  const lists = new Map()     // key -> list

  function persist() {
    if (!file) return
    try {
      const tmp = `${file}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify({ schema: 1, lists: Object.fromEntries(lists) }, null, 2))
      fs.renameSync(tmp, file)
    } catch (e) { logger('meshd', `tasks store failed: ${e.message}`) }
  }

  if (file) {
    try { fs.mkdirSync(path.dirname(file), { recursive: true }) } catch { /* persist reports it */ }
    let raw = null
    try { raw = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { /* absent, torn or garbage: start empty */ }
    const saved = raw && typeof raw === 'object' && raw.lists && typeof raw.lists === 'object' ? raw.lists : {}
    const t = now()
    for (const [key, value] of Object.entries(saved)) {
      const list = loadList(key, value, t)
      if (list) lists.set(key, list)
    }
  }

  function keyOf(me) {
    const key = me?.key
    if (typeof key !== 'string' || !key) throw bad('bad_key', 'key is required')
    return key
  }

  function room() {
    if (lists.size >= TASK_LIMITS.lists) throw new TaskError(429, 'too_many_lists', `the hub keeps at most ${TASK_LIMITS.lists} task lists`)
  }

  function get(key) {
    const list = lists.get(key)
    return list ? copyList(list) : null
  }
  const all = () => [...lists.values()].map(copyList)

  function set(me, body = {}, actor = null) {
    if (agentOf(actor)) throw forbidden('a sub-agent cannot replace a task list')
    const t = now()
    const key = keyOf(me)
    const current = lists.get(key) ?? null
    if (current && current.archived_at !== null) throw new TaskError(409, 'archived', 'this list was handed off')
    const base = body.base_revision
    if (!Number.isInteger(base)) throw bad('bad_base_revision', 'base_revision must be an integer')
    if (base !== (current ? current.revision : 0)) {
      throw new TaskError(409, 'conflict', 'list changed since that revision', { current_revision: current ? current.revision : 0, list: publicView(current) })
    }
    const scope = scopeOf(body.scope)
    const prev = new Map((current ? current.items : []).map(it => [it.id, it]))
    const built = buildItems(body.items, prev, current ? current.next_id : 1, t)
    if (built.items.length > TASK_LIMITS.total) throw bad('too_many', `a list holds at most ${TASK_LIMITS.total} items`)
    if (built.items.filter(it => OPEN.has(it.status)).length > TASK_LIMITS.open) throw bad('too_many_open', `a list holds at most ${TASK_LIMITS.open} open items`)
    const changed = !current || !sameContent(current, scope, built.items)
    if (!current) room()
    const list = current ?? blankList(key, me, t)
    if (!current) lists.set(key, list)
    refreshMeta(list, me)
    list.touched_at = t
    if (changed) {
      list.scope = scope
      list.items = built.items
      list.next_id = built.next
      list.revision += 1
      list.updated_at = t
    }
    if (changed) persist()
    return { list: publicView(list), changed }
  }

  function add(me, body = {}, actor = null) {
    if (agentOf(actor)) throw forbidden('a sub-agent cannot add tasks')
    const t = now()
    const key = keyOf(me)
    const current = lists.get(key) ?? null
    if (current && current.archived_at !== null) throw new TaskError(409, 'archived', 'this list was handed off')
    const items = current ? current.items : []
    const wanted = body.id
    // an id that is already there wins over a stale base_revision: that is what makes a retried add idempotent
    if (wanted !== undefined && wanted !== null) {
      if (!idOk(wanted)) throw bad('bad_id', 'id must be 1-40 letters, digits, "_" or "-"')
      const existing = items.find(it => it.id === wanted)
      if (existing) return { list: publicView(current), item: copyItem(existing), existing: true, changed: false }
    }
    const base = body.base_revision
    if (base !== undefined && base !== null) {
      if (!Number.isInteger(base)) throw bad('bad_base_revision', 'base_revision must be an integer')
      if (base !== (current ? current.revision : 0)) {
        throw new TaskError(409, 'conflict', 'list changed since that revision', { current_revision: current ? current.revision : 0, list: publicView(current) })
      }
    }
    const title = titleOf(body.title)
    const status = body.status === undefined || body.status === null ? 'todo' : statusOf(body.status)
    const owner = ownerOf(body.owner)
    if (items.length + 1 > TASK_LIMITS.total) throw bad('too_many', `a list holds at most ${TASK_LIMITS.total} items`)
    if (items.filter(it => OPEN.has(it.status)).length + (OPEN.has(status) ? 1 : 0) > TASK_LIMITS.open) {
      throw bad('too_many_open', `a list holds at most ${TASK_LIMITS.open} open items`)
    }
    let id = wanted
    let next = current ? current.next_id : 1
    if (id === undefined || id === null) {
      while (items.some(it => it.id === `t${next}`)) next++
      id = `t${next}`
      next += 1
    } else {
      const m = GENERATED_ID_RE.exec(id)
      if (m) next = Math.max(next, Number(m[1]) + 1)
    }
    if (!current) room()
    const list = current ?? blankList(key, me, t)
    if (!current) lists.set(key, list)
    const item = { id, title, status, order: list.items.length + 1, owner, created_at: t, updated_at: t, completed_at: TERMINAL.has(status) ? t : null }
    list.items.push(item)
    list.next_id = Math.max(list.next_id, next)
    refreshMeta(list, me)
    list.revision += 1
    list.updated_at = t
    list.touched_at = t
    persist()
    return { list: publicView(list), item: copyItem(item), existing: false, changed: true }
  }

  function update(me, body = {}, actor = null) {
    const t = now()
    const agent = agentOf(actor)
    const key = keyOf(me)
    const list = lists.get(key) ?? null
    if (!list) throw new TaskError(404, 'not_found', 'no such task')
    if (list.archived_at !== null) throw new TaskError(409, 'archived', 'this list was handed off')
    const base = body.base_revision
    if (base !== undefined && base !== null) {
      if (!Number.isInteger(base)) throw bad('bad_base_revision', 'base_revision must be an integer')
      if (base !== list.revision) {
        throw new TaskError(409, 'conflict', 'list changed since that revision', { current_revision: list.revision, list: publicView(list) })
      }
    }
    const item = typeof body.id === 'string' ? list.items.find(it => it.id === body.id) : null
    if (!item) throw new TaskError(404, 'not_found', 'no such task')
    if (agent) {
      if (body.title !== undefined || body.owner !== undefined || body.scope !== undefined) throw forbidden('a sub-agent may only change the status of its own items')
      if (body.status !== undefined && body.status !== null && !SUBAGENT_STATUSES.has(body.status)) throw forbidden('a sub-agent may only set todo, doing, blocked or done')
      if (item.owner !== agent) throw forbidden('a sub-agent may only change the status of its own items')
    }
    const newTitle = body.title !== undefined ? titleOf(body.title) : undefined
    const newStatus = body.status !== undefined && body.status !== null ? statusOf(body.status) : undefined
    const newOwner = body.owner !== undefined ? ownerOf(body.owner) : undefined
    const newScope = body.scope !== undefined ? scopeOf(body.scope) : undefined
    if (newStatus !== undefined && OPEN.has(newStatus) && TERMINAL.has(item.status) &&
        list.items.filter(it => OPEN.has(it.status)).length >= TASK_LIMITS.open) {
      throw bad('too_many_open', `a list holds at most ${TASK_LIMITS.open} open items`)
    }
    let changed = false
    if (newTitle !== undefined && newTitle !== item.title) { item.title = newTitle; changed = true }
    if (newStatus !== undefined && newStatus !== item.status) {
      item.status = newStatus
      item.completed_at = TERMINAL.has(newStatus) ? t : null
      changed = true
    }
    if (newOwner !== undefined && newOwner !== item.owner) { item.owner = newOwner; changed = true }
    if (newScope !== undefined && newScope !== list.scope) { list.scope = newScope; changed = true }
    refreshMeta(list, me)
    list.touched_at = t
    if (changed) {
      item.updated_at = t
      renumber(list)
      list.revision += 1
      list.updated_at = t
    }
    if (changed) persist()
    return { list: publicView(list), item: copyItem(item), changed }
  }

  const done = (me, body = {}, actor = null) => update(me, { id: body.id, base_revision: body.base_revision, status: 'done' }, actor)

  // Move the open items of fromKey to the end of toMe's list (created when absent), then archive the source.
  function handoff(fromKey, toMe, { agent = null } = {}) {
    if (typeof agent === 'string' && agent) throw forbidden('a sub-agent cannot hand off a list')
    const t = now()
    const key = keyOf(toMe)
    const source = lists.get(fromKey) ?? null
    if (!source) throw new TaskError(404, 'not_found', 'no such task list')
    if (source.archived_at !== null) {
      if (source.handed_to === key) return { moved: 0, already: true }
      throw new TaskError(409, 'archived', 'this list was already handed off')
    }
    if (fromKey === key) throw bad('bad_target', 'a list cannot be handed to itself')
    const target = lists.get(key) ?? null
    if (target && target.archived_at !== null) throw new TaskError(409, 'archived', 'the target list was handed off')
    const moving = source.items.filter(it => OPEN.has(it.status))
    const targetItems = target ? target.items : []
    if (targetItems.filter(it => OPEN.has(it.status)).length + moving.length > TASK_LIMITS.open) {
      throw new TaskError(409, 'too_many_open', `the target list holds at most ${TASK_LIMITS.open} open items`)
    }
    if (targetItems.length + moving.length > TASK_LIMITS.total) {
      throw new TaskError(409, 'too_many', `the target list holds at most ${TASK_LIMITS.total} items`)
    }
    if (!target) room()
    const dst = target ?? blankList(key, toMe, t)
    if (!target) lists.set(key, dst)
    for (const it of moving) {
      let n = dst.next_id
      while (dst.items.some(x => x.id === `t${n}`)) n++
      dst.items.push({ id: `t${n}`, title: it.title, status: it.status, order: dst.items.length + 1, owner: it.owner, created_at: t, updated_at: t, completed_at: null })
      dst.next_id = n + 1
    }
    source.items = source.items.filter(it => !OPEN.has(it.status))
    renumber(source)
    source.archived_at = t
    source.handed_to = key
    source.revision += 1
    source.updated_at = t
    source.touched_at = t
    refreshMeta(dst, toMe)
    dst.revision += 1
    dst.updated_at = t
    dst.touched_at = t
    persist()
    return { moved: moving.length, already: false }
  }

  function sweep(t = now()) {
    let items = 0, removed = 0
    for (const [key, list] of [...lists]) {
      if (list.archived_at !== null && t - list.archived_at > TASK_LIMITS.retainMs) {
        lists.delete(key)
        removed++
        continue
      }
      const kept = list.items.filter(it => !(TERMINAL.has(it.status) && Number.isFinite(it.completed_at) && t - it.completed_at > TASK_LIMITS.retainMs))
      if (kept.length !== list.items.length) {
        items += list.items.length - kept.length
        list.items = kept
        renumber(list)
        list.revision += 1
        list.updated_at = t
      }
      if (list.archived_at === null && list.items.length === 0 && t - list.updated_at > TASK_LIMITS.retainMs) {
        lists.delete(key)
        removed++
      }
    }
    if (items || removed) persist()
    return { items, lists: removed }
  }

  // A renamed session's list goes to its conversation's key `to` (the old items first when `to` already has some).
  function move(from, to, session) {
    const list = lists.get(from)
    if (!list || (from === to && list.session === session)) return
    const next = from === to ? null : lists.get(to)
    if (next) {
      const taken = new Set(list.items.map(it => it.id))
      list.next_id = Math.max(list.next_id, next.next_id)
      for (const it of next.items) list.items.push(taken.has(it.id) ? { ...it, id: `t${list.next_id++}` } : it)
      const over = list.items.length - TASK_LIMITS.total     // a reload would cut the newest ones without a word
      if (over > 0) { list.items.splice(0, over); logger('meshd', `tasks ${to}: dropped the ${over} oldest items over ${TASK_LIMITS.total}`) }
      renumber(list)
      list.revision = Math.max(list.revision, next.revision) + 1
      if (next.items.length) list.archived_at = null
    }
    lists.delete(from)
    Object.assign(list, { key: to, session })
    lists.set(to, list)
    persist()
  }

  return { file, get, all, view: publicView, set, add, update, done, handoff, sweep, move }
}
