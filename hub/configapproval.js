// Passkey-signed config approval, hub side (a RELAY): a Claude session proposes a patch (POST /v1/config/propose on the
// tailnet listener), the phone shows it and signs the digest of (patch, meta) with the owner's passkey, the session reads the
// assertion back (GET /v1/config/status) and a local non-LLM broker verifies it offline against a pinned key. The hub can
// never forge an approval: the broker trusts only the pinned key. docs/MOBILE.md "Config approval".
//
// CANONICAL ENCODING (must match the broker and the phone page byte for byte):
//   canonical_meta = JSON of the 8-key meta, keys sorted at every level (files order kept), no whitespace, every char
//                    outside 0x20..0x7e written as \uXXXX (lowercase hex, UTF-16 code units)
//   digest         = SHA-256( "MESH-CONFIG-APPROVAL-V1\0" || u64be(len(patch)) || patch || u64be(len(canonical_meta)) || canonical_meta )
//   challenge      = base64url(digest), no padding
//
//   agent --(node token + session)--> store.propose / store.get          (createConfigAgent, wired by meshd.js)
//   phone --(public route, passkey session)--> store.get / approve / reject   (registerConfigRoutes below)
//
// <dataDir>/config-proposals.json (0600, written atomically): { proposals: [ {id, node, session, meta, patch, challenge, status,
// created_at, expires_at, decided_at?, assertion?} ] }. All times are epoch SECONDS. `expired` is derived at read time.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { HttpError, registerPublicRoute } from './auth.js'
import { REMOTE_PAGE_HEADERS } from './chat.js'
import { CONFIG_PAGE, CONFIG_CSS, CONFIG_JS } from './configpage.js'

export const MAX_PATCH_BYTES = 262144
export const MAX_PENDING_PER_NODE = 10
export const MAX_PROPOSALS = 500
export const CLOCK_SKEW_S = 600
export const PROPOSALS_PER_MIN = 10
export const KEEP_FINISHED_S = 7 * 86400
export const LIST_FINISHED_S = 86400
export const ID_RE = /^cfg_[a-z0-9]{8,32}$/
const NONCE_RE = /^[0-9a-f]{32}$/
const HASH_RE = /^(?:[0-9a-f]{64}|absent)$/
const B64U_RE = /^[A-Za-z0-9_-]+$/
const META_KEYS = ['id', 'project_root', 'files', 'base_hashes', 'tier', 'summary', 'nonce', 'created_at']
const DOMAIN = Buffer.from('MESH-CONFIG-APPROVAL-V1\x00', 'latin1')
const ASSERTION_KEYS = ['credential_id', 'authenticatorData', 'clientDataJSON', 'signature']

export class ConfigError extends HttpError {}
const fail = (status, code, message) => new ConfigError(status, code, message)
const bad = message => fail(400, 'bad_proposal', message)
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v)

// ---- canonical encoding --------------------------------------------------------------------------------

// keys sorted by code point (UTF-8 byte order) at every level, like Python's sort_keys
const byCodePoint = (a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'))
function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys)
  if (isObj(v)) { const o = {}; for (const k of Object.keys(v).sort(byCodePoint)) o[k] = sortKeys(v[k]); return o }
  return v
}
export function canonicalMeta(meta) {
  return JSON.stringify(sortKeys(meta)).replace(/[^\x20-\x7e]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))
}
const u64be = n => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b }
// -> base64url of the SHA-256 digest the phone signs
export function challengeFor(patchString, meta) {
  const patch = Buffer.from(String(patchString), 'utf8'), cm = Buffer.from(canonicalMeta(meta), 'ascii')
  return crypto.createHash('sha256').update(Buffer.concat([DOMAIN, u64be(patch.length), patch, u64be(cm.length), cm])).digest().toString('base64url')
}

// lowercase hex of the first 16 bytes of sha256(canonical JWK JSON), 8 groups of 4 joined by ":"
export function jwkFingerprint(jwk) {
  const o = jwk?.kty === 'RSA' ? { e: jwk.e, kty: jwk.kty, n: jwk.n } : { crv: jwk?.crv, kty: jwk?.kty, x: jwk?.x, y: jwk?.y }
  const hex = crypto.createHash('sha256').update(JSON.stringify(o)).digest('hex').slice(0, 32)
  return hex.match(/.{4}/g).join(':')
}

export const ttlSeconds = tier => (tier === 1 ? 600 : tier === 2 ? 120 : 0)

const safeRel = f => typeof f === 'string' && f.length > 0 && f.length <= 512 && !f.startsWith('/') && !f.includes('\\') && !/[\u0000-\u001f\u007f]/.test(f)
  && f.isWellFormed() && f.split('/').every(s => s !== '' && s !== '.' && s !== '..')

// shape rules only (the broker applies the allowlist); throws ConfigError(400, 'bad_proposal')
export function validateProposal(meta, patch) {
  if (!isObj(meta)) throw bad('meta must be an object')
  const keys = Object.keys(meta)
  if (keys.length !== META_KEYS.length || !META_KEYS.every(k => Object.hasOwn(meta, k))) throw bad(`meta must have exactly these keys: ${META_KEYS.join(', ')}`)
  if (typeof meta.id !== 'string' || !ID_RE.test(meta.id)) throw bad('meta.id must match ^cfg_[a-z0-9]{8,32}$')
  const root = meta.project_root
  if (typeof root !== 'string' || !root || root.length > 1024 || !/^(\/|[A-Za-z]:[\\/])/.test(root) || /[\u0000-\u001f\u007f]/.test(root) || !root.isWellFormed()) throw bad('meta.project_root must be an absolute path')
  if (!Array.isArray(meta.files) || meta.files.length < 1 || meta.files.length > 20) throw bad('meta.files must list 1..20 files')
  if (!meta.files.every(safeRel)) throw bad('meta.files must be relative POSIX paths without "..", empty segments or backslashes')
  if (new Set(meta.files).size !== meta.files.length) throw bad('meta.files has a duplicate')
  if (!isObj(meta.base_hashes)) throw bad('meta.base_hashes must be an object')
  const hk = Object.keys(meta.base_hashes)
  if (hk.length !== meta.files.length || !meta.files.every(f => Object.hasOwn(meta.base_hashes, f))) throw bad('meta.base_hashes keys must equal meta.files')
  if (!hk.every(k => typeof meta.base_hashes[k] === 'string' && HASH_RE.test(meta.base_hashes[k]))) throw bad('meta.base_hashes values must be lowercase sha256 hex or "absent"')
  if (meta.tier !== 1 && meta.tier !== 2) throw bad('meta.tier must be 1 or 2')
  if (typeof meta.summary !== 'string' || meta.summary.length < 1 || meta.summary.length > 2000 || !meta.summary.isWellFormed()) throw bad('meta.summary must be 1..2000 characters')
  if (typeof meta.nonce !== 'string' || !NONCE_RE.test(meta.nonce)) throw bad('meta.nonce must be 32 lowercase hex characters')
  if (!Number.isSafeInteger(meta.created_at) || meta.created_at < 0) throw bad('meta.created_at must be an integer (epoch seconds)')
  if (typeof patch !== 'string' || !patch) throw bad('patch must be a non-empty string')
  if (!patch.isWellFormed()) throw bad('patch must be valid UTF-8 text')
  if (Buffer.byteLength(patch, 'utf8') > MAX_PATCH_BYTES) throw bad(`patch is larger than ${MAX_PATCH_BYTES} bytes`)
}

// ---- store ---------------------------------------------------------------------------------------------

const validStored = p => {
  try {
    if (!p || typeof p !== 'object' || typeof p.node !== 'string' || typeof p.session !== 'string') return false
    validateProposal(p.meta, p.patch)
    return p.id === p.meta.id && ['pending', 'approved', 'rejected'].includes(p.status) && Number.isFinite(p.created_at)
      && p.expires_at === p.meta.created_at + ttlSeconds(p.meta.tier) && p.challenge === challengeFor(p.patch, p.meta)
      && (p.status !== 'approved' || (isObj(p.assertion) && ASSERTION_KEYS.every(k => typeof p.assertion[k] === 'string')))
  } catch { return false }
}

export function createConfigStore({ file = null, now = Date.now, logger = () => {} } = {}) {
  const items = new Map()      // id -> record
  const nowS = () => now() / 1000

  function save() {
    if (!file) return
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify({ proposals: [...items.values()] }), { mode: 0o600 })
    fs.renameSync(tmp, file)
    try { fs.chmodSync(file, 0o600) } catch { /* not supported */ }
  }
  function persist() { try { save() } catch (e) { logger('meshd', `config proposals not saved: ${e.message}`) } }

  if (file && fs.existsSync(file)) {
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'))
      for (const p of Array.isArray(j.proposals) ? j.proposals : []) {
        if (validStored(p) && !items.has(p.id)) items.set(p.id, { ...p })
        else logger('meshd', 'skipping an unreadable config proposal')
      }
    } catch (e) { logger('meshd', `config-proposals.json unreadable: ${e.message}`) }
  }

  const statusOf = (p, t = nowS()) => (p.status === 'pending' && t > p.expires_at ? 'expired' : p.status)
  const finishedAt = p => p.decided_at ?? p.expires_at
  const view = (p, t = nowS()) => ({
    id: p.id, status: statusOf(p, t), tier: p.meta.tier, summary: p.meta.summary, files: [...p.meta.files],
    created_at: p.meta.created_at, expires_at: p.expires_at, node: p.node,
  })
  const full = (p, t = nowS()) => ({ ...view(p, t), session: p.session, meta: p.meta, patch: p.patch, challenge: p.challenge, ...(p.decided_at !== undefined ? { decided_at: p.decided_at } : {}), ...(p.assertion ? { assertion: { ...p.assertion } } : {}) })

  return {
    // me = { node, session }. -> { proposal, existing }
    propose(me, meta, patch) {
      validateProposal(meta, patch)
      const t = nowS()
      const cur = items.get(meta.id)
      if (cur) {
        if (cur.node === me.node && cur.patch === patch && canonicalMeta(cur.meta) === canonicalMeta(meta)) return { proposal: full(cur, t), existing: true }
        throw fail(409, 'conflict', 'a proposal with this id and different content already exists')
      }
      if (Math.abs(meta.created_at - t) > CLOCK_SKEW_S) throw bad(`meta.created_at differs from the hub clock by more than ${CLOCK_SKEW_S} s`)
      const expires = meta.created_at + ttlSeconds(meta.tier)
      if (t > expires) throw bad('this proposal has already expired')
      let pending = 0
      for (const p of items.values()) if (p.node === me.node && statusOf(p, t) === 'pending') pending++
      if (pending >= MAX_PENDING_PER_NODE) throw fail(409, 'too_many_pending', `at most ${MAX_PENDING_PER_NODE} proposals can wait per node`)
      if (items.size >= MAX_PROPOSALS) throw fail(409, 'too_many_pending', 'too many stored proposals; try again later')
      const p = {
        id: meta.id, node: me.node, session: me.session, meta: JSON.parse(JSON.stringify(meta)), patch, challenge: challengeFor(patch, meta),
        status: 'pending', created_at: meta.created_at, expires_at: expires,
      }
      items.set(p.id, p)
      try { save() } catch (e) {      // the agent must not be told "pending" for something that would be lost
        items.delete(p.id)
        logger('meshd', `config proposals not saved: ${e.message}`)
        throw fail(500, 'store_write_failed', 'store write failed')
      }
      return { proposal: full(p, t), existing: false }
    },
    get(id) { const p = typeof id === 'string' ? items.get(id) : null; return p ? full(p) : null },
    // pending ones plus the ones that ended less than 24 h ago, newest first
    list() {
      const t = nowS()
      return [...items.values()].filter(p => statusOf(p, t) === 'pending' || t - finishedAt(p) <= LIST_FINISHED_S)
        .sort((a, b) => b.meta.created_at - a.meta.created_at).map(p => view(p, t))
    },
    // assertion = { credential_id, authenticatorData, clientDataJSON, signature }; only a live pending proposal can be approved
    approve(id, assertion) {
      const p = typeof id === 'string' ? items.get(id) : null
      if (!p) throw fail(404, 'not_found', 'no such proposal')
      const t = nowS(), st = statusOf(p, t)
      if (st !== 'pending') throw fail(409, 'not_pending', `this proposal is ${st}`)
      if (!isObj(assertion) || !ASSERTION_KEYS.every(k => typeof assertion[k] === 'string')) throw fail(400, 'bad_request', 'bad assertion')
      const prev = { status: p.status, decided_at: p.decided_at, assertion: p.assertion }
      p.status = 'approved'; p.decided_at = Math.floor(t)
      p.assertion = Object.fromEntries(ASSERTION_KEYS.map(k => [k, assertion[k]]))
      try { save() } catch (e) { Object.assign(p, prev); throw fail(500, 'store_write_failed', 'store write failed') }
      return full(p, t)
    },
    reject(id) {
      const p = typeof id === 'string' ? items.get(id) : null
      if (!p) throw fail(404, 'not_found', 'no such proposal')
      const t = nowS(), st = statusOf(p, t)
      if (st !== 'pending') throw fail(409, 'not_pending', `this proposal is ${st}`)
      p.status = 'rejected'; p.decided_at = Math.floor(t)
      try { save() } catch (e) { p.status = 'pending'; delete p.decided_at; throw fail(500, 'store_write_failed', 'store write failed') }
      return full(p, t)
    },
    // drop what finished (decided or ran out) more than 7 days ago
    sweep() {
      const t = nowS()
      let dropped = 0
      for (const [id, p] of items) if (statusOf(p, t) !== 'pending' && t - finishedAt(p) > KEEP_FINISHED_S) { items.delete(id); dropped++ }
      if (dropped) persist()
      return dropped
    },
    size: () => items.size,
  }
}

// ---- agent side (tailnet listener); meshd.js does the identity (askWho) and the body read -----------------

// deps: { store, audit, now, notify(proposal) }. `me` = { node, session } from askWho.
export function createConfigAgent({ store, audit, now = Date.now, notify = () => {} }) {
  const hits = new Map()      // "node/session" -> times of its recent proposals
  const key = me => `${me.node}/${me.session}`
  return {
    // POST /v1/config/propose { session, meta, patch } -> { status, body }
    // opts.notify(proposal) replaces the constructor's notify for this call (meshd posts the signed ask card instead of the plain push)
    propose(me, body, opts = {}) {
      const b = isObj(body) ? body : {}
      // spec test 8: a config change is never "auto" approved and never low risk, whatever the caller says
      if (Object.hasOwn(b, 'auto_after_s')) throw fail(400, 'bad_auto', 'auto_after_s is not allowed on a config proposal')
      if (Object.hasOwn(b, 'risk') && b.risk !== 'high') throw fail(400, 'bad_auto', 'a config proposal is always high risk')
      validateProposal(b.meta, b.patch)
      const k = key(me), t = now()
      const recent = (hits.get(k) ?? []).filter(x => t - x < 60_000)
      if (recent.length >= PROPOSALS_PER_MIN) { hits.set(k, recent); throw new HttpError(429, 'rate_limited', `at most ${PROPOSALS_PER_MIN} config proposals a minute per session`) }
      recent.push(t)
      hits.set(k, recent)
      let r
      try { r = store.propose(me, b.meta, b.patch) } catch (e) {
        if (e instanceof ConfigError && e.code === 'conflict') audit.record({ who: k, action: 'config.propose', target: String(b.meta?.id ?? ''), result: 'conflict' })
        throw e
      }
      const p = r.proposal
      if (!r.existing) {
        audit.record({ who: k, action: 'config.propose', target: p.id, result: `tier ${p.meta.tier} ${p.meta.files.length} file(s): ${p.meta.files.join(',')}` })
        try { (typeof opts.notify === 'function' ? opts.notify : notify)(p) } catch { /* the push never blocks */ }
      }
      return { status: 200, body: { ok: true, id: p.id, status: p.status, expires_at: p.expires_at, challenge: p.challenge, phone_path: `/chat/config?id=${p.id}` } }
    },
    // GET /v1/config/status?session=&id= -> { status, body }; only the proposing node
    status(me, id) {
      const p = typeof id === 'string' && ID_RE.test(id) ? store.get(id) : null
      if (!p || p.node !== me.node) throw fail(404, 'not_found', 'no such proposal')
      return { status: 200, body: { ok: true, id: p.id, status: p.status, expires_at: p.expires_at, ...(p.decided_at !== undefined ? { decided_at: p.decided_at } : {}), ...(p.status === 'approved' && p.assertion ? { assertion: p.assertion } : {}) } }
    },
    sweep(isLive) { for (const k of hits.keys()) if (!isLive(k)) hits.delete(k) },
  }
}

// ---- phone routes (public listener, hub/auth.js) -------------------------------------------------------
// req.meshConfig = { store, audit, remote } is set by meshd, so these routes, registered once per process, work for every hub.

const ok = body => ({ status: 200, body: { ok: true, ...body } })
function record(req, phone, action, target, result) {
  try { req.meshConfig.audit.record({ who: `phone:${phone.node}`, action, target, result }) } catch { /* the audit never blocks */ }
}
function pageHeaders(type) {
  const h = { ...REMOTE_PAGE_HEADERS }
  if (type) h['content-type'] = type
  return h
}
function sendPage(res, body, type) {
  res.writeHead(200, { ...pageHeaders(type), 'content-length': Buffer.byteLength(body) })
  res.end(body)
  return null
}
// the signed ask card linked to this proposal (hub/signedask.js) is settled too; best effort, never an error for the route
function settle(req, id, outcome, credentialId) {
  try { req.meshConfig.settle?.(id, outcome, credentialId) } catch { /* the page's own answer stands */ }
}
const goodId = v => typeof v === 'string' && ID_RE.test(v)

function trust(req) {
  const { remote } = req.meshConfig
  const c = remote.config()
  return { rp_id: c.rpId, origin: c.origin, key_fingerprints: remote.keyFingerprints() }
}

let registered = false
export function registerConfigRoutes() {
  if (registered) return
  registered = true
  registerPublicRoute('GET', '/v1/config/pending', ({ req }) => ok({ items: req.meshConfig.store.list(), ...trust(req) }))
  registerPublicRoute('GET', '/v1/config/get', ({ req, url }) => {
    const id = url.searchParams.get('id')
    if (!goodId(id)) throw fail(400, 'bad_id', 'id is missing or invalid')
    const p = req.meshConfig.store.get(id)
    if (!p) throw fail(404, 'not_found', 'no such proposal')
    const { remote } = req.meshConfig
    return ok({
      id: p.id, status: p.status, meta: p.meta, patch: p.patch, expires_at: p.expires_at, challenge: p.challenge,
      credential_ids: remote.credentials().map(c => c.id), ...trust(req),
    })
  })
  registerPublicRoute('POST', '/v1/config/approve', async ({ req, phone, readJson }) => {
    const b = await readJson(16 * 1024)
    const r = isObj(b.response) ? b.response : null
    const fields = ['id', 'clientDataJSON', 'authenticatorData', 'signature']
    if (!goodId(b.id) || !r || !fields.every(k => typeof r[k] === 'string' && r[k].length > 0 && r[k].length <= 4096 && B64U_RE.test(r[k]))) {
      throw fail(400, 'bad_request', 'id and response {id, clientDataJSON, authenticatorData, signature} (base64url strings) are required')
    }
    const { store, remote } = req.meshConfig
    const p = store.get(b.id)
    if (!p) throw fail(404, 'not_found', 'no such proposal')
    if (p.status !== 'pending') { record(req, phone, 'config.approve_refused', p.id, p.status); throw fail(409, 'not_pending', `this proposal is ${p.status}`) }
    try {
      remote.verifyChallenge({ response: { id: r.id, clientDataJSON: r.clientDataJSON, authenticatorData: r.authenticatorData, signature: r.signature }, challenge: p.challenge })
    } catch (e) {
      record(req, phone, 'config.approve_refused', p.id, 'assertion refused')
      throw fail(401, 'approval_refused', 'the signature was not accepted')
    }
    const done = store.approve(p.id, { credential_id: r.id, authenticatorData: r.authenticatorData, clientDataJSON: r.clientDataJSON, signature: r.signature })
    record(req, phone, 'config.approve', p.id, `tier ${p.meta.tier} ${p.meta.files.length} file(s)`)
    settle(req, done.id, 'approved', r.id)
    return ok({ id: done.id, status: done.status })
  })
  registerPublicRoute('POST', '/v1/config/reject', async ({ req, phone, readJson }) => {
    const b = await readJson(4096)
    if (!goodId(b.id)) throw fail(400, 'bad_request', 'id is missing or invalid')
    const done = req.meshConfig.store.reject(b.id)
    record(req, phone, 'config.reject', done.id, '')
    settle(req, done.id, 'rejected', null)
    return ok({ id: done.id, status: done.status })
  })
  // client-side diagnostics from the phone page: audit only, never changes a proposal. Bounded and printable-only.
  registerPublicRoute('POST', '/v1/config/trace', async ({ req, phone, readJson }) => {
    const b = await readJson(2048)
    if (!goodId(b.id) || typeof b.step !== 'string' || !/^[a-z_]{1,24}$/.test(b.step)) throw fail(400, 'bad_request', 'id and step are required')
    const detail = typeof b.detail === 'string' ? b.detail.replace(/[^\x20-\x7e]/g, '?').slice(0, 300) : ''
    record(req, phone, 'config.trace', b.id, `${b.step} ${detail}`.trim())
    return ok({})
  })
  registerPublicRoute('GET', '/chat/config', ({ res }) => sendPage(res, CONFIG_PAGE))
  registerPublicRoute('GET', '/chat/config.js', ({ res }) => sendPage(res, CONFIG_JS, 'text/javascript; charset=utf-8'))
  registerPublicRoute('GET', '/chat/config.css', ({ res }) => sendPage(res, CONFIG_CSS, 'text/css; charset=utf-8'))
}
registerConfigRoutes()
