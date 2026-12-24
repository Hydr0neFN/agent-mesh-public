// Provider balances (today: the DeepSeek credit shown on the phone). A reporter on a machine that holds the provider key
// (lib/balance.js, run by that machine's agentd) POSTs the result here; the phone reads the list. The hub only stores
// numbers: the key never reaches it, and error text from the provider is never accepted, only a fixed code.
//
// One entry per `provider|node` (node = the tailnet identity of the reporter, never from the body), at most MAX_ENTRIES.
// A failed report (ok:false) keeps the last good numbers and as_of and adds ok:false + code + error_at.
// At most one accepted report per entry key per MIN_GAP_MS. Persisted atomically to `file` (no secret in it).
import fs from 'node:fs'

export const MAX_ENTRIES = 8
export const MIN_GAP_MS = 5000
export const MAX_AMOUNT = 1e9
const PAST_MS = 10 * 60_000       // a reporter's as_of further off than this from the hub's clock (skew, a stale retry) is replaced by the hub's own time
const FUTURE_MS = 5 * 60_000
export const KNOWN_PROVIDERS = ['deepseek']     // lib/balance.js PROVIDERS; a node cannot take up slots with invented providers
const PROVIDER_RE = /^[a-z][a-z0-9_-]{0,19}$/
const CURRENCY_RE = /^[A-Z]{3}$/
const CODE_RE = /^[a-z][a-z0-9_]{0,23}$/
const NODE_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/

class Bad extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code }
}

const amount = (v, name) => {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > MAX_AMOUNT) throw new Bad(400, 'bad_amount', `${name} must be a number from 0 to ${MAX_AMOUNT}`)
  return Math.round(v * 1e4) / 1e4
}
const time = v => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v < 1e14 ? Math.round(v) : null

// A stored entry (from disk) re-checked field by field; null when it is not usable. Only known keys survive.
function cleanEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  try {
    if (typeof raw.provider !== 'string' || !PROVIDER_RE.test(raw.provider)) return null
    if (typeof raw.node !== 'string' || !NODE_RE.test(raw.node)) return null
    if (typeof raw.ok !== 'boolean') return null
    const received_at = time(raw.received_at)
    if (received_at === null) return null
    const e = { provider: raw.provider, node: raw.node, ok: raw.ok }
    if (raw.currency !== undefined) {
      if (typeof raw.currency !== 'string' || !CURRENCY_RE.test(raw.currency)) return null
      e.currency = raw.currency
      e.total_balance = amount(raw.total_balance, 'total_balance')
      if (raw.granted_balance !== undefined) e.granted_balance = amount(raw.granted_balance, 'granted_balance')
      if (raw.topped_up_balance !== undefined) e.topped_up_balance = amount(raw.topped_up_balance, 'topped_up_balance')
      e.available = raw.available === false ? false : true
      const as_of = time(raw.as_of)
      if (as_of === null) return null
      e.as_of = as_of
    } else if (raw.ok) return null
    e.received_at = received_at
    if (!raw.ok) {
      if (typeof raw.code !== 'string' || !CODE_RE.test(raw.code)) return null
      const error_at = time(raw.error_at)
      if (error_at === null) return null
      e.code = raw.code
      e.error_at = error_at
    }
    return e
  } catch { return null }
}

export function createBalanceStore({ file, now = Date.now, logger = () => {} } = {}) {
  const entries = new Map()      // 'provider|node' -> entry
  const lastAccepted = new Map() // key -> time of the last accepted report
  const keyOf = (provider, node) => `${provider}|${node}`

  if (file) {
    try {
      if (fs.existsSync(file)) {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
        const list = Array.isArray(parsed?.balances) ? parsed.balances : []
        let dropped = 0
        for (const raw of list) {
          const e = cleanEntry(raw)
          if (e && entries.size < MAX_ENTRIES) entries.set(keyOf(e.provider, e.node), e)
          else dropped++
        }
        if (dropped) logger('balance', `${dropped} unusable entr${dropped === 1 ? 'y' : 'ies'} dropped from ${file}`)
      }
    } catch (e) {
      entries.clear()
      logger('balance', `could not read ${file} (${e.message}); starting empty`)
    }
  }

  function persist() {
    if (!file) return
    const tmp = `${file}.${process.pid}.tmp`
    try {
      fs.writeFileSync(tmp, JSON.stringify({ balances: list() }, null, 2))
      fs.renameSync(tmp, file)
    } catch (e) { logger('balance', `could not write ${file}: ${e.message}`) }
  }

  function list() {
    return [...entries.values()]
      .sort((a, b) => a.provider.localeCompare(b.provider) || a.node.localeCompare(b.node))
      .map(e => ({ ...e }))
  }

  // Never throws; never logs the body.
  function report(node, body) {
    try {
      if (typeof node !== 'string' || !NODE_RE.test(node)) throw new Bad(400, 'bad_node', 'node is invalid')
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Bad(400, 'bad_report', 'body must be an object')
      const { provider, ok, currency, total_balance, granted_balance, topped_up_balance, available, as_of, code } = body
      if (typeof provider !== 'string' || !PROVIDER_RE.test(provider)) throw new Bad(400, 'bad_provider', 'provider is missing or invalid')
      if (!KNOWN_PROVIDERS.includes(provider)) throw new Bad(400, 'unknown_provider', 'provider is not one the hub keeps')
      if (typeof ok !== 'boolean') throw new Bad(400, 'bad_ok', 'ok must be true or false')
      if (available !== undefined && typeof available !== 'boolean') throw new Bad(400, 'bad_available', 'available must be true or false')
      const t = now()
      let next
      if (ok) {
        if (typeof currency !== 'string' || !CURRENCY_RE.test(currency)) throw new Bad(400, 'bad_currency', 'currency must be three capital letters')
        next = { provider, node, ok: true, currency, total_balance: amount(total_balance, 'total_balance') }
        if (granted_balance !== undefined) next.granted_balance = amount(granted_balance, 'granted_balance')
        if (topped_up_balance !== undefined) next.topped_up_balance = amount(topped_up_balance, 'topped_up_balance')
        next.available = available !== false
        const a = time(as_of)
        next.as_of = a !== null && a >= t - PAST_MS && a <= t + FUTURE_MS ? a : t
        next.received_at = t
      } else {
        if (typeof code !== 'string' || !CODE_RE.test(code)) throw new Bad(400, 'bad_code', 'code is missing or invalid')
      }
      const key = keyOf(provider, node)
      const prev = entries.get(key)
      if (!prev && entries.size >= MAX_ENTRIES) throw new Bad(409, 'too_many_entries', `at most ${MAX_ENTRIES} balances are kept`)
      const last = lastAccepted.get(key)
      if (last !== undefined && t - last >= 0 && t - last < MIN_GAP_MS) {
        const e = new Bad(429, 'rate_limited', 'one balance report per 5 seconds')
        e.retryAfter = Math.max(1, Math.ceil((MIN_GAP_MS - (t - last)) / 1000))
        throw e
      }
      if (!ok) {
        // keep the last good numbers (and their as_of), say that refreshing fails
        next = { ...(prev ?? { provider, node }), provider, node, ok: false, received_at: t, code, error_at: t }
      }
      entries.set(key, next)
      lastAccepted.set(key, t)
      persist()
      return { ok: true, entry: { ...next } }
    } catch (e) {
      if (!(e instanceof Bad)) { logger('balance', `report failed: ${e.message}`); return { ok: false, status: 500, code: 'internal', message: 'internal error' } }
      return { ok: false, status: e.status, code: e.code, message: e.message, ...(e.retryAfter ? { retryAfter: e.retryAfter } : {}) }
    }
  }

  return { report, list, nowMs: () => now() }
}
