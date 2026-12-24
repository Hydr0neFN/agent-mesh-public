// Signed asks: an ask whose Approve option needs a passkey assertion made on the phone, inside the ask card. Pure helpers (no hub state):
// the `signed` object of POST /v1/asks, the challenge a deploy / merge approval signs, the views, and the match that feeds approval_check.
//
//   signed: { scope: "config"|"deploy"|"merge"|"worker", target, details, approve, reject|null, nonce, challenge }
//     config : target = cfg id; challenge = the proposal's own config digest (hub/configapproval.js, unchanged)
//     deploy : target = { project, sha };  merge: target = { project, sha, branch };  worker: target = { project, sha } (64-hex sha256)
//
// DEPLOY / MERGE CHALLENGE (must match the phone, hub/chat.js, byte for byte):
//   digest    = SHA-256 over the concatenation of fields, each = u32be(byteLength) || UTF-8 bytes, in this order:
//               "MESH-SIGNED-ASK-V1", ask_id, scope, project, sha, branch ("" for deploy), details ("" if none), nonce
//   challenge = base64url(digest), no padding
// The hub recomputes it from the stored ask, never from client input, so a signature made for one ask / scope / target never verifies
// for another.
import crypto from 'node:crypto'
import { AskError } from './asks.js'
import { parseProject, projectCovers, DEFAULT_HOURS } from './standing.js'

export const SCOPES = ['config', 'deploy', 'merge', 'worker']
export const DOMAIN = 'MESH-SIGNED-ASK-V1'
export const MAX_DETAILS = 4000
const CFG_ID_RE = /^cfg_[a-z0-9]{8,32}$/
const SHA_RE = /^[0-9a-f]{7,64}$/
const FULL_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/      // an approval binds to a whole commit id: a short prefix can be ground to collide
const SHA256_RE = /^[0-9a-f]{64}$/                         // worker profile digest: strictly 64-hex sha256
const BRANCH_RE = /^[A-Za-z0-9._/-]{1,100}$/
const KEYS = ['scope', 'target', 'details', 'approve', 'reject']
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v)
const bad = (message, code = 'bad_signed') => new AskError(400, code, message)

// the control characters go, a newline stays
export const cleanDetails = v => String(v).replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '')

// body: the POST /v1/asks body; ctx: { configGet(id) -> proposal | null, me: { node } }. -> { scope, target, details, approve, reject }
export function parseSigned(body, { configGet = () => null, me = {}, allowConfig = true } = {}) {
  const s = body?.signed
  if (!isObj(s)) throw bad('signed must be an object')
  if (!Object.keys(s).every(k => KEYS.includes(k))) throw bad(`signed has only these keys: ${KEYS.join(', ')}`)
  if (!SCOPES.includes(s.scope)) throw bad(`signed.scope must be one of ${SCOPES.join(', ')}`)
  // a signed ask is never automatic and never low risk
  if (body.risk !== undefined && body.risk !== null && body.risk !== 'high') throw bad('a signed ask is always high risk', 'bad_auto')
  if (body.auto_after_s !== undefined && body.auto_after_s !== null) throw bad('auto_after_s is not allowed on a signed ask', 'bad_auto')
  if (body.recommended !== undefined && body.recommended !== null) throw bad('recommended is not allowed on a signed ask')
  if (body.why !== undefined && body.why !== null) throw bad('why is not allowed on a signed ask')
  const n = Array.isArray(body.options) ? body.options.length : 0
  if (n < 1) throw bad('a signed ask needs options')
  const approve = s.approve === undefined || s.approve === null ? 0 : s.approve
  if (!Number.isInteger(approve) || approve < 0 || approve >= n) throw bad('signed.approve must be the index of one of the options')
  const reject = s.reject === undefined || s.reject === null ? null : s.reject
  if (reject !== null && (!Number.isInteger(reject) || reject < 0 || reject >= n || reject === approve)) throw bad('signed.reject must be the index of another option')
  if (s.scope === 'config') {
    // the hub creates the config card itself (the question and the Approve label are the hub's, not the agent's)
    if (!allowConfig) throw bad('a config approval card is created by the hub when the proposal is posted (config_propose); post_ask cannot create one')
    if (typeof s.target !== 'string' || !CFG_ID_RE.test(s.target)) throw bad('signed.target must be a config proposal id (cfg_...)')
    const p = configGet(s.target)
    if (!p || p.node !== me.node) throw bad('no such config proposal for this node')
    if (p.status !== 'pending') throw bad(`this config proposal is ${p.status}`)
    return { scope: 'config', target: s.target, details: '', approve, reject }
  }
  const t = s.target
  const allowed = s.scope === 'merge' ? ['project', 'sha', 'branch'] : ['project', 'sha']
  if (!isObj(t) || !Object.keys(t).every(k => allowed.includes(k))) throw bad(`signed.target must be { ${allowed.join(', ')} }`)
  let project
  try { project = parseProject(t.project) } catch (e) { throw bad(`signed.target.project: ${e.message}`) }
  if (s.scope === 'worker') {
    if (typeof t.sha !== 'string' || !SHA256_RE.test(t.sha)) throw bad('signed.target.sha must be a sha256 digest (64 lowercase hex characters)')
  } else {
    if (typeof t.sha !== 'string' || !FULL_SHA_RE.test(t.sha)) throw bad('signed.target.sha must be the full commit id (40 or 64 lowercase hex characters)')
  }
  const target = { project, sha: t.sha }
  if (s.scope === 'merge') {
    if (typeof t.branch !== 'string' || !BRANCH_RE.test(t.branch)) throw bad('signed.target.branch is required (A-Z a-z 0-9 . _ / -, at most 100 characters)')
    target.branch = t.branch
  }
  let details = ''
  if (s.details !== undefined && s.details !== null) {
    if (typeof s.details !== 'string' || s.details.length > MAX_DETAILS || !s.details.isWellFormed()) throw bad(`signed.details must be a string of at most ${MAX_DETAILS} characters`)
    details = cleanDetails(s.details)
  }
  if (s.scope === 'worker' && !details.trim()) throw bad('signed.details is required for worker')
  return { scope: s.scope, target, details, approve, reject }
}

const field = v => {
  const b = Buffer.from(String(v ?? ''), 'utf8'), len = Buffer.alloc(4)
  len.writeUInt32BE(b.length)
  return Buffer.concat([len, b])
}
// -> base64url SHA-256 (the challenge a deploy / merge approval signs)
export function signedChallenge({ ask_id, scope, target, details = '', nonce }) {
  const t = isObj(target) ? target : {}
  const parts = [DOMAIN, ask_id, scope, t.project, t.sha, t.branch, details, nonce].map(field)
  return crypto.createHash('sha256').update(Buffer.concat(parts)).digest().toString('base64url')
}

// The hub's part of the record: nonce and challenge. proposal: the config proposal (config scope; its challenge is the config digest).
export function finalizeSigned(signed, { ask_id, proposal = null }) {
  const nonce = crypto.randomBytes(16).toString('hex')
  const challenge = signed.scope === 'config' ? proposal.challenge : signedChallenge({ ask_id, scope: signed.scope, target: signed.target, details: signed.details, nonce })
  return { ...signed, nonce, challenge }
}

// Remaining life of the proposal + 60 s (the ask outlives it a little so the phone still sees "no longer pending").
export const configAskTtlMs = (proposal, nowMs) => Math.max(60_000, proposal.expires_at * 1000 - nowMs + 60_000)

// two signed objects ask for the same thing (dedupe)
export const sameSigned = (a, b) => !!a && !!b && JSON.stringify([a.scope, a.target, a.details, a.approve, a.reject]) === JSON.stringify([b.scope, b.target, b.details, b.approve, b.reject])

export const isSigned = a => isObj(a?.signed)
// a verified passkey signature approved this ask
export const signedVerified = a => isSigned(a) && isObj(a.signed_approval) && Number.isInteger(a.signed_approval.approved_at)

// the views (never the assertion, never the credential id)
export const sessionSignedView = a => ({ scope: a.signed.scope, target: a.signed.target, approve: a.signed.approve, reject: a.signed.reject ?? null })
export const phoneSignedView = (a, rpId) => ({
  scope: a.signed.scope, target: a.signed.target, details: a.signed.details ?? '', approve: a.signed.approve, reject: a.signed.reject ?? null,
  nonce: a.signed.nonce, challenge: a.signed.challenge, rp_id: rpId ?? null,
})

// ---- approval_check ------------------------------------------------------------------------------------

export const SIGNED_HOURS = DEFAULT_HOURS
// a = the approved (full) commit id, b = the sha being checked: equal, or b a prefix of at least 12 characters
const shaMatch = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length >= 40 && b.length >= 12 && a.startsWith(b)

// Verified, unused deploy / merge approvals of this node that cover `project` + `sha` for `scope`. Config approvals never match.
// -> [{ ask, view: { ask_id, id, scope, project, sha, branch, approved_at, expires_at } }] oldest first
export function matchSigned(list, { node, scope, sha, project, t }) {
  if (scope !== 'deploy' && scope !== 'merge') return []
  const out = []
  for (const a of list) {
    if (a.kind !== 'ask' || a.from_node !== node || !isSigned(a) || a.signed.scope !== scope || !signedVerified(a)) continue
    if (a.answer_index !== a.signed.approve || a.signed_approval.used_at !== null && a.signed_approval.used_at !== undefined) continue
    const at = a.signed_approval.approved_at, exp = at + SIGNED_HOURS * 3600_000
    if (t >= exp || at > t + 60_000) continue
    const tg = a.signed.target
    if (!shaMatch(tg.sha, sha) || !projectCovers(tg.project, project)) continue
    out.push({ ask: a, view: { ask_id: a.ask_id, id: a.ask_id, scope, project: tg.project, sha: tg.sha, branch: tg.branch ?? null, approved_at: at, expires_at: exp } })
  }
  return out.sort((x, y) => x.view.approved_at - y.view.approved_at)
}
