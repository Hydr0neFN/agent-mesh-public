// Usage-limit detection: is this Claude Code session's account out of usage, and until when?
//
// Claude Code writes the limit into the session transcript as a synthetic assistant entry, e.g.
//   { type: 'assistant', isApiErrorMessage: true, apiError: 'usage_limit_reached', error: 'rate_limit',
//     message: { model: '<synthetic>', content: [{ type: 'text', text: "You've hit your session limit · resets 1pm (Europe/Berlin)" }] },
//     apiErrorParams: { rate_limit_info: { status: 'rejected', resetsAt: 1792336200 /* epoch SECONDS */, rateLimitType: 'five_hour' } },
//     timestamp: '2026-10-18T10:46:20.547Z' }
// Older versions: "Claude AI usage limit reached|<epoch seconds>". The structured `resetsAt` is used when
// it is there and plausible; otherwise the text is parsed:
//   "resets 1pm (Europe/Berlin)" / "resets 11:10am (Asia/Singapore)" / "resets 3pm" (the machine's zone) /
//   "resets Oct 24, 2pm (Europe/Berlin)" / "usage limit reached|1760000000".
// Anything that cannot be read becomes "now + 60 min, check again" (estimated: true). A reset further ahead
// than a weekly limit can be (7 days) is not believed; a session limit further ahead than 5 h (+ margin) is
// clamped to that.
//
// A session is "limited" when the latest limit entry comes after the latest successful assistant entry
// AND the reset time (+ LIMIT_GRACE_MS) has not passed yet. Pure functions plus a small tracker that is
// fed the transcript entries in file order (createTailer's onEntry).

export const LIMIT_GRACE_MS = 60_000            // wait this long after the reset before waking anything
export const UNKNOWN_RESET_MS = 60 * 60_000     // reset time unreadable: look again in an hour
const MAX_RESET_AHEAD_MS = 7 * 86_400_000       // a weekly limit is the longest there is
const MAX_SESSION_AHEAD_MS = 5 * 3_600_000 + 15 * 60_000     // a 5-hour session limit, plus a margin
const PAST_SLACK_MS = 5 * 60_000                // a clock time up to this far back is still "now", not tomorrow
const MAX_TEXT = 160

// "You've hit your session limit", "You've hit your limit", "You've hit your weekly limit", "Opus weekly limit"
const HIT_RE = /\byou(?:['’]ve| have)\s+hit\s+your\b[^.\n|]{0,40}?\blimit\b/i
const EPOCH_RE = /usage limit reached\s*\|\s*(\d{9,13})\b/i
const OLD_RE = /\busage limit reached\b/i
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 }

const dtfCache = new Map()
function formatter(tz) {
  let f = dtfCache.get(tz)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
    dtfCache.set(tz, f)
  }
  return f
}
export const systemTimeZone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' } catch { return 'UTC' } }
export const validTimeZone = tz => { try { formatter(tz); return true } catch { return false } }

// wall-clock fields of the instant `ms` in zone `tz`
function wallOf(ms, tz) {
  const o = {}
  for (const p of formatter(tz).formatToParts(new Date(ms))) if (p.type !== 'literal') o[p.type] = Number(p.value)
  return { y: o.year, m: o.month, d: o.day, h: o.hour % 24, mi: o.minute, s: o.second }
}
const offsetAt = (ms, tz) => {
  const w = wallOf(ms, tz)
  return Date.UTC(w.y, w.m - 1, w.d, w.h, w.mi, w.s) - Math.floor(ms / 1000) * 1000
}

// The instant at which the wall clock of `tz` reads y-m-d h:mi. DST-safe: the offset is taken at the
// result, not at the guess. In a repeated hour (clocks back) the first reading (the earlier instant) is
// used; inside a skipped hour (clocks forward) the later one.
export function wallToEpoch({ y, m, d, h, mi }, tz) {
  const naive = Date.UTC(y, m - 1, d, h, mi)
  const DAY = 86_400_000
  const reads = [...new Set([offsetAt(naive - DAY, tz), offsetAt(naive + DAY, tz)])].map(o => naive - o).filter(t => naive - offsetAt(t, tz) === t)
  if (reads.length) return Math.min(...reads)
  let t = naive - offsetAt(naive, tz)
  const o2 = offsetAt(t, tz)
  if (naive - o2 !== t) t = naive - o2
  return t
}

// "5am" / "4:10am" / "12:50pm" / "17:30" -> { h, mi } | null. A bare hour without am/pm is ambiguous: null.
function clock(hs, ms, ap) {
  let h = Number(hs)
  const mi = ms === undefined ? 0 : Number(ms)
  if (!Number.isInteger(h) || mi > 59) return null
  if (ap) {
    if (h < 1 || h > 12) return null
    h = h % 12 + (/^p/i.test(ap) ? 12 : 0)
  } else if (ms === undefined || h > 23) return null
  return { h, mi }
}

// The reset instant (epoch ms) named by a limit message, or null. A clock time is the next occurrence after
// refMs; one that passed up to PAST_SLACK_MS ago (the message is read just after the reset minute) stays
// that one instead of becoming tomorrow's, so the caller retries now. The exact refMs counts as passed.
export function parseResetTime(text, refMs, { defaultTz = systemTimeZone() } = {}) {
  const s = String(text ?? '')
  const ep = EPOCH_RE.exec(s)
  if (ep) {
    const n = Number(ep[1])
    const ms = n < 1e12 ? n * 1000 : n
    return ms > refMs - 60_000 && ms <= refMs + MAX_RESET_AHEAD_MS ? ms : null
  }
  const at = /\bresets?\b\s*(?:at\s+|on\s+)?(.*)$/is.exec(s)
  if (!at) return null
  let rest = at[1]
  let tz = defaultTz
  const z = /\(([A-Za-z][A-Za-z0-9_+\-/]{0,60})\)/.exec(rest)
  if (z && (z[1].includes('/') || /^(?:UTC|GMT)$/i.test(z[1]))) {
    // a zone name; some other parenthesis (a model name, an error note) is not one
    if (!validTimeZone(z[1])) return null
    tz = z[1]
    rest = rest.slice(0, z.index) + ' ' + rest.slice(z.index + z[0].length)
  }
  let date = null
  const dm = /^\s*(?:[A-Za-z]{3,9},?\s+)?([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b\s*(?:,|at|@|-|·)?\s*/.exec(rest)
  if (dm && MONTHS[dm[1].slice(0, 3).toLowerCase()] !== undefined) {
    date = { m: MONTHS[dm[1].slice(0, 3).toLowerCase()] + 1, d: Number(dm[2]) }
    rest = rest.slice(dm[0].length)
  }
  const tm = /(\d{1,2})(?::(\d{2}))?\s*([ap]\.?m\.?)?/i.exec(rest)
  if (!tm) return null
  const c = clock(tm[1], tm[2], tm[3] ? tm[3].replace(/\./g, '') : undefined)
  if (!c) return null
  const ref = wallOf(refMs, tz)
  const passed = x => x === refMs || x < refMs - PAST_SLACK_MS
  let at2
  if (date) {
    if (date.d < 1 || date.d > 31) return null
    at2 = wallToEpoch({ y: ref.y, m: date.m, d: date.d, ...c }, tz)
    if (passed(at2)) at2 = wallToEpoch({ y: ref.y + 1, m: date.m, d: date.d, ...c }, tz)
  } else {
    at2 = wallToEpoch({ y: ref.y, m: ref.m, d: ref.d, ...c }, tz)
    if (passed(at2)) {
      const next = new Date(Date.UTC(ref.y, ref.m - 1, ref.d + 1))
      at2 = wallToEpoch({ y: next.getUTCFullYear(), m: next.getUTCMonth() + 1, d: next.getUTCDate(), ...c }, tz)
    }
  }
  return at2 >= refMs - PAST_SLACK_MS && at2 <= refMs + MAX_RESET_AHEAD_MS ? at2 : null
}

export const isLimitText = text => HIT_RE.test(String(text ?? '')) || OLD_RE.test(String(text ?? ''))
const kindOf = text => (/weekly|7[- ]?day|seven/i.test(text) ? 'weekly' : /session|5[- ]?hour|five/i.test(text) ? 'session' : 'usage')

// A limit message seen at `refMs` -> { t, resets_at, kind, estimated, text } | null (not a limit message).
// `structured` is an epoch in SECONDS from the entry's own rate-limit info, if any.
export function limitFromText(text, refMs = Date.now(), { structured = null, defaultTz, force = false } = {}) {
  const raw = String(text ?? '')
  if (!force && !isLimitText(raw)) return null
  let resets = null
  if (Number.isFinite(structured) && structured > 0) {
    const ms = structured * 1000
    if (ms > refMs - 60_000 && ms <= refMs + MAX_RESET_AHEAD_MS) resets = ms
  }
  if (resets === null) resets = parseResetTime(raw, refMs, { defaultTz })
  const estimated = resets === null
  const kind = kindOf(raw)
  // a session (5 h) limit cannot reset days from now: whatever was read there is not trusted further than 5 h
  if (!estimated && kind === 'session' && resets > refMs + MAX_SESSION_AHEAD_MS) resets = refMs + MAX_SESSION_AHEAD_MS
  return { t: refMs, resets_at: estimated ? refMs + UNKNOWN_RESET_MS : resets, kind, estimated, text: raw.replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT) }
}

const textOf = entry => {
  const c = entry?.message?.content
  if (typeof c === 'string') return c
  return Array.isArray(c) ? c.map(b => (b && b.type === 'text' && typeof b.text === 'string' ? b.text : '')).join('\n') : ''
}
const synthetic = entry => entry.isApiErrorMessage === true || entry.message?.model === '<synthetic>'

// One transcript entry -> the limit it reports, or null. Only Claude Code's own error entries count
// (an assistant that merely QUOTES a limit message is a normal entry).
export function limitFromEntry(entry, opts = {}) {
  if (!entry || typeof entry !== 'object' || entry.type !== 'assistant' || entry.isSidechain) return null
  if (!synthetic(entry)) return null
  const text = textOf(entry)
  const flagged = entry.apiError === 'usage_limit_reached'
  if (!flagged && !isLimitText(text)) return null
  const parsed = Date.parse(entry.timestamp)
  const t = Number.isFinite(parsed) ? parsed : Date.now()
  const structured = Number(entry.apiErrorParams?.rate_limit_info?.resetsAt ?? entry.quotaLimits?.resetsAt)
  return limitFromText(text, t, { structured: Number.isFinite(structured) ? structured : null, defaultTz: opts.defaultTz, force: flagged })
}

// A normal answer: proof that the account can talk again.
export function isSuccessEntry(entry) {
  return !!entry && typeof entry === 'object' && entry.type === 'assistant' && !entry.isSidechain && !synthetic(entry) && !!entry.message
}

// observe() the entries in file order; state(now) says whether the session is limited right now.
export function createLimitTracker({ defaultTz, now = () => Date.now() } = {}) {
  let last = null
  return {
    observe(entry) {
      const l = limitFromEntry(entry, { defaultTz })
      if (l) { last = l; return true }
      if (isSuccessEntry(entry) && last) { last = null; return true }
      return false
    },
    reset() { last = null },
    state(t = now()) {
      if (!last || t >= last.resets_at + LIMIT_GRACE_MS) return { limited: false }
      return { limited: true, resets_at: last.resets_at, kind: last.kind, since: last.t, estimated: last.estimated, text: last.text }
    },
  }
}

// For humans (the sender's receipt): "13:00 (in 2 h 15 min)", the date added when it is not today.
export function describeResume(resetsAt, t = Date.now(), tz = systemTimeZone()) {
  if (!Number.isFinite(resetsAt)) return 'later'
  const when = new Date(resetsAt)
  const day = d => d.toLocaleDateString('en-CA', { timeZone: tz })
  const clockText = when.toLocaleTimeString('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit' })
  const date = day(when) === day(new Date(t)) ? '' : `${day(when)} `
  const mins = Math.max(0, Math.round((resetsAt - t) / 60_000))
  const left = mins >= 60 ? `${Math.floor(mins / 60)} h${mins % 60 ? ` ${mins % 60} min` : ''}` : `${mins} min`
  return `${date}${clockText} (in ${left})`
}
