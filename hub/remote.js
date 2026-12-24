// Remote ingress state (docs/MOBILE.md, "Phone over Cloudflare"): passkey credentials, login sessions
// (cookie), one-time enrollment codes, WebAuthn challenges and the login rate limiter.
//
// Trust model: the public listener has no tailnet identity. A request is the phone only if it carries a
// session cookie created by a successful passkey assertion. A passkey can only be added with a one-time
// code that was minted on the tailnet listener (whois = the phone or an owner node): WebAuthn binds a
// credential to the page's origin, so the ceremony itself has to run on the public hostname, but nobody
// can start it without a code from the tailnet.
//
// remote.json in the data dir (0600): credentials (public keys, counters) and sessions (SHA-256 of the
// cookie value only, never the cookie). Memory only: challenges, enrollment codes, rate limiter.
import fs from 'node:fs'
import crypto from 'node:crypto'
import { FRESH_MS } from './auth.js'
import { b64u, creationOptions, requestOptions, verifyRegistration, verifyAssertion, WebAuthnError } from './webauthn.js'

export const COOKIE_NAME = '__Host-mesh_remote'
// A passkey never expires and a login session has no absolute cap: it lives until logout / revoke / passkey
// removal. The cookie is the browser maximum (400 days) and is re-issued while it is in use; the server side
// only drops a session that was not used for as long as the cookie could have lived.
export const SESSION_IDLE_MS = 400 * 86_400_000
const REISSUE_MS = 86_400_000                           // re-send the cookie at most once a day
const CHALLENGE_TTL_MS = 5 * 60_000
const ENROLL_CODE_TTL_MS = 10 * 60_000
const MAX_CREDENTIALS = 5
const MAX_SESSIONS = 20
const MAX_CHALLENGES = 200
const MAX_IPS = 5000
const sha256hex = s => crypto.createHash('sha256').update(String(s)).digest('hex')
const token = () => crypto.randomBytes(32).toString('base64url')

// lowercase hex of the first 16 bytes of sha256(canonical JWK JSON), 8 groups of 4 joined by ":" (same as hub/configapproval.js
// jwkFingerprint; duplicated so this module does not import the page code)
const jwkFingerprint = jwk => {
  const o = jwk?.kty === 'RSA' ? { e: jwk.e, kty: jwk.kty, n: jwk.n } : { crv: jwk?.crv, kty: jwk?.kty, x: jwk?.x, y: jwk?.y }
  return crypto.createHash('sha256').update(JSON.stringify(o)).digest('hex').slice(0, 32).match(/.{4}/g).join(':')
}

export class RemoteError extends Error {
  constructor(status, code, message, extra = {}) { super(message ?? code); this.status = status; this.code = code; this.extra = extra }
}

// remote host from config: a bare DNS name (no scheme, port or path)
export function normalizeRemoteHost(v) {
  if (typeof v !== 'string') return ''
  const h = v.trim().toLowerCase()
  return /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(h) ? h : ''
}

export function createRemote({ dir, now = Date.now, getConfig, logger = () => {}, limits = {} }) {
  const file = `${dir}/remote.json`
  const lim = { failsBeforeLock: 5, lockBaseMs: 60_000, lockMaxMs: 3600_000, perIpPerMin: 30, globalPerMin: 120, ...limits }
  let creds = [], sessions = []
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'))
    creds = Array.isArray(j.credentials) ? j.credentials.filter(c => c && c.id && c.jwk && c.node) : []
    sessions = Array.isArray(j.sessions) ? j.sessions.filter(s => s && s.h && s.node) : []
  } catch { /* first start */ }
  const challenges = new Map()      // id -> { challenge, kind, codeHash?, exp }
  const codes = new Map()           // sha256(code) -> { exp, by, fails }
  const ips = new Map()             // ip -> { fails, lockedUntil, hits: [ts] }
  let globalHits = []
  let dirty = false

  function save() {
    dirty = false
    try {
      const tmp = `${file}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify({ credentials: creds, sessions }, null, 2), { mode: 0o600 })
      fs.renameSync(tmp, file)
      try { fs.chmodSync(file, 0o600) } catch { /* not supported */ }
    } catch (e) { logger('meshd', `remote state not saved: ${e.message}`) }
  }

  const cfg = () => {
    const c = getConfig()
    const host = normalizeRemoteHost(c.remote_host)
    return { host, rpId: host, origin: host ? `https://${host}` : '', node: c.remote_phone_node, enrollNodes: c.remote_enroll_nodes }
  }

  function cleanChallenges() {
    const t = now()
    for (const [k, v] of challenges) if (v.exp <= t) challenges.delete(k)
    for (const [k, v] of codes) if (v.exp <= t) codes.delete(k)
    while (challenges.size > MAX_CHALLENGES) challenges.delete(challenges.keys().next().value)
  }
  function newChallenge(kind, extra = {}) {
    cleanChallenges()
    const id = token(), challenge = b64u(crypto.randomBytes(32))
    challenges.set(id, { challenge, kind, exp: now() + CHALLENGE_TTL_MS, ...extra })
    return { id, challenge }
  }
  function takeChallenge(id, kind) {
    const c = typeof id === 'string' ? challenges.get(id) : null
    if (c) challenges.delete(id)                      // single use, whatever happens next
    if (!c || c.kind !== kind || c.exp <= now()) throw new RemoteError(400, 'bad_challenge', 'the request expired; start again')
    return c
  }

  // ---- rate limiting (login + enrollment ceremonies; everything unauthenticated) ----
  // The address is checked first (lockout, per-address budget); only a request that passes it counts against the
  // global ceiling, so one address cannot use up everybody's budget and lock the owner out. A request that already
  // carries a valid session cookie (re-authentication) passes `global: false`: it is the owner, and the per-address
  // rules still apply to it.
  function gate(ip, { global = true } = {}) {
    const t = now()
    let r = ips.get(ip)
    if (!r) {
      if (ips.size >= MAX_IPS) ips.delete(ips.keys().next().value)
      r = { fails: 0, lockedUntil: 0, hits: [] }
      ips.set(ip, r)
    }
    if (r.lockedUntil > t) throw new RemoteError(429, 'locked', 'too many failed attempts', { retryAfter: Math.ceil((r.lockedUntil - t) / 1000) })
    r.hits = r.hits.filter(x => t - x < 60_000)
    if (r.hits.length >= lim.perIpPerMin) throw new RemoteError(429, 'rate_limited', 'too many requests', { retryAfter: 30 })
    if (global) {
      globalHits = globalHits.filter(x => t - x < 60_000)
      if (globalHits.length >= lim.globalPerMin) throw new RemoteError(429, 'rate_limited', 'too many requests', { retryAfter: 30 })
      globalHits.push(t)
    }
    r.hits.push(t)
  }
  function failed(ip) {
    const r = ips.get(ip)
    if (!r) return
    r.fails++
    if (r.fails >= lim.failsBeforeLock) r.lockedUntil = now() + Math.min(lim.lockMaxMs, lim.lockBaseMs * 2 ** (r.fails - lim.failsBeforeLock))
  }
  const succeeded = ip => { const r = ips.get(ip); if (r) { r.fails = 0; r.lockedUntil = 0 } }

  // ---- sessions ----
  function createSession(cred, ua = '') {
    const value = token(), t = now()
    sessions.push({ h: sha256hex(value), node: cred.node, cred: cred.id, created: t, last: t, issued: t, asserted: t, ua: String(ua).slice(0, 120) })
    sessions.sort((a, b) => a.created - b.created)
    while (sessions.length > MAX_SESSIONS) sessions.shift()
    save()
    return value
  }
  // cookie value -> { node, cred, id } | null. Slides the idle timeout (persisted at most once a minute).
  function session(value) {
    if (typeof value !== 'string' || value.length < 20 || value.length > 100) return null
    const h = sha256hex(value), t = now()
    const s = sessions.find(x => x.h === h)
    if (!s) return null
    if (t - s.last > SESSION_IDLE_MS || !creds.some(c => c.id === s.cred)) {
      sessions = sessions.filter(x => x !== s); save(); return null
    }
    if (t - s.last > 60_000) { s.last = t; dirty = true; save() }
    // renew: the caller sends the cookie again so its Max-Age counts from now
    const renew = t - (s.issued ?? s.created) > REISSUE_MS
    if (renew) { s.issued = t; dirty = true; save() }
    return { node: s.node, cred: s.cred, id: s.h.slice(0, 12), fresh: t - (s.asserted ?? s.created) <= FRESH_MS, renew }
  }

  return {
    config: cfg,
    enabled: () => !!cfg().host,
    gate, failed, succeeded,
    session,
    credentials: () => creds.map(c => ({ id: c.id, node: c.node, name: c.name, created: c.created, last_used: c.last_used ?? 0 })),
    hasSession: id => sessions.some(s => s.h.slice(0, 12) === id),
    sessionList: () => sessions.map(s => ({ id: s.h.slice(0, 12), node: s.node, created: s.created, last: s.last, ua: s.ua })),

    // ---- enrollment ----
    // Called from the tailnet listener after the caller's node was checked. -> one-time code
    mintEnrollCode(by) {
      cleanChallenges()
      if (codes.size >= 3) codes.delete(codes.keys().next().value)
      const code = token()
      codes.set(sha256hex(code), { exp: now() + ENROLL_CODE_TTL_MS, by, fails: 0 })
      return { code, expires_at: now() + ENROLL_CODE_TTL_MS }
    },
    enrollOptions(code) {
      const c = cfg()
      if (!c.host) throw new RemoteError(404, 'remote_disabled', 'remote access is not configured')
      cleanChallenges()
      const ch = typeof code === 'string' ? codes.get(sha256hex(code)) : null
      if (!ch) throw new RemoteError(403, 'bad_code', 'enrollment code is invalid or expired')
      if (creds.length >= MAX_CREDENTIALS) throw new RemoteError(409, 'too_many', `at most ${MAX_CREDENTIALS} passkeys`)
      const { id, challenge } = newChallenge('create', { codeHash: sha256hex(code) })
      return { challenge_id: id, options: creationOptions({ rpId: c.rpId, rpName: 'Mesh chat', userId: Buffer.from(c.node), userName: c.node, challenge, exclude: creds.map(x => x.id) }) }
    },
    enrollVerify({ code, challenge_id, response, name }) {
      const c = cfg()
      if (!c.host) throw new RemoteError(404, 'remote_disabled', 'remote access is not configured')
      const ch = takeChallenge(challenge_id, 'create')
      const cd = codes.get(ch.codeHash)
      if (!cd || ch.codeHash !== sha256hex(code)) throw new RemoteError(403, 'bad_code', 'enrollment code is invalid or expired')
      let reg
      try { reg = verifyRegistration(response, { challenge: ch.challenge, origin: c.origin, rpId: c.rpId }) } catch (e) {
        if (!(e instanceof WebAuthnError)) logger('meshd', `remote: registration check failed unexpectedly: ${e.message}`)
        if (++cd.fails >= 5) codes.delete(ch.codeHash)
        throw new RemoteError(400, 'bad_registration', 'registration was refused')
      }
      if (creds.some(x => x.id === reg.id)) throw new RemoteError(409, 'duplicate', 'this passkey is already registered')
      codes.delete(ch.codeHash)                      // the code is single use
      const cred = { id: reg.id, alg: reg.alg, jwk: reg.jwk, signCount: reg.signCount, node: c.node, name: String(name ?? '').replace(/[^\w .-]/g, '').slice(0, 40) || 'passkey', created: now(), last_used: 0 }
      creds.push(cred)
      save()
      logger('meshd', `remote: passkey "${cred.name}" enrolled for ${cred.node}`)
      return { id: cred.id, name: cred.name }
    },

    // ---- login ----
    loginOptions() {
      const c = cfg()
      if (!c.host) throw new RemoteError(404, 'remote_disabled', 'remote access is not configured')
      const { id, challenge } = newChallenge('get')
      return { challenge_id: id, options: requestOptions({ rpId: c.rpId, challenge }) }
    },
    // -> session cookie value. Every refusal looks the same to the caller.
    loginVerify({ challenge_id, response, ua }) {
      const c = cfg()
      if (!c.host) throw new RemoteError(404, 'remote_disabled', 'remote access is not configured')
      const ch = takeChallenge(challenge_id, 'get')
      const refuse = () => new RemoteError(401, 'login_failed', 'sign-in failed')
      const cred = typeof response?.id === 'string' ? creds.find(x => x.id === response.id) : null
      if (!cred) throw refuse()
      let r
      try { r = verifyAssertion(response, { challenge: ch.challenge, origin: c.origin, rpId: c.rpId }, cred) } catch (e) {
        logger('meshd', `remote: sign-in refused (${e.message})`)
        throw refuse()
      }
      cred.signCount = r.signCount
      cred.last_used = now()
      return createSession(cred, ua)
    },

    // ---- config approval: an assertion over a caller-given challenge (the config digest, base64url), not a hub-random one ----
    // -> { credential_id }; every refusal is RemoteError(401, 'login_failed'). Uses verifyAssertion unchanged (counter rule included).
    verifyChallenge({ response, challenge }) {
      const c = cfg()
      const refuse = () => new RemoteError(401, 'login_failed', 'confirmation failed')
      if (!c.host || typeof challenge !== 'string' || !challenge) throw refuse()
      const cred = typeof response?.id === 'string' ? creds.find(x => x.id === response.id) : null
      if (!cred) throw refuse()
      let r
      try { r = verifyAssertion(response, { challenge, origin: c.origin, rpId: c.rpId }, cred) } catch (e) {
        logger('meshd', `remote: challenge assertion refused (${e.message})`)
        throw refuse()
      }
      cred.signCount = r.signCount
      cred.last_used = now()
      save()
      return { credential_id: cred.id }
    },
    keyFingerprints: () => creds.map(c => jwkFingerprint(c.jwk)),

    // ---- step-up: a new assertion for an existing session makes it "fresh" for FRESH_MS ----
    stepUpOptions(value) {
      const c = cfg()
      const s = typeof value === 'string' ? sessions.find(x => x.h === sha256hex(value)) : null
      if (!c.host || !s) throw new RemoteError(401, 'login_required', 'sign in required')
      const { id, challenge } = newChallenge('stepup', { sh: s.h })
      return { challenge_id: id, options: requestOptions({ rpId: c.rpId, challenge }) }
    },
    stepUpVerify(value, { challenge_id, response }) {
      const c = cfg()
      const s = typeof value === 'string' ? sessions.find(x => x.h === sha256hex(value)) : null
      if (!c.host || !s) throw new RemoteError(401, 'login_required', 'sign in required')
      const ch = takeChallenge(challenge_id, 'stepup')
      const refuse = () => new RemoteError(401, 'login_failed', 'confirmation failed')
      const cred = creds.find(x => x.id === s.cred)
      if (!cred || ch.sh !== s.h || response?.id !== cred.id) throw refuse()      // the passkey that signed in, nobody else's
      let r
      try { r = verifyAssertion(response, { challenge: ch.challenge, origin: c.origin, rpId: c.rpId }, cred) } catch (e) {
        logger('meshd', `remote: step-up refused (${e.message})`)
        throw refuse()
      }
      cred.signCount = r.signCount
      cred.last_used = now()
      s.asserted = now()
      save()
      return { ok: true, fresh_for_ms: FRESH_MS }
    },

    // ---- management (tailnet side) ----
    revokeAll() { const n = sessions.length; sessions = []; save(); return n },
    revokeSession(id) { const n = sessions.length; sessions = sessions.filter(s => s.h.slice(0, 12) !== id); if (sessions.length !== n) save(); return n - sessions.length },
    logout(value) { const h = sha256hex(value); const n = sessions.length; sessions = sessions.filter(s => s.h !== h); if (sessions.length !== n) save() },
    deleteCredential(id) {
      const n = creds.length
      creds = creds.filter(c => c.id !== id)
      sessions = sessions.filter(s => s.cred !== id)
      if (creds.length !== n) save()
      return n - creds.length
    },
    flush() { if (dirty) save() },
  }
}

export function cookieHeader(value, maxAgeS = SESSION_IDLE_MS / 1000) {
  return `${COOKIE_NAME}=${value}; Path=/; Max-Age=${Math.floor(maxAgeS)}; HttpOnly; Secure; SameSite=Strict`
}
export const clearCookieHeader = () => `${COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`

export function readCookie(req) {
  const raw = req.headers.cookie
  if (typeof raw !== 'string' || raw.length > 2000) return null
  for (const part of raw.split(';')) {
    const i = part.indexOf('=')
    if (i > 0 && part.slice(0, i).trim() === COOKIE_NAME) return part.slice(i + 1).trim()
  }
  return null
}
