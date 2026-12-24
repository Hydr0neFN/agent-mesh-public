// Notification-tap diagnostics: the phone page reports what happened between a tap on a push notification and the
// view that opened (its own steps plus the service worker's), and the hub keeps the last few so the owner can read
// them from the hub host without the phone. Nothing here is trusted: every field is whitelisted, control characters,
// URLs and long token-like runs are removed, strings are clipped.
//
//   createTapTraces({ file, max = 20, logger }) -> { add(who, trace, now?) -> entry, list() -> oldest first, size() }
//   sanitizeTrace(raw) -> the clean trace, or null when the shape is wrong (not an object, steps not an array, a step
//                         without a string k)
//   summarize(trace) -> one line (<= 180 chars): last step reached, first failing step, whether an SW trace is present
//   logLine(trace) -> one compact line (<= 1500 bytes) for the journal
import fs from 'node:fs'
import path from 'node:path'

export const MAX_TRACES = 20
export const MAX_STEPS = 100
export const LOG_MAX_BYTES = 1500
export const SUMMARY_MAX = 180

const CTRL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g
const SCHEME_RUN = /[A-Za-z][A-Za-z0-9+.-]*:\/\/\S*/g          // scheme://... (push endpoints, origins) up to the next space
const LONG_RUN = /[A-Za-z0-9_+/=-]{32,}/g                      // tokens, keys, base64; a 24-char ask id stays readable

// strip control chars, hide urls and secrets, clip
export function cleanText(v, max) {
  if (v === null || v === undefined) return ''
  let s = typeof v === 'string' ? v : (typeof v === 'number' || typeof v === 'boolean') ? String(v) : ''
  s = s.replace(CTRL, ' ').replace(SCHEME_RUN, '[url]').replace(LONG_RUN, '[redacted]')
  return s.length > max ? s.slice(0, max) : s
}

const num = v => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : 0)

function cleanSteps(steps, defaultW) {
  const out = []
  for (const s of steps.slice(0, MAX_STEPS)) {
    out.push({
      t: num(s.t),
      w: s.w === 'sw' ? 'sw' : s.w === 'page' ? 'page' : defaultW,
      k: cleanText(s.k, 40),
      ok: s.ok === true ? true : s.ok === false ? false : null,
      d: cleanText(s.d, 200),
    })
  }
  return out
}

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v)
const stepsOk = steps => Array.isArray(steps) && steps.every(s => isObj(s) && typeof s.k === 'string')

export function sanitizeTrace(raw) {
  if (!isObj(raw) || !stepsOk(raw.steps)) return null
  let sw = null
  // a malformed SW part is dropped, the page part is still worth keeping
  if (isObj(raw.sw) && stepsOk(raw.sw.steps)) {
    sw = {
      id: cleanText(raw.sw.id, 60), app: cleanText(raw.sw.app, 40), t0: num(raw.sw.t0),
      url: cleanText(raw.sw.url, 200), tag: cleanText(raw.sw.tag, 80),
      steps: cleanSteps(raw.sw.steps, 'sw'),
    }
  }
  return {
    app: cleanText(raw.app, 40), worker: cleanText(raw.worker, 40),
    standalone: raw.standalone === true ? true : raw.standalone === false ? false : null,
    vis: cleanText(raw.vis, 40), href: cleanText(raw.href, 200), url: cleanText(raw.url, 200),
    t0: num(raw.t0),
    steps: cleanSteps(raw.steps, 'page'),
    sw,
  }
}

const allSteps = trace => [...trace.steps, ...(trace.sw ? trace.sw.steps : [])]
const label = s => `${s.w}:${s.k}`

// "last=page:send first-fail=sw:focus sw=yes": step names only, never the free text
export function summarize(trace) {
  const page = trace.steps
  const last = page.length ? label(page[page.length - 1]) : 'none'
  const bad = allSteps(trace).find(s => s.ok === false)
  const out = `last=${last} first-fail=${bad ? label(bad) : 'none'} sw=${trace.sw ? 'yes' : 'no'}`
  return out.length > SUMMARY_MAX ? out.slice(0, SUMMARY_MAX) : out
}

const mark = ok => (ok === true ? '+' : ok === false ? '!' : '=')
// ms since the trace start; an epoch timestamp is made relative, a small one is taken as relative already
const rel = (t, t0) => (t0 > 0 && t >= t0 ? t - t0 : t)
function stepText(s, t0) { return `${s.w}:${s.k}${mark(s.ok)}${s.d.slice(0, 60)}@+${rel(s.t, t0)}` }
const bytes = s => Buffer.byteLength(s)

// header + steps as `w:k+|!|=d@+ms`; when over budget the middle steps are dropped (the start and the end tell most)
export function logLine(trace) {
  const sw = trace.sw ? ` sw=${trace.sw.tag || trace.sw.id || 'yes'}` : ''
  const head = `tap trace app=${trace.app} worker=${trace.worker} url=${trace.url} standalone=${trace.standalone} vis=${trace.vis} href=${trace.href}${sw} steps:`
  const parts = [
    ...trace.steps.map(s => stepText(s, trace.t0)),
    ...(trace.sw ? trace.sw.steps.map(s => stepText(s, trace.sw.t0)) : []),
  ]
  const fit = (n) => {
    const a = Math.ceil(n / 2)
    return n >= parts.length ? parts : [...parts.slice(0, a), `...(${parts.length - n} more)`, ...parts.slice(parts.length - (n - a))]
  }
  let n = parts.length
  let line = `${head} ${parts.join(' ')}`
  while (bytes(line) > LOG_MAX_BYTES && n > 0) {
    n--
    line = `${head} ${fit(n).join(' ')}`
  }
  while (bytes(line) > LOG_MAX_BYTES) line = line.slice(0, Math.floor(line.length * 0.9))   // a pathological header
  return line
}

export function createTapTraces({ file = null, max = MAX_TRACES, logger = () => {} } = {}) {
  let entries = []
  if (file) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
      for (const e of Array.isArray(raw?.traces) ? raw.traces : []) {
        const trace = isObj(e) ? sanitizeTrace(e.trace) : null
        if (trace) entries.push({ at: num(e.at), who: cleanText(e.who, 64), trace })
      }
      entries = entries.slice(-max)
    } catch { /* no file yet, or a torn one: start empty */ }
  }

  function persist() {
    if (!file) return
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const tmp = `${file}.tmp`
      fs.writeFileSync(tmp, JSON.stringify({ v: 1, traces: entries }), { mode: 0o600 })
      fs.renameSync(tmp, file)
    } catch (err) { logger('meshd', `tap trace not written: ${err.message}`) }
  }

  return {
    // trace must already be sanitized
    add(who, trace, at = Date.now()) {
      const e = { at, who: cleanText(who, 64), trace }
      entries.push(e)
      if (entries.length > max) entries = entries.slice(-max)
      persist()
      return e
    },
    // oldest first, newest last
    list: () => entries.slice(),
    size: () => entries.length,
  }
}
