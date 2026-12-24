// Headless worker runner (mesh worker lane): profile parsing/validation, isolated claude -p invocation,
// output bounding/redaction, audit logging, 7-day pruning, restart recovery, and hub result reporting.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { TRUST_LEVELS, meshHome } from './util.js'
import { redact } from './transcript.js'
import {
  realDir, pathKey, childEnv, resolveClaudeCommand, cmdShimLine,
  MODEL_RE, TOOL_RE, pidAlive, MAX_PROMPT_CHARS, STOP_GRACE_MS, loadConfig,
} from './agentd.js'

export const PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/
export const JOB_ID_RE = /^wj_[a-f0-9]{16}$/
export const WORKER_PERMISSION_MODES = new Set(['default', 'acceptEdits', 'plan', 'dontAsk', 'auto'])
export const READ_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS', 'NotebookRead'])
export const DISALLOWED_TOOLS = [
  'mcp__mesh__worker_submit',
  'mcp__mesh__worker_status',
  'mcp__mesh__worker_wait',
  'mcp__mesh__worker_cancel',
  'mcp__mesh__mesh_send',
  'mcp__mesh__mesh_reply',
  'mcp__mesh__ask_post',
  'mcp__mesh__info_post',
  'mcp__mesh__report_post',
  'mcp__mesh__config_propose',
]
export const MAX_WORKER_RESULT_CHARS = 8192
export const KEEP_WORKER_MS = 7 * 86_400_000
const MAX_RUN_OUTPUT = 4 * 1024 * 1024
const RATE_WINDOW_MS = 3600_000
const REPORT_MIN_BACKOFF_MS = 5000
const REPORT_MAX_BACKOFF_MS = 300_000
const TERMINAL_STATUSES = new Set(['done', 'failed', 'cancelled', 'rejected', 'timeout'])

const deny = (code, message) => ({ ok: false, denied: true, code, message })
const fail = (code, message) => ({ ok: false, code, message })
const sleep = ms => new Promise(r => setTimeout(r, ms))
const isPlain = v => v !== null && typeof v === 'object' && !Array.isArray(v)

function expandHome(p) {
  if (p === '~') return os.homedir()
  if (p.startsWith('~/')) return os.homedir() + p.slice(1)
  return p
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

function writeJson(file, value) {
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 })
  fs.renameSync(tmp, file)
}

function writeIfChanged(file, text) {
  try { if (fs.readFileSync(file, 'utf8') === text) return } catch { /* missing */ }
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, text, { mode: 0o600 })
  fs.renameSync(tmp, file)
}

function intInRange(v, min, max, fallback, name, id, problems) {
  if (v === undefined) return fallback
  if (Number.isInteger(v) && v >= min && v <= max) return v
  problems.push(`worker_profiles.${id}: ${name} ignored (must be an integer ${min}..${max})`)
  return fallback
}

// Parse and validate `cfgObject.worker_profiles`. Bad profiles or fields are dropped and recorded in `problems`.
// `bypassPermissions` is NEVER accepted. Read-only iff permission_mode === 'plan' or dontAsk with non-empty READ_TOOLS only.
export function parseProfiles(cfgObject) {
  const profiles = {}
  const problems = []
  const rawMap = cfgObject?.worker_profiles
  if (rawMap === undefined) return { profiles, problems }
  if (!isPlain(rawMap)) {
    problems.push('worker_profiles: not a JSON object')
    return { profiles, problems }
  }
  for (const [id, raw] of Object.entries(rawMap)) {
    if (!PROFILE_ID_RE.test(id)) {
      problems.push(`worker_profiles: "${String(id).slice(0, 40)}" is not a valid profile id`)
      continue
    }
    if (!isPlain(raw)) {
      problems.push(`worker_profiles.${id}: entry is not an object`)
      continue
    }
    if (typeof raw.root !== 'string' || !raw.root || raw.root === '*' || raw.root.includes('\0') || raw.root.length > 1024 || !path.isAbsolute(raw.root)) {
      problems.push(`worker_profiles.${id}: root must be an absolute path (not "*")`)
      continue
    }
    if (raw.permission_mode === 'bypassPermissions') {
      problems.push(`worker_profiles.${id}: permission_mode "bypassPermissions" is never allowed`)
      continue
    }
    if (typeof raw.permission_mode !== 'string' || !WORKER_PERMISSION_MODES.has(raw.permission_mode)) {
      problems.push(`worker_profiles.${id}: permission_mode is required (${[...WORKER_PERMISSION_MODES].join(', ')})`)
      continue
    }
    if (typeof raw.model !== 'string' || !MODEL_RE.test(raw.model)) {
      problems.push(`worker_profiles.${id}: model is required and must match MODEL_RE`)
      continue
    }
    const max_turns = intInRange(raw.max_turns, 1, 100, 20, 'max_turns', id, problems)
    const timeout_s = intInRange(raw.timeout_s, 30, 3600, 600, 'timeout_s', id, problems)
    const max_concurrent = intInRange(raw.max_concurrent, 1, 10, 2, 'max_concurrent', id, problems)
    const rate_per_hour = intInRange(raw.rate_per_hour, 1, 1000, 20, 'rate_per_hour', id, problems)

    let allowed_tools
    if (raw.allowed_tools !== undefined) {
      if (!Array.isArray(raw.allowed_tools)) {
        problems.push(`worker_profiles.${id}: allowed_tools ignored (not a list)`)
      } else {
        const tools = raw.allowed_tools.filter(t => typeof t === 'string' && TOOL_RE.test(t))
        if (tools.length !== raw.allowed_tools.length) problems.push(`worker_profiles.${id}: some allowed_tools ignored`)
        if (tools.length) allowed_tools = tools
      }
    }

    const dirs = []
    if (raw.dirs !== undefined) {
      if (!Array.isArray(raw.dirs)) {
        problems.push(`worker_profiles.${id}: dirs ignored (not a list)`)
      } else {
        for (let i = 0; i < raw.dirs.length; i++) {
          if (i >= 20) {
            problems.push(`worker_profiles.${id}: dirs entry ignored (more than 20 entries)`)
            break
          }
          const entry = raw.dirs[i]
          if (typeof entry !== 'string' || entry.length < 1 || entry.length > 1024 || entry.includes('\0') || entry === '*') {
            problems.push(`worker_profiles.${id}: dirs entry ignored (must be an absolute path, not "*")`)
            continue
          }
          const expanded = expandHome(entry)
          if (!path.isAbsolute(expanded)) {
            problems.push(`worker_profiles.${id}: dirs entry ignored (must be an absolute path, not "*")`)
            continue
          }
          dirs.push(expanded)
        }
      }
    }

    const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim().slice(0, 80) : null
    const readOnly = raw.permission_mode === 'plan' || (
      raw.permission_mode === 'dontAsk' &&
      Array.isArray(allowed_tools) &&
      allowed_tools.length > 0 &&
      allowed_tools.every(t => READ_TOOLS.has(t))
    )

    profiles[id] = {
      id,
      root: raw.root,
      dirs,
      permission_mode: raw.permission_mode,
      model: raw.model,
      max_turns,
      timeout_s,
      max_concurrent,
      rate_per_hour,
      ...(allowed_tools ? { allowed_tools } : {}),
      label,
      write: !readOnly,
    }
  }
  return { profiles, problems }
}

// Assert that no element of argv (array or shimmed command string) contains bypass flags.
export function assertSafeArgv(argv) {
  const list = Array.isArray(argv) ? argv : [argv]
  for (const a of list) {
    const s = String(a ?? '')
    if (s.includes('bypassPermissions') || s.includes('--dangerously-skip-permissions')) {
      throw new Error('argv_refused')
    }
  }
}

// Pure argv builder for headless worker runs. Throws if bypassPermissions or --dangerously-skip-permissions appears.
export function buildArgv(profile, jobCtx = {}) {
  const mcpConfigPath = jobCtx.mcpConfigPath
  if (typeof mcpConfigPath !== 'string' || !mcpConfigPath) throw new Error('mcpConfigPath is required')
  const sessionId = jobCtx.sessionId ?? crypto.randomUUID()
  const extraDisallowed = Array.isArray(profile.disallowed_tools) ? profile.disallowed_tools.filter(t => typeof t === 'string' && t) : []
  const disallowed = [...new Set([...extraDisallowed, ...DISALLOWED_TOOLS])]
  const args = [
    '-p',
    '--output-format', 'json',
    '--permission-mode', profile.permission_mode,
    '--model', profile.model,
    '--max-turns', String(profile.max_turns),
    '--strict-mcp-config',
    '--mcp-config', mcpConfigPath,
    '--disallowedTools', disallowed.join(','),
  ]
  if (profile.allowed_tools?.length) {
    args.push('--allowedTools', profile.allowed_tools.join(','))
  }
  args.push('--session-id', sessionId)
  if (args.includes('bypassPermissions') || args.includes('--dangerously-skip-permissions')) {
    throw new Error('refusing to build worker argv with bypassPermissions or --dangerously-skip-permissions')
  }
  return args
}

// Bound result text + truncation note to maxChars on a UTF-16 code point boundary (never split a surrogate pair).
export function boundResult(text, logPath, maxChars = MAX_WORKER_RESULT_CHARS) {
  const s = String(text ?? '')
  if (s.length <= maxChars) return s
  const note = logPath ? `\n[truncated, full log: ${logPath}]` : '\n[truncated]'
  if (note.length > maxChars) return note.slice(0, maxChars)
  let end = maxChars - note.length
  if (end > 0) {
    const code = s.charCodeAt(end - 1)
    if (code >= 0xd800 && code <= 0xdbff) end -= 1
  }
  return s.slice(0, end) + note
}

// Prune worker records (wj_*) older than 7 days in <home>/worker.
export function pruneWorkerRecords(home, { now = Date.now } = {}) {
  const dir = path.join(home, 'worker')
  let names = []
  try { names = fs.readdirSync(dir) } catch { return 0 }
  const t = now()
  let n = 0
  const expiredIds = new Set()
  for (const f of names) {
    if (!f.startsWith('wj_')) continue
    const p = path.join(dir, f)
    let st
    try { st = fs.lstatSync(p) } catch { continue }
    if (!st.isFile()) continue
    let expired = t - st.mtimeMs >= KEEP_WORKER_MS
    const jm = /^(wj_[a-f0-9]{16})\.json$/.exec(f)
    if (!expired && jm) {
      const rec = readJson(p)
      if (rec && rec.ended_at != null && t - rec.ended_at >= KEEP_WORKER_MS) expired = true
    }
    if (expired) {
      if (jm) expiredIds.add(jm[1])
      try { fs.unlinkSync(p); n++ } catch { /* gone or busy */ }
    }
  }
  for (const id of expiredIds) {
    const lp = path.join(dir, `${id}.log`)
    try {
      if (fs.lstatSync(lp).isFile()) { fs.unlinkSync(lp); n++ }
    } catch { /* gone */ }
  }
  return n
}

export function createWorkerRunner({
  home = path.join(meshHome(), 'agentd'),
  loadConfigImpl = loadConfig,
  env = process.env,
  now = Date.now,
  spawn: spawnOpt,
  spawnImpl = spawnOpt ?? spawn,
  execFile: execFileOpt,
  execFileImpl = execFileOpt ?? execFile,
  kill: killOpt,
  killImpl = killOpt ?? ((pid, sig) => process.kill(pid, sig)),
  alive = pidAlive,
  platform = process.platform,
  stopGraceMs = STOP_GRACE_MS,
  logger = () => {},
  report = null,
  node = os.hostname(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  backoffTimer = setTimer,
  clearTimer = t => clearTimeout(t),
} = {}) {
  const workerDir = path.join(home, 'worker')
  fs.mkdirSync(workerDir, { recursive: true })
  const mcpConfigPath = path.join(workerDir, 'empty-mcp.json')
  const auditPath = path.join(workerDir, 'audit.log')

  let nodeName = node
  let closing = false
  const live = new Map()             // job_id -> { child, pid, timer, cancelling, timedOut, profileId, resolveDone, donePromise }
  const rateHits = new Map()         // `${node}/${session}|${profile}` -> number[]
  const reportQueue = new Map()      // job_id -> { failures, timer, inFlight }

  const jobFile = id => path.join(workerDir, `${id}.json`)
  const logFile = id => path.join(workerDir, `${id}.log`)
  const readJob = id => {
    const rec = readJson(jobFile(id))
    return rec && rec.job_id === id ? rec : null
  }
  const writeJob = rec => writeJson(jobFile(rec.job_id), rec)

  function appendAudit(rec) {
    const line = {
      ts: rec.ended_at ?? now(),
      job_id: rec.job_id,
      caller: `${rec.caller?.node ?? ''}/${rec.caller?.session ?? ''}`,
      target: nodeName,
      profile: rec.profile?.id ?? rec.profile,
      prompt_sha256: rec.prompt_sha256,
      approval: rec.approval_ref ? `${rec.approval}:${rec.approval_ref}` : rec.approval,
      started_at: rec.started_at,
      ended_at: rec.ended_at,
      status: rec.status,
      exit: rec.exit ?? null,
    }
    try {
      fs.appendFileSync(auditPath, JSON.stringify(line) + '\n', { mode: 0o600 })
    } catch (e) {
      logger(`worker ${rec.job_id}: failed to write audit log: ${e.message}`)
    }
    logger(`worker ${rec.job_id} (${line.profile}) ended: status=${line.status} exit=${line.exit}`)
  }

  function enqueueReport(jobId) {
    if (!reportQueue.has(jobId)) reportQueue.set(jobId, { failures: 0, timer: null, inFlight: false })
  }

  async function deliverReport(jobId) {
    const entry = reportQueue.get(jobId)
    if (!entry || entry.inFlight || closing || !report) return
    const rec = readJob(jobId)
    if (!rec || rec.reported !== false || !TERMINAL_STATUSES.has(rec.status)) {
      if (entry.timer) { clearTimer(entry.timer); entry.timer = null }
      reportQueue.delete(jobId)
      return
    }
    entry.inFlight = true
    const payload = {
      job_id: rec.job_id,
      status: rec.status,
      exit: rec.exit ?? null,
      started_at: rec.started_at,
      ended_at: rec.ended_at,
      result: rec.result ?? '',
      log_path: rec.log_path ?? null,
      ...(rec.dir ? { dir: rec.dir } : {}),
      ...(rec.error ? { error: rec.error } : {}),
    }
    try {
      const res = await report(payload)
      if (res === false) return
      const fresh = readJob(jobId) ?? rec
      fresh.reported = true
      writeJob(fresh)
      if (entry.timer) { clearTimer(entry.timer); entry.timer = null }
      reportQueue.delete(jobId)
    } catch (e) {
      if (e?.status === 404 || e?.status === 409) {
        const fresh = readJob(jobId) ?? rec
        fresh.reported = true
        writeJob(fresh)
        if (entry.timer) { clearTimer(entry.timer); entry.timer = null }
        reportQueue.delete(jobId)
        logger(`worker ${jobId}: hub returned ${e.status}, stopping report retries`)
        return
      }
      entry.failures += 1
      const delay = Math.min(REPORT_MAX_BACKOFF_MS, REPORT_MIN_BACKOFF_MS * 2 ** (entry.failures - 1))
      logger(`worker ${jobId}: report failed (${e?.message ?? e}); retrying in ${Math.round(delay / 1000)}s`)
      if (!closing && !entry.timer) {
        entry.timer = backoffTimer(() => {
          entry.timer = null
          if (!closing) deliverReport(jobId)
        }, delay)
        entry.timer.unref?.()
      }
    } finally {
      entry.inFlight = false
    }
  }

  function flushReports() {
    if (closing || !report) return []
    const pending = []
    for (const [jobId, entry] of reportQueue) {
      if (entry.timer) { clearTimer(entry.timer); entry.timer = null }
      entry.failures = 0
      pending.push(deliverReport(jobId))
    }
    return pending
  }

  async function killTree(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return
    if (platform === 'win32') {
      await new Promise(resolve => execFileImpl('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve()))
      return
    }
    const signalOne = sig => {
      try { killImpl(-pid, sig); return true } catch { /* no process group or gone */ }
      try { killImpl(pid, sig); return true } catch { return false }
    }
    if (!signalOne('SIGTERM')) return
    const until = Date.now() + stopGraceMs
    while (alive(pid) && Date.now() < until) await sleep(100)
    if (alive(pid)) signalOne('SIGKILL')
  }

  function runningCount(profileId) {
    let n = 0
    for (const l of live.values()) if (l.profileId === profileId) n++
    return n
  }

  function checkAndRecordRate(caller, profileId, limit, at) {
    const key = `${caller.node}/${caller.session}|${profileId}`
    const cutoff = at - RATE_WINDOW_MS
    const list = (rateHits.get(key) ?? []).filter(t => t > cutoff)
    rateHits.set(key, list)
    if (list.length >= limit) return false
    return true
  }

  function addRateHit(caller, profileId, at) {
    const key = `${caller.node}/${caller.session}|${profileId}`
    const cutoff = at - RATE_WINDOW_MS
    const list = (rateHits.get(key) ?? []).filter(t => t > cutoff)
    list.push(at)
    rateHits.set(key, list)
  }

  // Startup: prune >7d records, fail stale running records, rebuild counters, queue unreported terminal records.
  function init() {
    pruneWorkerRecords(home, { now })
    let names = []
    try { names = fs.readdirSync(workerDir) } catch { return }
    const cutoff = now() - RATE_WINDOW_MS
    for (const f of names) {
      const m = /^(wj_[a-f0-9]{16})\.json$/.exec(f)
      if (!m) continue
      const rec = readJob(m[1])
      if (!rec) continue
      if (Number.isFinite(rec.started_at) && rec.started_at > cutoff && rec.caller?.node && rec.caller?.session && rec.profile?.id) {
        addRateHit(rec.caller, rec.profile.id, rec.started_at)
      }
      if (rec.status === 'running') {
        rec.status = 'failed'
        rec.error = 'agentd_restarted'
        rec.pid = null
        rec.ended_at = now()
        rec.reported = false
        writeJob(rec)
        appendAudit(rec)
      }
      if (TERMINAL_STATUSES.has(rec.status) && rec.reported === false) {
        enqueueReport(rec.job_id)
      }
    }
    if (report && reportQueue.size > 0) {
      setImmediate(() => { if (!closing) flushReports() })
    }
  }
  init()

  function statusFields(rec, { includeProfile = false } = {}) {
    return {
      status: rec.status,
      ...(includeProfile ? { job_id: rec.job_id, profile: rec.profile } : {}),
      ...(rec.dir ? { dir: rec.dir } : {}),
      started_at: rec.started_at,
      ...(rec.ended_at != null ? { ended_at: rec.ended_at } : {}),
      ...(rec.exit !== undefined && rec.exit !== null ? { exit: rec.exit } : {}),
      ...(rec.log_path ? { log_path: rec.log_path } : {}),
      ...(rec.error ? { error: rec.error } : {}),
      ...(includeProfile && rec.approval ? { approval: rec.approval } : {}),
    }
  }

  function finishJob(rec, l, { code = 1, signal = null, out = '', errText = '', over = false, err = null }) {
    if (l.finished) return
    l.finished = true
    if (l.timer) { clearTimer(l.timer); l.timer = null }
    live.delete(rec.job_id)

    const lp = logFile(rec.job_id)
    const combined = out + (errText ? (out && !out.endsWith('\n') ? '\n' : '') + errText : '') + (over ? '\n[output truncated at 4 MiB]\n' : '')
    const redactedLog = redact(combined)
    try { fs.writeFileSync(lp, redactedLog, { mode: 0o600 }) } catch (e) { logger(`worker ${rec.job_id}: could not write log: ${e.message}`) }

    let json = null
    if (!over) {
      const lastLine = out.trim().split('\n').filter(Boolean).pop() ?? ''
      try { json = JSON.parse(lastLine) } catch { json = null }
    }

    const endedAt = now()
    let status, result = '', error
    if (l.cancelling) {
      status = 'cancelled'
    } else if (l.timedOut) {
      status = 'timeout'
      error = 'worker timed out'
    } else {
      if (typeof json?.result === 'string') result = boundResult(redact(json.result), lp)
      const ok = code === 0 && (!json || json.is_error !== true)
      if (ok) {
        status = 'done'
      } else {
        status = 'failed'
        const rawWhy = err?.message ?? (typeof json?.result === 'string' ? json.result : '') ?? ''
        error = redact(String(rawWhy || errText || `claude exited with ${signal ?? code}`)).replace(/\s+/g, ' ').trim().slice(0, 300)
      }
    }

    const updated = {
      ...rec,
      pid: null,
      status,
      ended_at: endedAt,
      exit: code ?? null,
      log_path: lp,
      result,
      ...(error ? { error } : {}),
      reported: false,
    }
    writeJob(updated)
    appendAudit(updated)
    l.resolveDone(updated)
    enqueueReport(updated.job_id)
    if (!closing && report) deliverReport(updated.job_id)
  }

  async function submit(params = {}, ctx = {}) {
    if (closing) return fail('shutting_down', 'agentd is shutting down')
    if (ctx.deadline !== undefined && now() > ctx.deadline) return fail('expired', 'the request was too old to run')
    const { job_id, profile: profileId, task, caller, trust, approval_ref } = params
    if (typeof job_id !== 'string' || !JOB_ID_RE.test(job_id)) return fail('bad_job_id', 'job_id is not valid')

    const existing = readJob(job_id)
    if (existing) return { ok: true, result: statusFields(existing, { includeProfile: true }) }

    if (typeof profileId !== 'string' || !PROFILE_ID_RE.test(profileId)) return fail('unknown_profile', 'unknown worker profile')
    if (typeof task !== 'string' || task.length < 1 || task.length > MAX_PROMPT_CHARS) return fail('bad_task', 'task is not valid')
    if (!caller || typeof caller !== 'object' || typeof caller.node !== 'string' || !caller.node || typeof caller.session !== 'string' || !caller.session) {
      return fail('bad_caller', 'caller is not valid')
    }
    if (!TRUST_LEVELS.includes(trust)) return fail('bad_trust', 'trust is not valid')
    const approved = params.approved ?? null
    if (approved !== null && approved !== 'auto' && approved !== 'grant' && approved !== 'ask') {
      return deny('approval_invalid', 'invalid approval value')
    }

    const cfg = loadConfigImpl()
    const { profiles } = parseProfiles(cfg)
    const prof = profiles[profileId]
    if (!prof) return fail('unknown_profile', `unknown worker profile: ${profileId}`)

    let realRoot
    try { realRoot = realDir(prof.root) } catch { return fail('profile_unavailable', `profile "${profileId}" directory is unavailable`) }

    let realDirPath = null
    if (params.dir !== undefined) {
      if (typeof params.dir !== 'string' || params.dir.length < 1 || params.dir.length > 512 || params.dir.includes('\0')) {
        return fail('bad_dir', 'dir must be 1-512 characters')
      }
      const expanded = expandHome(params.dir)
      if (!path.isAbsolute(expanded)) return fail('bad_dir', 'dir is not valid')
      try { realDirPath = realDir(expanded) } catch { return fail('dir_unavailable', 'dir does not exist or is not a directory') }
      const bases = []
      for (const base of [prof.root, ...prof.dirs]) {
        try { bases.push(realDir(base)) } catch { /* missing base allows nothing */ }
      }
      const keyOf = p => (platform === 'win32' ? p.toLowerCase() : p)
      const target = keyOf(realDirPath)
      const allowed = bases.some(base => {
        const rel = path.relative(keyOf(base), target)
        return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel))
      })
      if (!allowed) return deny('dir_not_allowed', 'dir is outside the profile directories')
    }

    const profileInfo = {
      id: prof.id,
      label: prof.label,
      root: realRoot,
      permission_mode: prof.permission_mode,
      write: prof.write,
      model: prof.model,
      max_turns: prof.max_turns,
      timeout_s: prof.timeout_s,
    }

    if (trust === 'read-only') return deny('trust_read_only', 'a read-only node can never start a worker')

    let effectiveApproval = approved
    if (effectiveApproval === null) {
      if (!prof.write && trust === 'auto') effectiveApproval = 'auto'
      else return { ok: true, result: { status: 'pending_approval', profile: profileInfo } }
    } else if (effectiveApproval === 'auto') {
      if (prof.write || trust !== 'auto') return deny('approval_invalid', 'auto approval is only allowed for read-only profiles with auto trust')
    }

    if (runningCount(prof.id) >= prof.max_concurrent) {
      return fail('busy', `profile "${prof.id}" is at max_concurrent (${prof.max_concurrent})`)
    }
    const t = now()
    if (!checkAndRecordRate(caller, prof.id, prof.rate_per_hour, t)) {
      return fail('rate_limited', `rate limit (${prof.rate_per_hour}/hour) exceeded`)
    }

    writeIfChanged(mcpConfigPath, JSON.stringify({ mcpServers: {} }) + '\n')
    const claudeSession = crypto.randomUUID()
    const args = buildArgv(prof, { mcpConfigPath, sessionId: claudeSession })
    const cmd = resolveClaudeCommand(cfg.claude_bin || 'claude', { env, platform })
    const full = [...cmd.prefix, ...args]

    addRateHit(caller, prof.id, t)
    const promptSha = crypto.createHash('sha256').update(task, 'utf8').digest('hex')
    const rec = {
      job_id,
      profile: profileInfo,
      ...(realDirPath !== null ? { dir: realDirPath } : {}),
      caller: { node: caller.node, session: caller.session },
      trust,
      approval: effectiveApproval,
      ...(typeof approval_ref === 'string' && approval_ref ? { approval_ref: approval_ref.slice(0, 128) } : {}),
      claude_session: claudeSession,
      pid: null,
      status: 'running',
      created_at: t,
      started_at: t,
      prompt_sha256: promptSha,
      reported: false,
    }
    writeJob(rec)

    let resolveDone
    const donePromise = new Promise(r => { resolveDone = r })
    const l = { child: null, pid: null, timer: null, cancelling: false, timedOut: false, finished: false, profileId: prof.id, resolveDone, donePromise }
    live.set(job_id, l)

    const spawnOpts = {
      cwd: realDirPath ?? realRoot,
      env: { ...childEnv(env), MESH_WORKER_JOB: job_id },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      ...(platform !== 'win32' ? { detached: true } : {}),
    }

    let child
    try {
      if (cmd.shell) {
        const shimmed = cmdShimLine(cmd.command, full)
        assertSafeArgv([cmd.command, ...full, shimmed])
        child = spawnImpl(shimmed, [], { ...spawnOpts, shell: true })
      } else {
        assertSafeArgv([cmd.command, ...full])
        child = spawnImpl(cmd.command, full, spawnOpts)
      }
    } catch (e) {
      finishJob(rec, l, { code: 127, err: e })
      return { ok: true, result: { status: 'running', job_id, profile: profileInfo, started_at: t, approval: effectiveApproval } }
    }

    l.child = child
    l.pid = child.pid ?? null
    rec.pid = l.pid
    writeJob(rec)

    let out = '', errText = '', totalBytes = 0, over = false
    child.stdout?.on('data', d => {
      const s = String(d)
      if (totalBytes < MAX_RUN_OUTPUT) {
        const room = MAX_RUN_OUTPUT - totalBytes
        if (s.length <= room) { out += s; totalBytes += s.length }
        else { out += s.slice(0, room); totalBytes = MAX_RUN_OUTPUT; over = true }
      } else over = true
    })
    child.stderr?.on('data', d => {
      const s = String(d)
      if (totalBytes < MAX_RUN_OUTPUT) {
        const room = MAX_RUN_OUTPUT - totalBytes
        if (s.length <= room) { errText += s; totalBytes += s.length }
        else { errText += s.slice(0, room); totalBytes = MAX_RUN_OUTPUT; over = true }
      } else over = true
    })
    child.stdin?.on('error', () => {})
    child.stdin?.end(task)

    l.timer = setTimer(() => {
      l.timer = null
      if (l.finished || l.cancelling) return
      l.timedOut = true
      if (l.pid) killTree(l.pid)
    }, prof.timeout_s * 1000)
    l.timer.unref?.()

    child.once('error', e => finishJob(rec, l, { code: 127, out, errText, over, err: e }))
    child.once('close', (code, signal) => finishJob(rec, l, { code, signal, out, errText, over }))

    return { ok: true, result: { status: 'running', job_id, profile: profileInfo, started_at: t, approval: effectiveApproval } }
  }

  function status({ job_id } = {}) {
    if (typeof job_id !== 'string' || !JOB_ID_RE.test(job_id)) return fail('unknown_job', 'unknown job')
    const rec = readJob(job_id)
    if (!rec) return fail('unknown_job', 'unknown job')
    return { ok: true, result: statusFields(rec) }
  }

  async function cancel({ job_id } = {}, ctx = {}) {
    if (ctx.deadline !== undefined && now() > ctx.deadline) return fail('expired', 'the request was too old to run')
    if (typeof job_id !== 'string' || !JOB_ID_RE.test(job_id)) return fail('unknown_job', 'unknown job')
    const rec = readJob(job_id)
    if (!rec) return fail('unknown_job', 'unknown job')
    if (TERMINAL_STATUSES.has(rec.status)) return { ok: true, result: statusFields(rec, { includeProfile: true }) }

    const l = live.get(job_id)
    if (!l) return { ok: true, result: statusFields(rec, { includeProfile: true }) }

    l.cancelling = true
    if (l.timer) { clearTimer(l.timer); l.timer = null }
    if (l.pid) await killTree(l.pid)
    if (!l.finished) {
      await Promise.race([l.donePromise, sleep(250)])
    }
    if (!l.finished) {
      finishJob(rec, l, { code: null, signal: 'SIGTERM' })
    }
    const updated = readJob(job_id) ?? rec
    return { ok: true, result: statusFields(updated, { includeProfile: true }) }
  }

  async function shutdown() {
    closing = true
    for (const entry of reportQueue.values()) {
      if (entry.timer) { clearTimer(entry.timer); entry.timer = null }
    }
    for (const l of live.values()) {
      if (l.timer) { clearTimer(l.timer); l.timer = null }
      if (l.pid) await killTree(l.pid)
    }
  }

  return {
    submit,
    status,
    cancel,
    flushReports,
    shutdown,
    activeCount: () => live.size,
    setNode(name) { if (typeof name === 'string' && name) nodeName = name },
    get home() { return home },
    get workerDir() { return workerDir },
  }
}
