// Standing pre-approval record: one passkey-confirmed phone action lets agents treat `merge` / `deploy` of ONE project
// as approved by the owner for a limited time. Agents only READ it (GET /v1/standing/check, MCP tool approval_check);
// nothing an agent can call creates, extends or edits one. docs/MOBILE.md "Standing approvals".
//
//   phone --(public route, passkey session; create needs a fresh assertion)--> store      (registerStandingRoutes below)
//   agent --(node token + session, meshd.js)--> store.check(project, scope) -> the live records that cover it
//
// <dataDir>/standing.jsonl, append-only, replayed at start and rewritten (compaction) then:
//   {op:'create', rec}            a record
//   {op:'set', id, patch}         patch = { revoked_at } or { expired_noted } only (nothing else can change after create)
// Live = not revoked and expires_at > now() on the hub clock, evaluated at every read (no timer needed for correctness).
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { HttpError, registerPublicRoute } from './auth.js'
import { normalizeProject } from './asks.js'

export const ALLOWED_SCOPES = ['merge', 'deploy']
export const DEFAULT_HOURS = 12
export const MAX_HOURS = 72
export const MAX_LIVE_PER_PROJECT = 10
export const MAX_LIVE_TOTAL = 50
export const MAX_PROJECT_CHARS = 300
export const LIST_FINISHED_MS = 24 * 3600_000       // finished records stay in the phone's list this long
export const KEEP_FINISHED_MS = 7 * 24 * 3600_000   // and on disk (until the next compaction) this long
export const RULE = 'merge/deploy of this project only; never credentials, destructive data operations or security settings'
const H = 3600_000
const ID_RE = /^sa_[a-z0-9]{6,40}$/

export class StandingError extends HttpError {}
const fail = (status, code, message) => new StandingError(status, code, message)

// the form used to compare projects: forward slashes, no trailing slash
const slashes = p => String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, '')
// Windows paths (the record starts with a drive letter) compare case-insensitively; every other path is case-sensitive.
const isDrive = p => /^[A-Za-z]:/.test(p)
const hasDotSegment = p => String(p ?? '').split(/[\\/]/).some(s => s === '.' || s === '..')

// Does a record for project `recProject` cover work in `asking`? Equal, or `asking` is below it (a worktree of the repo).
// Never the reverse, and `/a/b` does not cover `/a/bc`. An asking path with a '.' or '..' segment covers nothing.
export function projectCovers(recProject, asking) {
  let r = slashes(recProject), p = slashes(asking)
  if (!r || !p || hasDotSegment(p)) return false
  if (isDrive(r)) { r = r.toLowerCase(); p = p.toLowerCase() }
  return p === r || p.startsWith(r + '/')
}
// two stored projects name the same project (case-insensitive only when both are drive-letter paths)
const sameProject = (a, b) => {
  const x = slashes(a), y = slashes(b)
  return isDrive(x) && isDrive(y) ? x.toLowerCase() === y.toLowerCase() : x === y
}

// -> the project string to store, or throws StandingError(400 bad_project)
export function parseProject(v) {
  if (typeof v !== 'string' || !v.trim()) throw fail(400, 'bad_project', 'project is missing')
  if (v.length > MAX_PROJECT_CHARS) throw fail(400, 'bad_project', `project is longer than ${MAX_PROJECT_CHARS} characters`)
  if (/[\u0000-\u001f\u007f]/.test(v)) throw fail(400, 'bad_project', 'project has control characters')
  if (!/^(\/|[A-Za-z]:[\\/])/.test(v.trim())) throw fail(400, 'bad_project', 'project must be an absolute path')
  if (hasDotSegment(v)) throw fail(400, 'bad_project', "project must not contain '.' or '..' segments")
  const p = normalizeProject(v)
  if (!p || /^[a-z]:$/i.test(p)) throw fail(400, 'bad_project', 'project must not be the file system root')
  return p
}

export function parseScope(v) {
  if (!Array.isArray(v) || !v.length) throw fail(400, 'bad_scope', `scope must be a non-empty list of: ${ALLOWED_SCOPES.join(', ')}`)
  const out = []
  for (const s of v) {
    if (typeof s !== 'string' || !ALLOWED_SCOPES.includes(s)) throw fail(400, 'bad_scope', `scope must be a non-empty list of: ${ALLOWED_SCOPES.join(', ')}`)
    if (out.includes(s)) throw fail(400, 'bad_scope', 'scope has a duplicate')
    out.push(s)
  }
  return out
}

// scope query parameter of a check: absent / empty = null (any scope), else one allowed scope or 400 bad_scope
export function normalizeScopeParam(v) {
  if (v === null || v === undefined || v === '') return null
  if (!ALLOWED_SCOPES.includes(v)) throw fail(400, 'bad_scope', `scope must be one of: ${ALLOWED_SCOPES.join(', ')}`)
  return v
}

export function parseHours(v) {
  if (v === undefined || v === null) return DEFAULT_HOURS
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0 || v > MAX_HOURS) throw fail(400, 'bad_hours', `hours must be a number above 0 and at most ${MAX_HOURS}`)
  return v
}

const validRec = r => r && typeof r === 'object' && typeof r.id === 'string' && ID_RE.test(r.id) && typeof r.project === 'string' && r.project
  && Array.isArray(r.scope) && r.scope.length && r.scope.every(s => ALLOWED_SCOPES.includes(s)) && new Set(r.scope).size === r.scope.length
  && Number.isFinite(r.created_at) && Number.isFinite(r.expires_at)

export function createStandingStore({ file = null, now = Date.now, logger = () => {} } = {}) {
  const recs = new Map()     // id -> record

  const endedAt = r => r.revoked_at ?? r.expires_at
  const isLive = (r, t = now()) => r.revoked_at === undefined && r.expires_at > t
  const statusOf = (r, t = now()) => (r.revoked_at !== undefined ? 'revoked' : r.expires_at > t ? 'live' : 'expired')

  function rewrite() {
    if (!file) return
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, [...recs.values()].map(rec => JSON.stringify({ op: 'create', rec }) + '\n').join(''), { mode: 0o600 })
    fs.renameSync(tmp, file)
  }
  // strict: a failed write throws instead of being logged and swallowed (revoke must be durable)
  function append(entry, { strict = false } = {}) {
    if (!file) return
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.appendFileSync(file, JSON.stringify(entry) + '\n', { mode: 0o600 })
    } catch (e) {
      logger('meshd', `standing log failed: ${e.message}`)
      if (strict) throw e
    }
  }
  function set(r, patch) {
    Object.assign(r, patch)
    append({ op: 'set', id: r.id, patch })
  }

  if (file && fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue
      try {
        const e = JSON.parse(line)
        if (e.op === 'create' && validRec(e.rec)) {
          if (recs.has(e.rec.id)) continue      // a later duplicate create never replaces (or revives) a loaded record
          const r = { ...e.rec }
          r.expires_at = Math.min(r.expires_at, r.created_at + MAX_HOURS * H)      // a doctored log cannot exceed the cap
          recs.set(r.id, r)
        } else if (e.op === 'set') {
          const r = recs.get(e.id)
          if (r && e.patch && typeof e.patch === 'object') {
            if (Number.isFinite(e.patch.revoked_at)) r.revoked_at = e.patch.revoked_at
            if (e.patch.expired_noted === true) r.expired_noted = true
          }
        }
      } catch { logger('meshd', 'skipping unreadable line in standing.jsonl') }
    }
    const t = now()
    for (const [id, r] of recs) if (!isLive(r, t) && t - endedAt(r) > KEEP_FINISHED_MS) recs.delete(id)
    try { rewrite() } catch (e) { logger('meshd', `standing compaction failed: ${e.message}`) }
  }

  // what the phone and the agent see of a record
  const view = (r, t = now()) => ({
    id: r.id, project: r.project, scope: [...r.scope], created_at: r.created_at, expires_at: r.expires_at,
    ...(r.revoked_at !== undefined ? { revoked_at: r.revoked_at } : {}),
    created_by: r.created_by, created_by_node: r.created_by_node,
    status: statusOf(r, t), remaining_s: Math.max(0, Math.floor((r.expires_at - t) / 1000)),
  })

  return {
    // -> the new record. Never extends or replaces another one.
    create({ project, scope, hours, node }) {
      const proj = parseProject(project), sc = parseScope(scope), h = parseHours(hours)
      const t = now()
      let total = 0, inProject = 0
      for (const r of recs.values()) {
        if (!isLive(r, t)) continue
        total++
        if (sameProject(r.project, proj)) inProject++
      }
      if (inProject >= MAX_LIVE_PER_PROJECT || total >= MAX_LIVE_TOTAL) throw fail(409, 'too_many_standing', 'too many live standing approvals; revoke some first')
      const r = {
        id: `sa_${t.toString(36)}${crypto.randomBytes(3).toString('hex')}`,
        project: proj, scope: sc, created_at: t, expires_at: t + Math.round(h * H),
        created_by: 'phone', created_by_node: String(node ?? ''),
      }
      recs.set(r.id, r)
      append({ op: 'create', rec: r })
      return view(r, t)
    },
    // -> { record, changed }. Idempotent for an already revoked record; 404 unknown; 409 already_ended for an expired one.
    revoke(id) {
      const r = typeof id === 'string' ? recs.get(id) : null
      if (!r) throw fail(404, 'not_found', 'no such standing approval')
      const t = now()
      if (r.revoked_at !== undefined) return { record: view(r, t), changed: false }
      if (r.expires_at <= t) throw fail(409, 'already_ended', 'this standing approval has already expired')
      // write first: if it fails the record stays approved in memory and the caller learns it (route answers 500)
      try { append({ op: 'set', id: r.id, patch: { revoked_at: t } }, { strict: true }) } catch { throw fail(500, 'store_write_failed', 'store write failed') }
      r.revoked_at = t
      return { record: view(r, t), changed: true }
    },
    // the live records that cover `project` (and `scope` when given), longest-lived first
    check(project, scope = null) {
      const t = now()
      return [...recs.values()]
        .filter(r => isLive(r, t) && projectCovers(r.project, project) && (scope === null || r.scope.includes(scope)))
        .sort((a, b) => b.expires_at - a.expires_at || a.created_at - b.created_at)
        .map(r => ({ ...view(r, t), standing: true, rule: RULE }))
    },
    // live records plus the ones that ended less than 24 h ago, newest first
    list() {
      const t = now()
      return [...recs.values()].filter(r => isLive(r, t) || t - endedAt(r) <= LIST_FINISHED_MS).sort((a, b) => b.created_at - a.created_at).map(r => view(r, t))
    },
    liveProjects() {
      const t = now()
      return [...new Set([...recs.values()].filter(r => isLive(r, t)).map(r => r.project))]
    },
    // records that ran out on their own and have not been reported yet (once each, persisted) -> for the audit log
    takeExpired() {
      const t = now()
      const out = []
      for (const r of recs.values()) {
        if (r.revoked_at === undefined && r.expires_at <= t && !r.expired_noted) { set(r, { expired_noted: true }); out.push(view(r, t)) }
      }
      return out
    },
    sweep() {
      const t = now()
      let dropped = 0
      for (const [id, r] of recs) if (!isLive(r, t) && t - endedAt(r) > KEEP_FINISHED_MS) { recs.delete(id); dropped++ }
      if (dropped) try { rewrite() } catch (e) { logger('meshd', `standing compaction failed: ${e.message}`) }
      return dropped
    },
    size: () => recs.size,
  }
}

// ---- phone routes (public listener, hub/auth.js) ------------------------------------------------------
// req.meshStanding = { standing, audit, projects() } is set by meshd, so these routes, registered once per process,
// work for every hub instance. Only the public passkey listener serves them: the tailnet listener has no phone routes.

const ok = body => ({ status: 200, body: { ok: true, ...body } })
const asObject = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : {})
function record(req, phone, action, target, result) {
  try { req.meshStanding.audit.record({ who: `phone:${phone.node}`, action, target, result }) } catch { /* the audit never blocks */ }
}
const short = p => (p.length > 100 ? p.slice(0, 100) : p)

let registered = false
export function registerStandingRoutes() {
  if (registered) return
  registered = true
  registerPublicRoute('GET', '/v1/standing/list', ({ req }) => {
    const { standing, projects } = req.meshStanding
    for (const r of standing.takeExpired()) req.meshStanding.audit.record({ who: 'hub', action: 'standing.expire', target: r.id, result: short(r.project) })
    const known = [...new Set([...projects(), ...standing.liveProjects()])].sort().slice(0, 200)
    return ok({ records: standing.list(), projects: known, scopes: [...ALLOWED_SCOPES], limits: { default_hours: DEFAULT_HOURS, max_hours: MAX_HOURS } })
  })
  // a fresh passkey assertion is required (hub/auth.js answers 403 fresh_assertion_required before this runs)
  registerPublicRoute('POST', '/v1/standing/create', async ({ req, phone, readJson }) => {
    const b = asObject(await readJson(4096))
    const { standing } = req.meshStanding
    for (const r of standing.takeExpired()) req.meshStanding.audit.record({ who: 'hub', action: 'standing.expire', target: r.id, result: short(r.project) })
    let rec
    try { rec = standing.create({ project: b.project, scope: b.scope, hours: b.hours, node: phone.node }) } catch (e) {
      if (e instanceof StandingError) record(req, phone, 'standing.create', '', e.code)
      throw e
    }
    record(req, phone, 'standing.create', rec.id, `${short(rec.project)}|${rec.scope.join(',')}|${rec.expires_at}`)
    return ok({ record: rec })
  }, { fresh: true })
  // revoking only reduces authority: the passkey session is enough
  registerPublicRoute('POST', '/v1/standing/revoke', async ({ req, phone, readJson }) => {
    const b = asObject(await readJson(4096))
    if (typeof b.id !== 'string' || !ID_RE.test(b.id)) throw fail(400, 'bad_id', 'id is missing or invalid')
    let out
    try { out = req.meshStanding.standing.revoke(b.id) } catch (e) {
      if (e instanceof StandingError) record(req, phone, 'standing.revoke', b.id, e.code)
      if (e instanceof StandingError && e.code === 'store_write_failed') return { status: 500, body: { ok: false, error: 'store write failed' } }
      throw e
    }
    if (out.changed) record(req, phone, 'standing.revoke', b.id, short(out.record.project))
    return ok({ record: out.record })
  })
}
registerStandingRoutes()
