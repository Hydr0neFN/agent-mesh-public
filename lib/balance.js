// Provider balance reporter (docs/MOBILE.md, "Balance line"). Runs inside mesh-agentd on a machine that holds a
// provider API key, asks the provider for the account balance and posts the NUMBERS to the hub for the phone.
//
// The key never leaves this machine: collectDeepseek reads it from a file, puts it only in the Authorization header
// of the request to the provider, and the report it returns holds numbers, a currency and a fixed error code, never
// any text from the provider, the network stack or the key. The reporter writes the last report to a cache file
// (no key) for `mesh balance`.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { oneLine } from './rotating-log.js'

export const DEEPSEEK_URL = 'https://api.deepseek.com/user/balance'
const CURRENCY_RE = /^[A-Z]{3}$/
const KEY_RE = /^[\x21-\x7e]+$/                 // printable ASCII without blanks: anything else cannot be a header value
const REPORT_KEYS = ['provider', 'ok', 'currency', 'total_balance', 'granted_balance', 'topped_up_balance', 'available', 'as_of', 'code']

export const deepseekKeyFile = (env = process.env, home) => {
  if (env.DEEPSEEK_KEY_FILE) return env.DEEPSEEK_KEY_FILE
  home ??= os.homedir()
  const keyFile = path.join(home, '.secrets', 'deepseek-api.txt')
  return fs.existsSync(keyFile) ? keyFile : path.join(home, '.deepseek-api-key')
}

function readKey(file) {
  try {
    const key = fs.readFileSync(file, 'utf8').trim()
    return KEY_RE.test(key) ? key : null
  } catch { return null }
}

// "12.3400" -> 12.34; anything that is not a finite non-negative decimal string -> null
function amount(v) {
  if (typeof v !== 'string' && typeof v !== 'number') return null
  if (typeof v === 'string' && !/^\d{1,12}(\.\d{1,12})?$/.test(v.trim())) return null
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 1e4) / 1e4 : null
}

// -> { provider:'deepseek', ok, currency?, total_balance?, granted_balance?, topped_up_balance?, available?, as_of, code? }
export async function collectDeepseek({ fetchImpl = fetch, env = process.env, now = Date.now, keyFile, timeoutMs = 15_000 } = {}) {
  const fail = code => ({ provider: 'deepseek', ok: false, code, as_of: now() })
  const key = readKey(keyFile || deepseekKeyFile(env))
  if (!key) return fail('no_key')
  let res
  try {
    res = await fetchImpl(DEEPSEEK_URL, {
      method: 'GET',
      headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
      redirect: 'error',                        // never forward the Authorization header elsewhere
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (e) {
    return fail(e?.name === 'TimeoutError' || e?.name === 'AbortError' ? 'timeout' : 'network')
  }
  const status = Number(res?.status)
  if (!res?.ok) return fail(/^\d{3}$/.test(String(status)) ? `http_${status}` : 'bad_response')
  let body
  try {
    body = JSON.parse(await res.text())
  } catch (e) {
    return fail(e?.name === 'TimeoutError' || e?.name === 'AbortError' ? 'timeout' : 'bad_response')
  }
  if (!body || typeof body !== 'object' || typeof body.is_available !== 'boolean' || !Array.isArray(body.balance_infos)) return fail('bad_response')
  const infos = body.balance_infos.filter(i => i && typeof i === 'object')
  const info = infos.find(i => i.currency === 'CNY') ?? infos.find(i => typeof i.currency === 'string' && CURRENCY_RE.test(i.currency))
  if (!info) return fail('no_balance_info')
  const total = amount(info.total_balance)
  if (total === null) return fail('bad_response')
  const out = { provider: 'deepseek', ok: true, currency: info.currency, total_balance: total }
  const granted = amount(info.granted_balance)
  const topped = amount(info.topped_up_balance)
  if (granted !== null) out.granted_balance = granted
  if (topped !== null) out.topped_up_balance = topped
  out.available = body.is_available
  out.as_of = now()
  return out
}

// A provider: { id, collect({ fetchImpl, env, now, keyFile }) -> report, keyFile(env) -> path }. The Mac runs the same mesh-agentd.
export const PROVIDERS = {
  deepseek: { id: 'deepseek', collect: collectDeepseek, keyFile: deepseekKeyFile },
}

// Report only on a machine that has a key (so the Pis never do), or when MESH_BALANCE=1.
export function balanceEnabled({ providers = Object.values(PROVIDERS), env = process.env } = {}) {
  if (env.MESH_BALANCE === '1') return true
  return providers.some(p => { try { return fs.existsSync(p.keyFile(env)) } catch { return false } })
}

// Only the documented keys, so a provider cannot smuggle anything else to the hub or the cache.
export function cleanReport(r) {
  const out = {}
  for (const k of REPORT_KEYS) if (r && r[k] !== undefined) out[k] = r[k]
  return out
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 })
  fs.renameSync(tmp, file)
}

const defaultTimer = (fn, ms) => { const h = setTimeout(fn, ms); h.unref?.(); return h }

export function createBalanceReporter({
  providers = [PROVIDERS.deepseek], post, now = Date.now, logger = () => {}, env = process.env,
  intervalMs = 30 * 60e3, startDelayMs = 3000, retryMs = 60e3,
  watchFile = path.join(os.homedir(), '.claude', 'logs', 'ds-runs.log'), pollMs = 5000, debounceMs = 20_000,
  triggerFile, triggerDebounceMs = 2000, minGapMs = 10_000, cacheFile,
  setTimer = defaultTimer, clearTimer = clearTimeout, collectOptions = {},
} = {}) {
  let running = false
  let inFlight = false
  let pending = false
  let lastStartAt = null
  let collections = 0
  let last = null                       // { report, posted, at }
  let waiters = []
  let watchSig, watchSeen = false
  const timers = { start: null, interval: null, poll: null, watch: null, trigger: null, gap: null, retry: null }

  const setT = (name, fn, ms) => { if (timers[name]) clearTimer(timers[name]); timers[name] = setTimer(() => { timers[name] = null; fn() }, ms) }
  const clearT = name => { if (timers[name]) clearTimer(timers[name]); timers[name] = null }
  const say = m => { try { logger(m) } catch { /* diagnostics only */ } }
  const reason = e => oneLine(e?.message ?? e).slice(0, 200)

  function writeCache(report, posted) {
    last = { report, posted, at: now() }
    if (!cacheFile) return
    try { writeJsonAtomic(cacheFile, last) } catch (e) { say(`balance: cannot write ${cacheFile}: ${e?.code ?? reason(e)}`) }
  }

  async function postOne(report) {
    try {
      const r = await post(report)
      return r !== false                // false = skipped (no hub token yet)
    } catch (e) {
      say(`balance: ${report.provider} post failed: ${reason(e)}`)
      return false
    }
  }

  async function cycle() {
    inFlight = true
    lastStartAt = now()
    clearT('retry')                     // a fresh collection supersedes a pending retry of an older report
    const mine = waiters
    waiters = []
    const failed = []
    try {
      for (const p of providers) {
        let report
        try {
          report = cleanReport(await p.collect({ env, now, ...collectOptions }))
        } catch (e) {
          say(`balance: ${p.id} collect failed`)       // no exception text: a provider's message could carry its key
          report = { provider: p.id, ok: false, code: 'collect_failed', as_of: now() }
        }
        const posted = await postOne(report)
        writeCache(report, posted)
        say(report.ok ? `balance: ${report.provider} ${report.currency} ${report.total_balance}${posted ? '' : ' (not posted)'}` : `balance: ${report.provider} ${report.code}${posted ? '' : ' (not posted)'}`)
        if (!posted) failed.push(report)
      }
    } finally {
      inFlight = false
      collections++
    }
    if (failed.length && running) setT('retry', () => retryPost(failed), retryMs)
    for (const w of mine) w()
    if (pending && running) { pending = false; request() }
  }

  // one retry of a failed post, with the report already collected
  async function retryPost(reports) {
    if (!running) return
    if (inFlight) { setT('retry', () => retryPost(reports), 1000); return }
    inFlight = true
    try {
      for (const report of reports) {
        const posted = await postOne(report)
        writeCache(report, posted)
        say(`balance: ${report.provider} retry ${posted ? 'posted' : 'failed, giving up until the next collection'}`)
      }
    } finally { inFlight = false }
    if (pending && running) { pending = false; request() }
  }

  // Collect now unless one is running (then once more after it) or one started less than minGapMs ago (then when the gap is over).
  function request(waiter) {
    if (!running) { waiter?.(); return }
    if (waiter) waiters.push(waiter)
    if (inFlight) { pending = true; return }
    const wait = lastStartAt === null ? 0 : lastStartAt + minGapMs - now()
    if (wait > 0) { if (!timers.gap) setT('gap', request, wait); return }
    clearT('gap')
    cycle().catch(e => { say(`balance: ${reason(e)}`) })
  }

  function sig(file) {
    try { const st = fs.statSync(file); return `${st.mtimeMs}:${st.size}` } catch { return null }
  }

  function poll() {
    if (!running) return
    try {
      if (watchFile) {
        const s = sig(watchFile)
        if (!watchSeen) { watchSeen = true; watchSig = s }                    // first sight: baseline only
        else if (s !== watchSig) { watchSig = s; setT('watch', () => request(), debounceMs) }
      }
      if (triggerFile && fs.existsSync(triggerFile)) {
        try { fs.unlinkSync(triggerFile) } catch { /* another process removed it */ }
        setT('trigger', () => request(), triggerDebounceMs)
      }
    } catch (e) { say(`balance: poll: ${reason(e)}`) }
    setT('poll', poll, pollMs)
  }

  function tick() {
    if (!running) return
    request()
    setT('interval', tick, intervalMs)
  }

  return {
    start() {
      if (running) return
      running = true
      if (watchFile) { watchSig = sig(watchFile); watchSeen = true }
      setT('start', () => request(), startDelayMs)
      setT('interval', tick, intervalMs)
      setT('poll', poll, pollMs)
    },
    stop() {
      running = false
      for (const n of Object.keys(timers)) clearT(n)
      const w = waiters
      waiters = []
      for (const f of w) f()
    },
    // collect and post now (coalesced with a running collection, spaced by minGapMs); resolves when that collection is done
    refresh() { return new Promise(resolve => request(resolve)) },
    status() { return { running, inFlight, pending, collections, last } },
  }
}

// ---- `mesh balance` -------------------------------------------------------------------------------------------

export function readBalanceCache(file) {
  try {
    const c = JSON.parse(fs.readFileSync(file, 'utf8'))
    return c && typeof c === 'object' && c.report && typeof c.report === 'object' ? c : null
  } catch { return null }
}

const pad = n => String(n).padStart(2, '0')
const hhmm = ms => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}` }
const SYMBOLS = { CNY: '¥', USD: '$' }
const NAMES = { deepseek: 'DeepSeek' }

// "DeepSeek ¥12.34 as of 14:05", or the error code
export function formatBalance(cache) {
  const r = cache?.report
  if (!r) return 'no reporter on this machine'
  const name = NAMES[r.provider] ?? String(r.provider)
  const note = cache.posted === false ? ' (not delivered to the hub)' : ''
  if (!r.ok) return `${name}: ${r.code ?? 'error'} at ${hhmm(cache.at ?? r.as_of)}${note}`
  const money = `${SYMBOLS[r.currency] ?? `${r.currency} `}${Number(r.total_balance).toFixed(2)}`
  return `${name} ${money} as of ${hhmm(r.as_of)}${r.available === false ? ' (not available)' : ''}${note}`
}
