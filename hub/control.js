// Session control: the phone asks a machine's agentd (bin/mesh-agentd.js) to list its directory presets, browse
// its folders, start a Claude Code session in one, list the sessions it started, or stop one.
//
//   phone --(public route, passkey session; start/stop need a fresh assertion)--> hub queue
//   agentd --(GET /v1/control/poll, session token of "<node>/agentd")--> takes the request, acts
//   agentd --(POST /v1/control/result)--> the phone's call returns
//
// The hub only relays. Where sessions may run (roots, presets) lives in the agentd's local config and is enforced there;
// nothing in a request can change it. A request lives REQUEST_TTL_MS: an agentd that does not pick it up
// (offline, asleep) lets it expire, and one that picked it up too late is told so and must not run it.
// Every request ends in exactly one audit.record(), whatever the outcome. Prompts are never logged.
import crypto from 'node:crypto'
import { registerPublicRoute } from './auth.js'
import { audit as defaultAudit } from './audit.js'

export const AGENTD_SESSION = 'agentd'
export const ACTIONS = ['list_dirs', 'browse', 'list_sessions', 'start', 'start_files', 'send', 'fork', 'queue_list', 'queue_drop', 'queue_now', 'rename', 'configure', 'stop', 'stop_terminal', 'resume', 'interrupt', 'away_set', 'away_status', 'mode_set', 'mode_status', 'night_status', 'night_cancel', 'deliver_answer', 'repo_status', 'repo_diff', 'fs_list', 'fs_read', 'worker_submit', 'worker_status', 'worker_cancel']
export const REQUEST_TTL_MS = 20_000
export const START_FILES_TTL_MS = 55_000     // a start with attachments: the agentd downloads them first (below iOS's 60 s idle limit of a fetch)
export const MAX_PENDING_PER_NODE = 20
export const MAX_PROMPT_CHARS = 8000
const MAX_POLL_WAIT_MS = 25_000
const KEEP_FINISHED_MS = 60_000
export const NODE_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,63}$/
const ID_RE = /^[a-f0-9]{16}$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const JOB_ID_RE = /^wj_[a-f0-9]{16}$/
export const PROFILE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/
const WORKER_TRUSTS = new Set(['read-only', 'ask-human', 'auto'])
const WORKER_APPROVED = new Set([null, 'auto', 'grant', 'ask'])
export const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max'])
export const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,63}$/     // the same as lib/agentd.js (the agentd checks again)

export class ControlError extends Error {
  constructor(status, code, message) { super(message ?? code); this.status = status; this.code = code }
}

export function validateWorkerParams(action, params) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) throw new ControlError(400, 'bad_params', 'params must be an object')
  if (typeof params.job_id !== 'string' || !JOB_ID_RE.test(params.job_id)) throw new ControlError(400, 'bad_job_id', 'job_id is missing or invalid')
  if (action === 'worker_status' || action === 'worker_cancel') return
  if (typeof params.profile !== 'string' || !PROFILE_RE.test(params.profile)) throw new ControlError(400, 'bad_profile', 'profile is missing or invalid')
  if (typeof params.task !== 'string' || params.task.length < 1 || params.task.length > MAX_PROMPT_CHARS) throw new ControlError(400, 'bad_task', `task must be 1-${MAX_PROMPT_CHARS} characters`)
  if (params.dir !== undefined && params.dir !== null && (typeof params.dir !== 'string' || params.dir.length < 1 || params.dir.length > 512 || params.dir.includes('\0'))) {
    throw new ControlError(400, 'bad_dir', 'dir must be 1-512 characters')
  }
  if (!params.caller || typeof params.caller !== 'object' || Array.isArray(params.caller) || typeof params.caller.node !== 'string' || !NODE_RE.test(params.caller.node) || typeof params.caller.session !== 'string' || !params.caller.session || params.caller.session.length > 64) {
    throw new ControlError(400, 'bad_caller', 'caller {node, session} is missing or invalid')
  }
  if (!WORKER_TRUSTS.has(params.trust)) throw new ControlError(400, 'bad_trust', 'trust is invalid')
  if (!WORKER_APPROVED.has(params.approved)) throw new ControlError(400, 'bad_approved', 'approved is invalid')
  if (params.approval_ref !== undefined && params.approval_ref !== null && (typeof params.approval_ref !== 'string' || params.approval_ref.length > 128)) {
    throw new ControlError(400, 'bad_approval_ref', 'approval_ref is invalid')
  }
}

export function createControl({ now = Date.now, audit = defaultAudit, logger = () => {}, ttlMs = REQUEST_TTL_MS } = {}) {
  const requests = new Map()     // id -> request
  const pollers = new Map()      // node -> { resolve, timer }: the agentd parked on the long-poll

  function record(who, action, target, result) {
    try { audit.record({ who, action: `agentd.${action}`, target, result }) } catch (e) { logger('control', `audit failed: ${e.message}`) }
  }

  // Settle once: the phone's promise resolves, one audit entry is written.
  function finish(r, state, out = {}, auditResult = state) {
    if (r.settled) return
    r.settled = true
    const handed = r.state === 'delivered'       // the agentd took it from its poll before this settled
    r.state = state
    r.finished_at = now()
    clearTimeout(r.timer)
    record(r.who, r.action, r.target, auditResult)
    r.resolve({ state, ...(state === 'expired' ? { handed } : {}), ...out })    // expired + handed: the agentd may still be running it
  }

  function takeFor(node) {
    const t = now()
    const out = []
    for (const r of requests.values()) {
      if (r.node !== node || r.state !== 'pending') continue
      if (t >= r.expires) { finish(r, 'expired'); continue }
      r.state = 'delivered'
      out.push({ id: r.id, action: r.action, params: r.params, expires_in_ms: r.expires - t })
    }
    return out
  }

  function wake(node) {
    const p = pollers.get(node)
    if (!p) return
    pollers.delete(node)
    clearTimeout(p.timer)
    p.resolve(takeFor(node))
  }

  // Phone side. `target` is what the audit log shows (never the prompt).
  // Resolves { state: 'ok'|'error'|'denied'|'expired', result?, error?, handed? (expired only: the agentd had taken it) }; rejects ControlError when not queued.
  // `files` ([{ blob, name, size, type? }]) stays here: the agentd gets it one by one through fileOf while it holds the request.
  async function submit({ node, action, params = {}, who, target, online = true, files = null, ttlMs: ttl = ttlMs }) {
    sweep()
    if (!ACTIONS.includes(action)) throw new ControlError(400, 'bad_action', 'unknown action')
    if (action === 'worker_submit' || action === 'worker_status' || action === 'worker_cancel') validateWorkerParams(action, params)
    const refuse = (status, code, message, result) => {
      record(who, action, target, result)
      throw new ControlError(status, code, message)
    }
    if (!online) refuse(503, 'agentd_offline', `no agentd is online on "${node}"`, 'offline')
    let pending = 0
    for (const r of requests.values()) if (r.node === node && !r.settled) pending++
    if (pending >= MAX_PENDING_PER_NODE) refuse(429, 'too_many', 'too many requests waiting for this machine', 'rejected')
    const r = { id: crypto.randomBytes(8).toString('hex'), node, action, params, who, target, state: 'pending', created: now(), expires: now() + ttl, settled: false, ...(files ? { files } : {}) }
    const done = new Promise(resolve => { r.resolve = resolve })
    r.timer = setTimeout(() => finish(r, 'expired'), ttl)    // real time: a parked phone call never outlives the TTL
    r.timer.unref?.()
    requests.set(r.id, r)
    wake(node)
    return done
  }

  // agentd side: wait up to waitMs for requests for `node`. A newer poll from the same node replaces an older one.
  function poll(node, waitMs, signal) {
    sweep()
    const ready = takeFor(node)
    if (ready.length || waitMs <= 0) return Promise.resolve(ready)
    return new Promise(resolve => {
      const prev = pollers.get(node)
      if (prev) { clearTimeout(prev.timer); prev.resolve([]) }
      const entry = { resolve, timer: null }
      entry.timer = setTimeout(() => { if (pollers.get(node) === entry) pollers.delete(node); resolve([]) }, Math.min(waitMs, MAX_POLL_WAIT_MS))
      pollers.set(node, entry)
      signal?.addEventListener('abort', () => {
        if (pollers.get(node) === entry) { pollers.delete(node); clearTimeout(entry.timer); resolve([]) }
      }, { once: true })
    })
  }

  // agentd side: the outcome of a request it took. { ok: true, result } | { ok: false, denied?, code, message }
  function complete(node, id, body) {
    const r = requests.get(id)
    if (!r || r.node !== node) throw new ControlError(404, 'unknown_request', 'no such request for this machine')
    if (r.settled) throw new ControlError(409, 'already_done', `request is ${r.state}`)
    if (r.state !== 'delivered') throw new ControlError(409, 'not_delivered', 'request was not handed out')
    if (now() >= r.expires) { finish(r, 'expired'); throw new ControlError(409, 'expired', 'request expired before the result arrived') }
    if (body.ok === true) {
      finish(r, 'ok', { result: body.result ?? {} }, (r.action === 'start' || r.action === 'start_files') && typeof body.result?.id === 'string' ? `ok id=${body.result.id.slice(0, 16)}` : 'ok')
      return
    }
    const code = typeof body.code === 'string' ? body.code.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 40) || 'failed' : 'failed'
    const message = typeof body.message === 'string' ? body.message.slice(0, 300) : ''
    const state = body.denied === true ? 'denied' : 'error'
    finish(r, state, { error: { code, message } }, `${state}:${code}`)
  }

  // agentd side: attachment n of a request it holds, only until that request is settled or expired
  function fileOf(node, id, n) {
    const r = requests.get(id)
    if (!r || r.node !== node || r.settled || r.state !== 'delivered' || now() >= r.expires) return null
    return r.files?.[n] ?? null
  }

  function sweep() {
    const t = now()
    for (const [id, r] of requests) {
      if (!r.settled && t >= r.expires) finish(r, 'expired')
      if (r.settled && t - r.finished_at > KEEP_FINISHED_MS) requests.delete(id)
    }
  }

  function close() {
    for (const p of pollers.values()) { clearTimeout(p.timer); p.resolve([]) }
    pollers.clear()
    for (const r of requests.values()) if (!r.settled) finish(r, 'expired')
  }

  return { submit, poll, complete, fileOf, sweep, close, get pendingCount() { return [...requests.values()].filter(r => !r.settled).length } }
}

// ---- phone routes (public listener, hub/auth.js) ------------------------------------------------------
// handler({ req, res, url, phone, readJson }) is the contract of hub/auth.js; the hub's queue and the agentd
// presence come on the request (req.meshControl = { control, agentd: { online(node), list() } }, set by meshd), so
// the routes, registered once per process, work for every hub instance.

const errBody = e => ({ status: e.status, body: { error: e.code, message: e.message } })
function nodeParam(url) {
  const node = url.searchParams.get('node') ?? ''
  if (!NODE_RE.test(node)) throw new ControlError(400, 'bad_node', 'node is missing or invalid')
  return node
}
// the reply the phone gets for a settled request
function reply(out) {
  switch (out.state) {
    case 'ok': return { status: 200, body: { ok: true, ...out.result } }
    case 'denied': return { status: 403, body: { error: 'denied', message: out.error.message || 'refused by the machine' } }
    case 'error': return { status: 422, body: { error: out.error.code, message: out.error.message || 'the machine could not do that' } }
    default: return { status: 504, body: { error: 'agentd_timeout', message: 'the machine did not answer in time' } }
  }
}
async function run({ req, phone }, { node, action, params, target, ...more }) {
  const { control, agentd } = req.meshControl
  try {
    return reply(await control.submit({ node, action, params, who: phone.node, target, online: agentd.online(node), ...more }))
  } catch (e) {
    if (e instanceof ControlError) return errBody(e)
    throw e
  }
}
const bad = (code, message) => errBody(new ControlError(400, code, message))

let registered = false
export function registerControlRoutes() {
  if (registered) return
  registered = true
  registerPublicRoute('GET', '/v1/agentd/machines', ({ req }) => ({ status: 200, body: { machines: req.meshControl.agentd.list() } }))
  registerPublicRoute('GET', '/v1/agentd/balance', ({ req }) => ({ status: 200, body: { now: req.meshControl.balance.nowMs(), balances: req.meshControl.balance.list() } }))
  registerPublicRoute('GET', '/v1/agentd/dirs', ctx => {
    try { const node = nodeParam(ctx.url); return run(ctx, { node, action: 'list_dirs', target: node }) } catch (e) { if (e instanceof ControlError) return errBody(e); throw e }
  })
  // the folder picker: subdirectories of `path` (absent = the home directory), checked against the roots by the agentd
  registerPublicRoute('GET', '/v1/agentd/browse', ctx => {
    try {
      const node = nodeParam(ctx.url)
      const p = ctx.url.searchParams.get('path')
      if (p !== null && (p.length > 1024 || p.includes('\0'))) return bad('bad_path', 'path is invalid')
      return run(ctx, { node, action: 'browse', params: p ? { path: p } : {}, target: p ? `${node}:${p.slice(0, 200)}` : node })
    } catch (e) { if (e instanceof ControlError) return errBody(e); throw e }
  })
  // Read-only view of a session's working directory (lib/repoview.js on the machine): git status / diff, folder listing,
  // text file. `dir` must be a cwd a session of that node reported (knownDir), so the viewer stays on session folders; the
  // agentd then checks it against its roots and confines every `path` to it. Passkey session, no fresh assertion.
  const viewRoute = (route, action, withPath, pathRequired) => registerPublicRoute('GET', route, ctx => {
    try {
      const node = nodeParam(ctx.url)
      const dir = ctx.url.searchParams.get('dir') ?? ''
      if (!dir || dir.length > 1024 || dir.includes('\0')) return bad('bad_dir', 'dir is missing or invalid')
      const p = ctx.url.searchParams.get('path')
      if (withPath && p !== null && (p.length > 1024 || p.includes('\0'))) return bad('bad_path', 'path is invalid')
      if (pathRequired && !p) return bad('bad_path', 'path is missing')
      if (!ctx.req.meshControl.knownDir?.(node, dir)) return errBody(new ControlError(403, 'unknown_dir', 'that folder is not the working directory of a session on this machine'))
      const params = withPath && p ? { dir, path: p } : { dir }
      return run(ctx, { node, action, params, target: `${node}:${dir.slice(0, 200)}${withPath && p ? `|${p.slice(0, 200)}` : ''}` })
    } catch (e) { if (e instanceof ControlError) return errBody(e); throw e }
  })
  viewRoute('/v1/agentd/repo', 'repo_status', false, false)
  viewRoute('/v1/agentd/repo/diff', 'repo_diff', true, true)
  viewRoute('/v1/agentd/fs', 'fs_list', true, false)
  viewRoute('/v1/agentd/file', 'fs_read', true, true)
  registerPublicRoute('GET', '/v1/agentd/sessions', ctx => {
    try { const node = nodeParam(ctx.url); return run(ctx, { node, action: 'list_sessions', target: node }) } catch (e) { if (e instanceof ControlError) return errBody(e); throw e }
  })
  registerPublicRoute('POST', '/v1/agentd/start', async ctx => {
    const b = await ctx.readJson(32 * 1024)
    const { todos, logger, startFiles } = ctx.req.meshControl
    if (b.todo !== undefined && !todos.get(b.todo)) return bad('bad_todo', 'todo is invalid or unknown')
    const node = typeof b.node === 'string' ? b.node : ''
    if (!NODE_RE.test(node)) return bad('bad_node', 'node is missing or invalid')
    if (typeof b.dir !== 'string' || !b.dir || b.dir.length > 1024) return bad('bad_dir', 'dir is missing or invalid')
    if (b.prompt !== undefined && (typeof b.prompt !== 'string' || b.prompt.length > MAX_PROMPT_CHARS)) return bad('bad_prompt', `prompt must be text of at most ${MAX_PROMPT_CHARS} characters`)
    if (b.name !== undefined && (typeof b.name !== 'string' || !NAME_RE.test(b.name))) return bad('bad_name', 'name must be 1-64 letters, digits, space . _ -')
    if (b.mode !== undefined && b.mode !== 'headless' && b.mode !== 'window') return bad('bad_mode', 'mode must be headless or window')
    if (b.model !== undefined && (typeof b.model !== 'string' || !MODEL_RE.test(b.model))) return bad('bad_model', 'model must be a model name or alias such as opus, sonnet, claude-opus-5-5')
    if (b.effort !== undefined && !EFFORTS.has(b.effort)) return bad('bad_effort', 'effort must be low, medium, high, xhigh or max')
    const params = { dir: b.dir, ...(b.prompt ? { prompt: b.prompt } : {}), ...(b.name ? { name: b.name } : {}), ...(b.mode ? { mode: b.mode } : {}), ...(b.model ? { model: b.model } : {}), ...(b.effort ? { effort: b.effort } : {}) }
    const target = `${node}:${b.dir.slice(0, 200)}${b.model ? ` model=${b.model}` : ''}${b.effort ? ` effort=${b.effort}` : ''}`
    // Attachments go as an action of their own: an agentd that does not know it refuses, instead of starting without the files.
    let files = null
    if (b.files !== undefined && !(Array.isArray(b.files) && !b.files.length)) {
      const c = startFiles.check(ctx.phone.node, b.files)
      if (c.error) return errBody(new ControlError(c.status, c.error, c.message))
      files = c.files
    }
    const out = files
      ? await run(ctx, { node, action: 'start_files', params: { ...params, files: files.map(f => ({ name: f.name, size: f.size, ...(f.type ? { type: f.type } : {}) })) }, target: `${target} files=${files.length}`, files, ttlMs: START_FILES_TTL_MS })
      : await run(ctx, { node, action: 'start', params, target })
    if (files && out.body.ok) startFiles.done(files)      // a failed start keeps the uploads, so the phone can try again
    if (files && out.body.error === 'bad_action') out.body = { error: 'agentd_outdated', message: `mesh-agentd on ${node} is too old for attachments; update it there` }
    if (b.todo !== undefined && out.body.ok && typeof out.body.id === 'string' && out.body.id) {
      try { todos.addRun(b.todo, { node, id: out.body.id }) } catch (e) { logger('meshd', `todo run link failed: ${e.message}`) }
    }
    return out
  }, { fresh: true })
  // a message to a session the agentd started: runs `claude -p --resume`, or reaches the live interactive session
  // through the mesh. Same risk as a start (the session acts on it), so same freshness.
  registerPublicRoute('POST', '/v1/agentd/send', async ctx => {
    const b = await ctx.readJson(32 * 1024)
    const { todos, logger } = ctx.req.meshControl
    if (b.todo !== undefined && !todos.get(b.todo)) return bad('bad_todo', 'todo is invalid or unknown')
    const node = typeof b.node === 'string' ? b.node : ''
    if (!NODE_RE.test(node)) return bad('bad_node', 'node is missing or invalid')
    if (typeof b.id !== 'string' || !ID_RE.test(b.id)) return bad('bad_id', 'id is missing or invalid')
    if (typeof b.text !== 'string' || !b.text.trim() || b.text.length > MAX_PROMPT_CHARS) return bad('bad_prompt', `text must be 1-${MAX_PROMPT_CHARS} characters`)
    if (b.mode !== undefined && b.mode !== 'queue' && b.mode !== 'interrupt') return bad('bad_mode', 'mode must be queue or interrupt')
    const params = { id: b.id, text: b.text, ...(b.mode !== undefined ? { mode: b.mode } : {}) }
    const out = await run(ctx, { node, action: 'send', params, target: `${node}:${b.id}${b.mode === 'interrupt' ? ' mode=interrupt' : ''}` })
    if (b.todo !== undefined && out.body.ok) {
      try { todos.addRun(b.todo, { node, id: b.id }) } catch (e) { logger('meshd', `todo run link failed: ${e.message}`) }
    }
    return out
  }, { fresh: true })
  // branch a session into a new one on the same machine (same risk as a start/send: the new session acts on the text)
  registerPublicRoute('POST', '/v1/agentd/fork', async ctx => {
    const b = await ctx.readJson(32 * 1024)
    const node = typeof b.node === 'string' ? b.node : ''
    if (!NODE_RE.test(node)) return bad('bad_node', 'node is missing or invalid')
    if (typeof b.id !== 'string' || !ID_RE.test(b.id)) return bad('bad_id', 'id is missing or invalid')
    if (typeof b.text !== 'string' || !b.text.trim() || b.text.length > MAX_PROMPT_CHARS) return bad('bad_prompt', `text must be 1-${MAX_PROMPT_CHARS} characters`)
    if (b.name !== undefined && (typeof b.name !== 'string' || !NAME_RE.test(b.name))) return bad('bad_name', 'name must be 1-64 letters, digits, space . _ -')
    const params = { id: b.id, text: b.text, ...(b.name ? { name: b.name } : {}) }
    return run(ctx, { node, action: 'fork', params, target: `${node}:${b.id} fork` })
  }, { fresh: true })
  // the waiting messages of a session (a read, no fresh assertion)
  registerPublicRoute('GET', '/v1/agentd/queue', ctx => {
    try {
      const node = nodeParam(ctx.url)
      const id = ctx.url.searchParams.get('id') ?? ''
      if (!ID_RE.test(id)) return bad('bad_id', 'id is missing or invalid')
      return run(ctx, { node, action: 'queue_list', params: { id }, target: `${node}:${id}` })
    } catch (e) { if (e instanceof ControlError) return errBody(e); throw e }
  })
  // removes one queued message: only the queue changes, so no fresh assertion
  registerPublicRoute('POST', '/v1/agentd/queue/drop', async ctx => {
    const b = await ctx.readJson(32 * 1024)
    const node = typeof b.node === 'string' ? b.node : ''
    if (!NODE_RE.test(node)) return bad('bad_node', 'node is missing or invalid')
    if (typeof b.id !== 'string' || !ID_RE.test(b.id)) return bad('bad_id', 'id is missing or invalid')
    if (!Number.isInteger(b.index) || b.index < 0 || b.index > 4) return bad('bad_index', 'index must be an integer from 0 to 4')
    if (typeof b.text !== 'string' || !b.text.trim() || b.text.length > MAX_PROMPT_CHARS) return bad('bad_prompt', `text must be 1-${MAX_PROMPT_CHARS} characters`)
    return run(ctx, { node, action: 'queue_drop', params: { id: b.id, index: b.index, text: b.text }, target: `${node}:${b.id}:${b.index}` })
  })
  // runs one queued message now, cutting the current turn short: same freshness as send
  registerPublicRoute('POST', '/v1/agentd/queue/now', async ctx => {
    const b = await ctx.readJson(32 * 1024)
    const node = typeof b.node === 'string' ? b.node : ''
    if (!NODE_RE.test(node)) return bad('bad_node', 'node is missing or invalid')
    if (typeof b.id !== 'string' || !ID_RE.test(b.id)) return bad('bad_id', 'id is missing or invalid')
    if (!Number.isInteger(b.index) || b.index < 0 || b.index > 4) return bad('bad_index', 'index must be an integer from 0 to 4')
    if (typeof b.text !== 'string' || !b.text.trim() || b.text.length > MAX_PROMPT_CHARS) return bad('bad_prompt', `text must be 1-${MAX_PROMPT_CHARS} characters`)
    return run(ctx, { node, action: 'queue_now', params: { id: b.id, index: b.index, text: b.text }, target: `${node}:${b.id}:${b.index}` })
  }, { fresh: true })
  // a display name only: needs the passkey session, not a fresh assertion
  registerPublicRoute('POST', '/v1/agentd/rename', async ctx => {
    const b = await ctx.readJson(4096)
    const node = typeof b.node === 'string' ? b.node : ''
    if (!NODE_RE.test(node)) return bad('bad_node', 'node is missing or invalid')
    if (typeof b.id !== 'string' || !ID_RE.test(b.id)) return bad('bad_id', 'id is missing or invalid')
    if (typeof b.name !== 'string' || !NAME_RE.test(b.name)) return bad('bad_name', 'name must be 1-64 letters, digits, space . _ -')
    return run(ctx, { node, action: 'rename', params: { id: b.id, name: b.name }, target: `${node}:${b.id}` })
  })
  // model / effort of a session the agentd started (null or "" clears): applies to the next run, so no fresh assertion
  registerPublicRoute('POST', '/v1/agentd/configure', async ctx => {
    const b = await ctx.readJson(4096)
    const node = typeof b.node === 'string' ? b.node : ''
    if (!NODE_RE.test(node)) return bad('bad_node', 'node is missing or invalid')
    if (typeof b.id !== 'string' || !ID_RE.test(b.id)) return bad('bad_id', 'id is missing or invalid')
    const clear = v => v === null || v === ''
    if (b.model === undefined && b.effort === undefined) return bad('bad_params', 'model or effort is required')
    if (b.model !== undefined && !clear(b.model) && (typeof b.model !== 'string' || !MODEL_RE.test(b.model))) return bad('bad_model', 'model must be a model name or alias such as opus, sonnet, claude-opus-5-5')
    if (b.effort !== undefined && !clear(b.effort) && !EFFORTS.has(b.effort)) return bad('bad_effort', 'effort must be low, medium, high, xhigh or max')
    const params = { id: b.id, ...(b.model !== undefined ? { model: b.model } : {}), ...(b.effort !== undefined ? { effort: b.effort } : {}) }
    return run(ctx, { node, action: 'configure', params, target: `${node}:${b.id}${b.model ? ` model=${b.model}` : ''}${b.effort ? ` effort=${b.effort}` : ''}` })
  })
  registerPublicRoute('POST', '/v1/agentd/stop', async ctx => {
    const b = await ctx.readJson(4096)
    const node = typeof b.node === 'string' ? b.node : ''
    if (!NODE_RE.test(node)) return bad('bad_node', 'node is missing or invalid')
    if (typeof b.id !== 'string' || !ID_RE.test(b.id)) return bad('bad_id', 'id is missing or invalid')
    return run(ctx, { node, action: 'stop', params: { id: b.id }, target: `${node}:${b.id}` })
  }, { fresh: true })
  registerPublicRoute('POST', '/v1/agentd/stop-terminal', async ctx => {
    const b = await ctx.readJson(4096)
    const node = typeof b.node === 'string' ? b.node : ''
    if (!NODE_RE.test(node)) return bad('bad_node', 'node is missing or invalid')
    if (typeof b.claude_session !== 'string' || !UUID_RE.test(b.claude_session)) return bad('bad_request', 'claude_session must be a UUID')
    return run(ctx, { node, action: 'stop_terminal', params: { claude_session: b.claude_session }, target: `${node}:${b.claude_session}` })
  }, { fresh: true })
  // lifts the stop mark of a stopped session and never starts a process (the next send continues it): passkey session
  // with a fresh assertion like stop, audited as agentd.resume
  registerPublicRoute('POST', '/v1/agentd/resume', async ctx => {
    const b = await ctx.readJson(4096)
    const node = typeof b.node === 'string' ? b.node : ''
    if (!NODE_RE.test(node)) return bad('bad_node', 'node is missing or invalid')
    if (typeof b.id !== 'string' || !ID_RE.test(b.id)) return bad('bad_id', 'id is missing or invalid')
    return run(ctx, { node, action: 'resume', params: { id: b.id }, target: `${node}:${b.id}` })
  }, { fresh: true })
  // ends the current turn only, never starts anything, and the session stays resumable: passkey session, no fresh assertion
  registerPublicRoute('POST', '/v1/agentd/interrupt', async ctx => {
    const b = await ctx.readJson(4096)
    const node = typeof b.node === 'string' ? b.node : ''
    if (!NODE_RE.test(node)) return bad('bad_node', 'node is missing or invalid')
    if (typeof b.id !== 'string' || !ID_RE.test(b.id)) return bad('bad_id', 'id is missing or invalid')
    return run(ctx, { node, action: 'interrupt', params: { id: b.id }, target: `${node}:${b.id}` })
  })
  // The owner's away switch (lib/agentd.js away_set / away_status): the agentd creates or deletes ~/.claude/state/away on
  // its own machine. Passkey session only (no step-up), audited as agentd.away_set. The body has no path: the file is fixed.
  registerPublicRoute('GET', '/v1/agentd/away', ctx => {
    try { const node = nodeParam(ctx.url); return run(ctx, { node, action: 'away_status', target: node }) } catch (e) { if (e instanceof ControlError) return errBody(e); throw e }
  })
  registerPublicRoute('POST', '/v1/agentd/away', async ctx => {
    const b = await ctx.readJson(4096)
    const node = typeof b.node === 'string' ? b.node : ''
    if (!NODE_RE.test(node)) return bad('bad_node', 'node is missing or invalid')
    if (typeof b.on !== 'boolean') return bad('bad_on', 'on must be true or false')
    return run(ctx, { node, action: 'away_set', params: { on: b.on }, target: `${node}:${b.on ? 'on' : 'off'}` })
  })
  // The owner's night mode and perm-given switches (lib/agentd.js mode_set / mode_status): the agentd creates or deletes
  // ~/.claude/state/night and ~/.claude/state/perm-given on its own machine. Passkey session plus a fresh assertion for the
  // POST: giving agents permission to decide for the owner is a privileged step. Both audited as agentd.mode_status /
  // agentd.mode_set. The body has no path: the files are fixed (night implies perm given, both expire on the machine).
  registerPublicRoute('GET', '/v1/agentd/mode', ctx => {
    try { const node = nodeParam(ctx.url); return run(ctx, { node, action: 'mode_status', target: node }) } catch (e) { if (e instanceof ControlError) return errBody(e); throw e }
  })
  // A successful switch also tells every online session of the node (meshd announceOwnerMode).
  registerPublicRoute('POST', '/v1/agentd/mode', async ctx => {
    const b = await ctx.readJson(4096)
    const node = typeof b.node === 'string' ? b.node : ''
    if (!NODE_RE.test(node)) return bad('bad_node', 'node is missing or invalid')
    if (b.mode !== 'night' && b.mode !== 'perm') return bad('bad_mode', 'mode must be night or perm')
    if (typeof b.on !== 'boolean') return bad('bad_on', 'on must be true or false')
    const res = await run(ctx, { node, action: 'mode_set', params: { mode: b.mode, on: b.on }, target: `${node}:${b.mode}:${b.on ? 'on' : 'off'}` })
    if (res.status === 200) {
      try { ctx.req.meshControl.announceMode?.(node, b.mode, b.on) } catch { /* a failed announcement never fails the switch */ }
    }
    return res
  }, { fresh: true })
  // The PC night board (lib/agentd.js night_status / night_cancel): read board.json or cancel the pending shutdown and
  // close the board. Cancelling changes what the PC does, so POST requires a fresh passkey assertion and announces to
  // online sessions on that node when cancelled === true.
  registerPublicRoute('GET', '/v1/agentd/night', ctx => {
    try { const node = nodeParam(ctx.url); return run(ctx, { node, action: 'night_status', target: node }) } catch (e) { if (e instanceof ControlError) return errBody(e); throw e }
  })
  registerPublicRoute('POST', '/v1/agentd/night/cancel', async ctx => {
    const b = await ctx.readJson(4096)
    const node = typeof b.node === 'string' ? b.node : ''
    if (!NODE_RE.test(node)) return bad('bad_node', 'node is missing or invalid')
    const res = await run(ctx, { node, action: 'night_cancel', target: node })
    if (res.status === 200 && res.body?.cancelled === true) {
      try { ctx.req.meshControl.announceMode?.(node, 'night_cancel') } catch { /* a failed announcement never fails the cancel */ }
    }
    return res
  }, { fresh: true })
}
registerControlRoutes()
