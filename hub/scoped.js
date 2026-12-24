// Scoped (DeepSeek) tokens: a bounded grant of a few hub routes to a helper process that runs as a parent
// session, without the parent's session token. In memory only (a hub restart forgets every grant).
//
// A token is `mst_` + 32 random bytes (base64url); only its sha-256 is kept. The grant names the node it was
// issued to, the parent session record (session_key / session_id) and the identity the helper is stamped with
// ('ds/<job_id>'). Local processes on a node share the node identity, so issuing needs the per-node issuer
// secret (hub/meshd.js) that the model does not hold.
//
// Deny by default: only the routes in SCOPED_ROUTES are reachable with a scope token.
import crypto from 'node:crypto'
import { HttpError } from './auth.js'
import { sha256 } from './conversations.js'

export const SCOPED_ROUTES = new Map([
  ['GET /v1/status', 'mesh_status'],
  ['GET /v1/peers', 'mesh_peers'],
  ['GET /v1/pages', 'mesh_pages'],
  ['POST /v1/asks', 'ask_post'],
  ['POST /v1/asks/info', 'info_post'],
  ['GET /v1/asks', 'ask_list'],
  ['GET /v1/asks/get', 'ask_get'],
  ['GET /v1/asks/wait', 'ask_wait'],
  ['GET /v1/standing/check', 'approval_check'],
  ['POST /v1/reports', 'report_post'],
  ['GET /v1/tasks', 'task_list'],
  ['POST /v1/tasks/set', 'task_set'],
  ['POST /v1/tasks/add', 'task_add'],
  ['POST /v1/tasks/update', 'task_update'],
  ['POST /v1/tasks/done', 'task_done'],
])

export const SCOPED_TOOLS = [...SCOPED_ROUTES.values()]
export const DENIED_TOOLS = ['mesh_send', 'mesh_reply', 'mesh_publish', 'mesh_unpublish']

export const JOB_ID_RE = /^[A-Za-z0-9._-]{1,48}$/
export const DEFAULT_TTL_S = 600
export const MAX_TTL_S = 1800
export const ABS_MAX_MS = 6 * 3600_000
export const MAX_GRANTS_PER_NODE = 20

const BAD_TOKEN = 'missing, invalid, expired or revoked scope token'

export function createScoped({ now = Date.now, audit = { record() {} } } = {}) {
  const grants = new Map()      // sha256(token) -> grant

  const ttlMs = ttl_s => {
    const s = typeof ttl_s === 'number' && Number.isFinite(ttl_s) ? Math.floor(ttl_s) : DEFAULT_TTL_S
    return Math.min(MAX_TTL_S, Math.max(1, s)) * 1000
  }
  const dead = (g, t) => g.revoked || g.expires_at <= t || g.abs_max <= t
  const live = (g, t) => !dead(g, t)

  function issue({ node, user, job_id, session, session_key, session_id, project = null, ttl_s } = {}) {
    if (typeof job_id !== 'string' || !JOB_ID_RE.test(job_id)) throw new HttpError(400, 'bad_job_id', 'job_id must match [A-Za-z0-9._-]{1,48}')
    const t = now()
    let mine = 0
    for (const g of grants.values()) if (g.node === node && live(g, t)) mine++
    if (mine >= MAX_GRANTS_PER_NODE) throw new HttpError(429, 'too_many_grants', `at most ${MAX_GRANTS_PER_NODE} live scope grants per node`)
    const token = 'mst_' + crypto.randomBytes(32).toString('base64url')
    const grant = {
      grant_id: 'sg_' + crypto.randomBytes(8).toString('hex'),
      job_id, node, user, session, session_key, session_id, project,
      issued_at: t, expires_at: t + ttlMs(ttl_s), revoked: false, abs_max: t + ABS_MAX_MS,
    }
    grants.set(sha256(token), grant)
    audit.record({ who: node, action: 'scoped.issue', target: grant.grant_id, result: `job=${job_id}` })
    return { token, grant }
  }

  // grant_id of another node is "unknown": a node never learns of (or touches) another node's grants.
  function own(grant_id, node) {
    if (typeof grant_id !== 'string') throw new HttpError(404, 'unknown_grant', 'no such scope grant')
    for (const g of grants.values()) if (g.grant_id === grant_id && g.node === node) return g
    throw new HttpError(404, 'unknown_grant', 'no such scope grant')
  }

  function renew(grant_id, node, ttl_s) {
    const g = own(grant_id, node)
    const t = now()
    if (dead(g, t)) throw new HttpError(410, 'grant_expired', 'the scope grant has expired')
    g.expires_at = Math.min(t + ttlMs(ttl_s), g.abs_max)
    return g
  }

  function revoke(grant_id, node) {
    const g = own(grant_id, node)
    if (!g.revoked) {
      g.revoked = true
      audit.record({ who: node, action: 'scoped.revoke', target: g.grant_id, result: `job=${g.job_id}` })
    }
    return g
  }

  // Lazy expiry: every lookup re-checks the clock, a grant of another node is indistinguishable from a bad token.
  function lookup(tokenString, node) {
    const g = typeof tokenString === 'string' ? grants.get(sha256(tokenString)) : null
    if (!g || g.node !== node || dead(g, now())) throw new HttpError(401, 'bad_scope_token', BAD_TOKEN)
    return g
  }

  function sweep() {
    const t = now()
    for (const [hash, g] of grants) if (dead(g, t)) grants.delete(hash)
  }

  function count(node) {
    const t = now()
    let n = 0
    for (const g of grants.values()) if (live(g, t) && (node === undefined || g.node === node)) n++
    return n
  }

  return { issue, renew, revoke, lookup, sweep, count }
}
