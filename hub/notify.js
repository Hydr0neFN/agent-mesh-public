// Phone notification policy (docs/MOBILE.md "Push notifications"): push when a session needs the
// owner or has finished, never for mid-work status messages. Pure and clock-injected: meshd.js feeds
// it status changes and session->phone messages, it decides, collapses and coalesces, and calls
// `send(phone, { title, body, tag, url })` (hub/push.js notify) at most once per window per phone.
//
// Per-phone scope (a preference stored on the hub, `push-prefs.json`):
//   all  (default)  "finished" for every session that was busy >= min_busy, "needs you" for every session
//   mine            both only for sessions the phone messaged in the last 12 h
// A session the phone messaged always gets "finished" and "needs you", whatever the scope or the busy time.
// A session's message to the phone pushes only when it was sent with notify: true.
// "Needs you" needs work to wait on: a fresh session that never ran a turn, has no conversation yet, was never messaged by the
// phone and has no open ask is just sitting at its prompt (`hasWorked` false), so it is not reported, whatever the scope.
// A session `waiting` with the label "dialog open" (the owner's own /mcp, /model ... dialog) is never reported either.
// A housekeeping turn (`housekeeping: true`, e.g. [idle-checkpoint] or /compact) never pushes "finished"; "needs you" is unchanged.
// A turn that ends while the session's own background work goes on is not "finished": meshd.js holds it until that work is over
// (`background` is the one "still running" push of a long hold).
import fs from 'node:fs'

export const SCOPES = ['all', 'mine']
export const DEFAULT_SCOPE = 'all'
export const DEFAULT_WINDOW_MS = 10_000          // events of one phone within this window become ONE notification
export const DEFAULT_MIN_BUSY_S = 60             // a shorter busy stretch is not "finished" (unless the phone asked)
export const DEFAULT_FINISHED_GAP_S = 120        // at most one "finished" per session per this long
export const DEFAULT_PRESENCE_S = 120            // the owner typed in a terminal this recently: no non-blocking push
const MARK_MS = 12 * 3600_000                    // "the phone sent this session something" stays relevant this long
const EXPLICIT_QUIET_MS = 90_000                 // no "finished" right after the session pushed with notify: true
const WAITING_GAP_MS = 60_000                    // at most one "needs you" per session per this long
const MAX_PER_MIN = 5                            // notifications per phone per minute (hub/push.js allows 6 per subscription)
const MAX_PHONES = 20
const MAX_TRACKED = 500                          // per-session memory (gaps), pruned oldest first

const peerUrl = peer => `/chat#/peer/${encodeURIComponent(peer)}`
const REPORT_BODY_CHARS = 100                   // the notification body of a report: the first words of it
const nameOf = key => key.split('/')[1] || key
const HASH_SUFFIX = /-[0-9a-f]{8}$/               // the hub's per-node session disambiguation suffix (`Proj-deb60dae`)
export const TITLE_MAX = 40                     // a lock screen shows the title in one line
export const BODY_MAX = 90                      // and the body in one or two
const ACTIONS = { needs: 'needs you', finished: 'finished', report: 'new report', unread: 'message unread', message: 'new message', auto: 'used your default', background: 'still running in background' }
// Claude Code's registry says waitingFor "dialog open" while the OWNER has a local dialog open (/mcp, /model, /resume ...), which
// is what every new session starts with: it asks nothing of the phone, so it is never "needs you"
export const isDialogLabel = label => /^\s*dialog/i.test(String(label ?? ''))

function prune(map, t, maxAgeMs) {
  if (map.size <= MAX_TRACKED) return
  for (const [k, at] of map) if (t - at > maxAgeMs) map.delete(k)
  while (map.size > MAX_TRACKED) map.delete(map.keys().next().value)
}

// ---- plain text for the notification body ------------------------------------------------------

// A session's last text is markdown; a notification shows it literally. Strip the markup and keep the words:
// fence lines go (the code lines stay, untouched), heading / list / quote markers go, links keep their text,
// emphasis and inline code lose their markers, whitespace collapses to single spaces.
export function plainText(md) {
  let fence = null
  const out = []
  for (const raw of String(md ?? '').split(/\r\n|\r|\n/)) {
    const f = /^\s*(`{3,}|~{3,})[^`\s]*\s*$/.exec(raw)         // a fence line is only the fence and an info word (the one-line preview keeps the rest as text)
    if (fence) {
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length && /^\s*[`~]+\s*$/.test(raw)) fence = null
      else out.push(raw)
      continue
    }
    if (f) { fence = f[1]; continue }
    if (raw.length < 400 && /^[\s:|-]+$/.test(raw) && raw.includes('-') && raw.includes('|')) continue         // table separator row
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(raw)) continue                // horizontal rule
    let l = raw.replace(/^\s{0,3}#{1,6}\s+/, '').replace(/\s+#+\s*$/, '')
    l = l.replace(/^\s*(>\s?)+/, '').replace(/^\s*(?:[-*+]|\d{1,9}[.)])\s+(?:\[[ xX]\]\s+)?/, '')
    l = l.replace(/!?\[([^\]]{0,300})\]\([^)\s]*(?:\s+"[^"]*")?\)/g, '$1')
      .replace(/(`+)(.+?)\1/g, '$2')
      .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, '$2')
      .replace(/~~(?=\S)([\s\S]*?\S)~~/g, '$1')
      .replace(/(^|[^\w*])\*(?=\S)([^*]*?\S)\*(?![\w*])/g, '$1$2')
      .replace(/(^|[^\w])_(?=\S)([^_]*?\S)_(?!\w)/g, '$1$2')
    out.push(l)
  }
  return out.join(' ').replace(/\s+/g, ' ').trim()
}

// ---- short title / body for the lock screen ----------------------------------------------------

// Collapse whitespace, trim and cut to `max` characters; a cut ends with "…". Cut by code points so a
// surrogate pair (an emoji) is never split, and the result never exceeds `max` UTF-16 units.
export function clipText(s, max) {
  max = Math.max(2, max)
  const text = String(s ?? '').replace(/\s+/g, ' ').trim()
  if (text.length <= max) return text
  let out = ''
  for (const ch of text) { if (out.length + ch.length > max - 1) break; out += ch }
  return out.trimEnd() + '…'
}

// A hub-made session name carries a `-` + 8 lowercase hex suffix (`Proj-deb60dae`): the owner reads `Proj`.
export function shortName(name, max = 18) {
  const text = String(name ?? '').replace(/\s+/g, ' ').trim().replace(HASH_SUFFIX, '')
  return clipText(text, max) || 'session'
}

const capAction = action => { const s = String(action ?? '').trim(); return s ? s[0].toUpperCase() + s.slice(1) : '' }

// "<Action>: <session>"; when the name would push it over TITLE_MAX only the name part shrinks.
export function pushTitle(name, action) {
  const act = capAction(action)
  return `${act}: ${shortName(name, TITLE_MAX - act.length - 2)}`
}

export const pushBody = text => clipText(text, BODY_MAX)

// the push of a blocking ask (hub/meshd.js pushBlockingAsk); tag/url keep the ask's deep link.
// `about` (a one-line task label) goes in the title when the asking agent set one; body carries the session name.
export function askPush({ name, about = null, question, askId, again = false }) {
  const action = again ? 'still needs answer' : 'answer needed'
  const label = String(about ?? '').trim()
  return {
    title: label ? pushTitle(label, action) : capAction(action),
    body: shortName(name || about, BODY_MAX),
    tag: `ask:${askId}`,
    url: `/chat#/asks/${askId}`,
  }
}

// the reminder of a todo (hub/meshd.js notifyDueTodos); the tap opens that todo's edit screen
export function todoPush({ id, title }) {
  return { title: 'Todo reminder', body: clipText(title, BODY_MAX), tag: `todo:${id}`, url: `/chat#/todo/${id}` }
}

// questions parked on a todo: one push when the todo is made (hub/meshd.js handleTodoAdd), none on an update
export function todoQuestionsPush({ id, title, origin, questions }) {
  const count = ` (${questions.length} question${questions.length === 1 ? '' : 's'})`
  return { title: `Questions from ${shortName(origin.name ?? 'cli', TITLE_MAX - 15)}`, body: clipText(title, BODY_MAX - count.length) + count,
    tag: `todo:${id}`, url: `/chat#/todo/${id}` }
}

export function orphanPush({ name, about = null, question, askId }) {
  const action = 'session ended: pick a session'
  const label = String(about ?? '').trim()
  return {
    title: label ? pushTitle(label, action) : capAction(action),
    body: shortName(name || about, BODY_MAX),
    tag: `ask:${askId}`,
    url: `/chat#/asks/${askId}`,
  }
}

// ---- per-phone preferences ---------------------------------------------------------------------

// push-prefs.json: { prefs: { "<phone session>": { scope, muted? } } }, same save pattern as push-subs.json
export const MAX_MUTED = 50                      // sessions a phone may mute
const MAX_MUTED_KEY = 200                        // peer strings are stored as the phone sends them

export function createPrefs({ dir, logger = () => {} }) {
  const file = `${dir}/push-prefs.json`
  const cleanMuted = v => Array.isArray(v)
    ? [...new Set(v.filter(k => typeof k === 'string' && k.length > 0 && k.length <= MAX_MUTED_KEY))].slice(0, MAX_MUTED)
    : []
  let prefs = {}
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')).prefs
    for (const [phone, v] of Object.entries(raw ?? {})) {
      if (!v || typeof v !== 'object') continue
      const scope = SCOPES.includes(v.scope) ? v.scope : DEFAULT_SCOPE
      const muted = cleanMuted(v.muted)
      if (!SCOPES.includes(v.scope) && !muted.length) continue      // nothing usable in this entry
      prefs[phone] = { scope, muted }
    }
  } catch { prefs = {} }
  const save = () => {
    try {
      fs.mkdirSync(dir, { recursive: true })
      const out = {}
      for (const [phone, v] of Object.entries(prefs)) out[phone] = { scope: v.scope, ...(v.muted.length ? { muted: v.muted } : {}) }
      const tmp = `${file}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify({ prefs: out }, null, 2), { mode: 0o600 })
      fs.renameSync(tmp, file)
    } catch (e) { logger('meshd', `push preferences not saved: ${e.message}`) }
  }
  return {
    scope: phone => prefs[phone]?.scope ?? DEFAULT_SCOPE,
    // -> true when stored; false for an unknown scope or too many phones
    set(phone, scope) {
      if (!SCOPES.includes(scope)) return false
      if (!prefs[phone] && Object.keys(prefs).length >= MAX_PHONES) return false
      if (prefs[phone]?.scope !== scope) { prefs[phone] = { scope, muted: prefs[phone]?.muted ?? [] }; save() }
      return true
    },
    muted: phone => [...(prefs[phone]?.muted ?? [])],
    isMuted: (phone, key) => !!prefs[phone]?.muted?.includes(key),
    // a renamed session stays muted under its new key
    rename(from, to) {
      let changed = false
      for (const p of Object.values(prefs)) if (p.muted.includes(from)) { p.muted = cleanMuted(p.muted.map(k => (k === from ? to : k))); changed = true }
      if (changed) save()
    },
    // -> false when adding would pass the per-phone cap (or the phone cap); removing always works
    setMuted(phone, key, on) {
      const p = prefs[phone] ?? null
      if (!on) {
        if (p?.muted?.includes(key)) { p.muted = p.muted.filter(k => k !== key); save() }
        return true
      }
      if (typeof key !== 'string' || key.length === 0 || key.length > MAX_MUTED_KEY) return false
      if (p?.muted?.includes(key)) return true
      if ((p?.muted?.length ?? 0) >= MAX_MUTED) return false
      if (!p) {
        if (Object.keys(prefs).length >= MAX_PHONES) return false
        prefs[phone] = { scope: DEFAULT_SCOPE, muted: [] }
      }
      prefs[phone].muted.push(key)
      save()
      return true
    },
  }
}

// ---- the policy and the coalescer --------------------------------------------------------------

// createNotifier({ now, send, scopeOf, getConfig, windowMs, setTimer, clearTimer, ownerActive, isMuted })
//   .status({ key, prev, status, label, busySince, mark, phones, lastText, hasWorked, housekeeping, endedAt }) -> number of events queued
//   .message({ phone, peer, text, files, notify }) -> true when queued
//   .report({ id, key, name, title, body, phones, explicit }) -> number of events queued
//   .auto({ id, key, name, body, phones }) -> number of events queued   (the hub used an ask's recommended option by itself)
//   .unread({ key, body, phones }) -> number of events queued   (a handed-over message nobody read; reason in body)
//   .background({ key, mark, phones }) -> number of events queued   (idle, but its background work has been running for long)
//   .drop(key) removes the queued events of an ask that was withdrawn; .flush() sends everything queued now; .pending(phone); .close() drops the timers
export function createNotifier({ now = Date.now, send, scopeOf = () => DEFAULT_SCOPE, getConfig = () => ({}), windowMs = DEFAULT_WINDOW_MS, setTimer = setTimeout, clearTimer = clearTimeout, ownerActive = () => false, isMuted = () => false }) {
  const finishedAt = new Map()       // session -> last queued "finished"
  const waitingAt = new Map()        // session -> last queued "needs you"
  const explicitAt = new Map()       // session -> last message with notify: true
  const queues = new Map()           // phone -> { events: Map("kind|session" -> event), timer, sentAt: [] }

  const cfgNum = (key, dflt) => { const v = getConfig()?.[key]; return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : dflt }

  function queueOf(phone) {
    let q = queues.get(phone)
    if (!q) { q = { events: new Map(), timer: null, sentAt: [] }; queues.set(phone, q) }
    return q
  }

  function enqueue(phone, ev) {
    const q = queueOf(phone)
    q.events.set(`${ev.kind}|${ev.key}`, ev)         // the same session + kind collapses to the latest
    if (!q.timer) schedule(phone, q, windowMs)
  }

  function schedule(phone, q, delay) {
    q.timer = setTimer(() => { q.timer = null; flushPhone(phone, q) }, delay)
    q.timer?.unref?.()
  }

  function compose(events) {
    if (events.length === 1) {
      const e = events[0]
      const body = shortName(e.name, BODY_MAX)
      if (e.kind === 'report') return { title: capAction(ACTIONS.report), body: pushBody(e.title ? `${body} - ${e.title}` : body), tag: `report:${e.key}`, url: `/chat#/reports/${encodeURIComponent(e.key)}` }
      if (e.kind === 'unread') {
        const reason = pushBody(String(e.body ?? '').replace(/^message \S+ /, ''))   // a message id means nothing on a lock screen; the session name goes first
        return { title: capAction(ACTIONS.unread), body: reason ? pushBody(`${body} - ${reason}`) : body, tag: e.key, url: peerUrl(e.key) }
      }
      if (e.kind === 'auto') return { title: capAction(ACTIONS.auto), body, tag: `ask:${e.key}`, url: `/chat#/asks/${e.key}` }
      return { title: capAction(ACTIONS[e.kind] ?? ACTIONS.message), body, tag: e.key, url: peerUrl(e.key) }
    }
    if (events.every(e => e.kind === 'report')) {       // a burst of reports is one digest: how many, not who
      return { title: `${events.length} new ${events.length === 1 ? 'report' : 'reports'}`, body: pushBody([...new Set(events.map(e => e.title))].join(', ')), tag: 'mesh-digest', url: '/chat#/reports' }
    }
    const sessions = new Set(events.map(e => e.sender ?? e.key)).size
    const count = kind => events.filter(e => e.kind === kind).length
    const parts = [['finished', 'finished'], ['needs', 'needs you'], ['unread', 'unread'], ['message', 'wrote'], ['report', 'reports'], ['auto', 'decided automatically'], ['background', 'in background']].map(([k, label]) => [count(k), label]).filter(([n]) => n > 0).map(([n, label]) => `${n} ${n === 1 && label === 'reports' ? 'report' : label}`)
    const names = [...new Set(events.map(e => e.name))].join(', ')
    return { title: clipText(`${sessions} ${sessions === 1 ? 'session' : 'sessions'}: ${parts.join(', ')}`, TITLE_MAX), body: pushBody(names), tag: 'mesh-digest', url: '/chat' }
  }

  function flushPhone(phone, q) {
    if (!q.events.size) return
    if (ownerActive()) { q.events.clear(); return }      // the owner is typing in a terminal: this window says nothing
    for (const [id, ev] of q.events) {
      if (isMuted(phone, ev.key) || (ev.sender !== undefined && isMuted(phone, ev.sender))) q.events.delete(id)
    }
    if (!q.events.size) return
    const t = now()
    q.sentAt = q.sentAt.filter(x => t - x < 60_000)
    if (q.sentAt.length >= MAX_PER_MIN) {      // over the per-minute budget: keep collecting, nothing is dropped
      if (!q.timer) schedule(phone, q, Math.max(1, q.sentAt[0] + 60_000 - t))
      return
    }
    const events = [...q.events.values()]
    q.events.clear()
    q.sentAt.push(t)
    try { send(phone, compose(events)) } catch { /* the sender never throws; a failure must not stop the hub */ }
  }

  return {
    status({ key, prev, status, label = '', busySince = null, mark = null, phones = [], lastText = () => '', hasWorked = true, housekeeping = false, endedAt = null }) {
      const t = now()
      const name = nameOf(key)
      const markPhone = mark && t - mark.at < MARK_MS ? mark.phone : null
      let queued = 0
      if (status === 'idle' && prev && prev !== 'idle' && prev !== 'limited') {
        if (housekeeping) return 0
        if (t - (explicitAt.get(key) ?? -Infinity) < EXPLICIT_QUIET_MS) return 0     // it just told the phone itself
        // the gap spares a flapping session; a phone that asked for this work is told every time
        const gapped = t - (finishedAt.get(key) ?? -Infinity) < cfgNum('push_finished_gap_s', DEFAULT_FINISHED_GAP_S) * 1000
        const long = !gapped && busySince != null && (endedAt ?? t) - busySince >= cfgNum('push_min_busy_s', DEFAULT_MIN_BUSY_S) * 1000
        const targets = new Set(long ? phones.filter(p => scopeOf(p) === 'all') : [])
        if (markPhone) targets.add(markPhone)
        if (!targets.size) return 0
        finishedAt.set(key, t); prune(finishedAt, t, 3600_000)
        const body = plainText(lastText()) || 'Task finished'
        for (const p of targets) { enqueue(p, { kind: 'finished', key, name, body }); queued++ }
      } else if (status === 'waiting' && prev !== 'waiting') {
        if (isDialogLabel(label)) return 0              // a local dialog the owner opened: never, whatever the scope, the mark or the work
        if (!hasWorked && !markPhone) return 0          // fresh session idling at its prompt: nothing to wait on (the legacy config does not change this)
        if (t - (waitingAt.get(key) ?? -Infinity) < WAITING_GAP_MS) return 0
        const legacy = getConfig()?.push_waiting_any_session === true
        const targets = new Set(phones.filter(p => legacy || scopeOf(p) === 'all'))
        if (markPhone) targets.add(markPhone)
        if (!targets.size) return 0
        waitingAt.set(key, t); prune(waitingAt, t, 3600_000)
        for (const p of targets) { enqueue(p, { kind: 'needs', key, name, body: label || 'Waiting for input' }); queued++ }
      }
      return queued
    },

    background({ key, mark = null, phones = [] }) {
      const targets = new Set(phones.filter(p => scopeOf(p) === 'all'))
      if (mark && now() - mark.at < MARK_MS) targets.add(mark.phone)
      for (const p of targets) enqueue(p, { kind: 'background', key, name: nameOf(key), body: '' })
      return targets.size
    },

    // A message handed to `key`'s inbox was not read for a while (the hub's unread timer decides when, once per message):
    // `body` says the likely reason. The same session collapses to one notice. Not gated by the all / mine scope: the
    // caller names the phones. -> number of events queued
    unread({ key, body = '', phones = [] }) {
      for (const p of phones) enqueue(p, { kind: 'unread', key, name: nameOf(key), body: String(body).slice(0, 200) })
      return phones.length
    },

    // a session's message to the phone: silent (chat and badge only) unless the sender set notify: true
    message({ phone, peer, text = '', files = 0, notify = false }) {
      if (notify !== true) return false
      const t = now()
      explicitAt.set(peer, t); prune(explicitAt, t, 3600_000)
      enqueue(phone, { kind: 'message', key: peer, name: nameOf(peer), body: text || (files ? '[file]' : '') })
      return true
    },

    // A report arrived for the owner (hub/reports.js): every phone in `phones` is told, whatever its all / mine scope (like a
    // blocking ask). Each report is its own event (key = the report id), so several in one window become one digest.
    // key: the sender (`node/session` or `node/name`); explicit: the sender is a running session, so its own "finished" right
    // after is not pushed (it just told the phone itself). -> number of events queued
    report({ id, key, name, title = '', body = '', phones = [], explicit = false }) {
      const t = now()
      if (explicit) { explicitAt.set(key, t); prune(explicitAt, t, 3600_000) }
      const text = plainText(String(body).slice(0, 4000)).slice(0, REPORT_BODY_CHARS)
      for (const p of phones) enqueue(p, { kind: 'report', key: id, sender: key, name, title, body: text })
      return phones.length
    },

    // The hub answered a low-risk ask with its recommended option (hub/meshd.js autoAnswerDueAsks): `body` is the info note's text. Each
    // note is its own event (key = the ask id, sender = the asking session), so several in one window become one digest. No quiet
    // hours here or in the hub: the phone's own Focus mode decides. -> number of events queued
    auto({ id, key, name, body = '', phones = [] }) {
      for (const p of phones) enqueue(p, { kind: 'auto', key: id, sender: key, name, body })
      return phones.length
    },

    // Remove every queued event for `key` (the ask id, e.g. a "used your default" note for an ask that was withdrawn):
    // the events Map is keyed "kind|key". -> how many events were removed.
    drop(key) {
      let n = 0
      for (const q of queues.values()) {
        for (const [id, ev] of q.events) if (ev.key === key) { q.events.delete(id); n++ }
        if (!q.events.size && q.timer) { clearTimer(q.timer); q.timer = null }
      }
      return n
    },

    flush() {
      for (const [phone, q] of queues) {
        if (q.timer) { clearTimer(q.timer); q.timer = null }
        flushPhone(phone, q)
      }
    },
    pending: phone => queues.get(phone)?.events.size ?? 0,
    close() { for (const q of queues.values()) { if (q.timer) clearTimer(q.timer); q.timer = null; q.events.clear() } },
  }
}
