// Local start: `mesh start` hands a `start` to the agentd on the same machine without the hub and without a passkey.
//
// Channel: a file-drop spool, <agentd home>/local. The CLI writes <id>.req.json, the daemon claims it, runs it through
// agent.handle('start', ...) (so every check of the hub path applies: allowed roots, name / mode / model allow-lists,
// prompt length, session limit) and writes <id>.res.json. Why not a named pipe: a pipe made by node gets a default
// ACL that other users can read and node cannot set another; a directory with an owner-only ACL (Windows) or mode 0700
// (POSIX) is portable and testable. Both sides refuse to use the directory unless that permission check passes.
// The channel is start-only. Docs: docs/MOBILE.md, "Local start".
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { pidAlive } from './agentd.js'
import { pidFile, readPidFile } from './agentd-ensure.js'

export const REQ_RE = /^([a-f0-9]{32})\.req\.json$/
export const MAX_REQ_BYTES = 64 * 1024
export const REQ_TTL_MS = 30_000
export const PARAM_KEYS = new Set(['dir', 'name', 'prompt', 'mode', 'model', 'effort'])
export const RES_GC_MS = 5 * 60_000
export const REQ_GC_MS = 2 * 60_000
const OWNER_CACHE_MS = 60_000
const CHECK_CACHE_MS = 3000

const SID_USER_FREE = new Set(['S-1-5-18', 'S-1-5-32-544', 'S-1-3-0', 'S-1-3-4'])       // SYSTEM, Administrators, creator owner, owner rights
const ALIASES = { SY: 'S-1-5-18', BA: 'S-1-5-32-544', CO: 'S-1-3-0', OW: 'S-1-3-4' }
const OWNER_OK = new Set(['S-1-5-18', 'S-1-5-32-544'])

export const spoolDir = home => path.join(home, 'local')

// ---- permission check ---------------------------------------------------------------------------------------

const sysTool = name => path.join(process.env.SystemRoot || process.env.windir || 'C:\\Windows', 'System32', name)
const defaultExec = (file, args, opts = {}) => execFileSync(file, args, { encoding: 'utf8', windowsHide: true, timeout: 15_000, ...opts })

function resolveDeps(deps = {}) {
  const platform = deps.platform ?? process.platform
  return {
    platform,
    exec: deps.exec ?? defaultExec,
    lstat: deps.lstat ?? (p => fs.lstatSync(p)),
    uid: deps.uid ?? (typeof process.getuid === 'function' ? process.getuid() : -1),
    chmod: deps.chmod ?? ((p, m) => fs.chmodSync(p, m)),
    mkdir: deps.mkdir ?? ((p, o) => fs.mkdirSync(p, o)),
    tmpdir: deps.tmpdir ?? os.tmpdir(),
    now: deps.now ?? Date.now,
    ownerCache: deps.ownerCache,
    userSid: deps.userSid,
  }
}

// The current user's SID, from `whoami /user /fo csv /nh` ("DOMAIN\user","S-1-5-21-...").
export function userSidOf(d) {
  if (d.userSid) return typeof d.userSid === 'function' ? d.userSid() : d.userSid
  const out = d.exec(sysTool('whoami.exe'), ['/user', '/fo', 'csv', '/nh'])
  const cols = String(out).trim().split(/\r?\n/)[0].split('","').map(s => s.replace(/^"|"$/g, ''))
  const sid = cols[1]
  if (!sid || !/^S-1-\d+(-\d+)+$/.test(sid)) throw new Error('cannot determine the current user SID')
  return sid
}

function decodeAcl(buf) {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le')
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.subarray(3).toString('utf8')
  const zeros = buf.subarray(0, Math.min(buf.length, 64)).filter(b => b === 0).length
  return zeros > 4 ? buf.toString('utf16le') : buf.toString('utf8')
}

// `icacls <dir> /save <file>` writes the object name, then its SDDL, UTF-16LE.
function saveSddl(dir, d) {
  const tmp = fs.mkdtempSync(path.join(d.tmpdir, 'mesh-acl-'))
  try {
    const file = path.join(tmp, 'acl.txt')
    d.exec(sysTool('icacls.exe'), [dir, '/save', file])
    const text = decodeAcl(fs.readFileSync(file))
    const line = text.split(/\r?\n/).map(s => s.trim()).find(s => /^(O:\S*?)?(G:\S*?)?D:/.test(s))
    if (!line) throw new Error('no SDDL in the icacls output')
    return line
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

function ownerSidOf(dir, st, d) {
  const key = `${st.ino}:${st.birthtimeMs}`
  const hit = d.ownerCache?.get(dir)
  if (hit && hit.key === key && d.now() - hit.at < OWNER_CACHE_MS) return hit.sid
  const ps = path.join(process.env.SystemRoot || process.env.windir || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const out = d.exec(ps, ['-NoProfile', '-NonInteractive', '-Command',
    '(New-Object System.IO.DirectoryInfo $env:MESH_SPOOL_DIR).GetAccessControl().GetOwner([System.Security.Principal.SecurityIdentifier]).Value'], { env: { ...process.env, MESH_SPOOL_DIR: dir } })
  const sid = String(out).trim()
  if (!/^S-1-\d+(-\d+)+$/.test(sid)) throw new Error('cannot determine the owner of the spool directory')
  d.ownerCache?.set(dir, { key, sid, at: d.now() })
  return sid
}

const norm = t => ALIASES[String(t).toUpperCase()] ?? String(t).toUpperCase()

// Pure: list what is wrong with a directory's SDDL. Owner must be the user, Administrators or SYSTEM; every allow ACE
// must name the user, SYSTEM, Administrators, creator owner or the owner. Anything else (Everyone, Users,
// Authenticated Users, other SIDs, a missing DACL, ACEs it cannot parse) is a problem. `ownerSid` is used when
// the SDDL has no O: part (icacls /save writes the DACL only).
export function sddlProblems(sddl, { userSid, ownerSid } = {}) {
  const problems = []
  const text = String(sddl ?? '').trim()
  const user = norm(userSid ?? '')
  const m = /^(?:O:([^:()]*?))?(?:G:([^:()]*?))?(?:D:(.*?))?(?:S:.*)?$/s.exec(text)
  const owner = m?.[1] ? norm(m[1]) : ownerSid ? norm(ownerSid) : null
  if (!owner) problems.push('the owner of the directory is unknown')
  else if (owner !== user && !OWNER_OK.has(owner)) problems.push(`owned by ${owner}, not by this user`)
  const dacl = m?.[3]
  if (dacl === undefined) return [...problems, 'the directory has no DACL (open to everyone)']
  const head = /^[A-Z]*/.exec(dacl)[0]
  const aces = dacl.slice(head.length)
  if (aces.replace(/\([^()]*\)/g, '') !== '') problems.push('the DACL has entries this check cannot read')
  const allowed = new Set([user, owner, ...SID_USER_FREE].filter(Boolean))
  for (const m of aces.matchAll(/\(([^()]*)\)/g)) {
    const f = m[1].split(';')
    if (f.length < 6) { problems.push(`unreadable ACE (${m[1].slice(0, 40)})`); continue }
    const type = f[0].toUpperCase()
    if (type === 'D' || type === 'OD' || type === 'XD') continue           // a deny never widens access
    const trustee = norm(f[5])
    if (!allowed.has(trustee)) problems.push(`${f[5]} has access (${m[1]})`)
  }
  return problems
}

// -> { ok: true } | { ok: false, problem }
export function checkSpool(dir, deps) {
  const d = resolveDeps(deps)
  let st
  try { st = d.lstat(dir) } catch (e) { return { ok: false, problem: e.code === 'ENOENT' ? `${dir} does not exist` : `cannot inspect ${dir}: ${e.message}` } }
  if (typeof st.isSymbolicLink === 'function' && st.isSymbolicLink()) return { ok: false, problem: `${dir} is a symbolic link` }
  if (!st.isDirectory()) return { ok: false, problem: `${dir} is not a directory` }
  if (d.platform === 'win32') {
    try {
      const userSid = userSidOf(d)
      const sddl = saveSddl(dir, d)
      const ownerSid = /^O:/.test(sddl) ? undefined : ownerSidOf(dir, st, d)
      const problems = sddlProblems(sddl, { userSid, ownerSid })
      return problems.length ? { ok: false, problem: `${dir}: ${problems.join('; ')}` } : { ok: true }
    } catch (e) {
      return { ok: false, problem: `cannot read the permissions of ${dir}: ${e.message}` }
    }
  }
  if (d.uid >= 0 && st.uid !== d.uid) return { ok: false, problem: `${dir} is owned by uid ${st.uid}, not by this user (${d.uid})` }
  if ((st.mode & 0o077) !== 0) return { ok: false, problem: `${dir} has mode ${(st.mode & 0o777).toString(8)}; it must be 700` }
  return { ok: true }
}

// Daemon side: create the spool and lock it to this user. -> the result of checkSpool afterwards.
export function prepareSpool(dir, deps) {
  const d = resolveDeps(deps)
  let st = null
  try { st = d.lstat(dir) } catch { /* new */ }
  if (st?.isSymbolicLink?.()) throw new Error(`${dir} is a symbolic link; not using it`)
  d.mkdir(dir, { recursive: true, mode: 0o700 })
  if (d.platform === 'win32') {
    const sid = userSidOf(d)
    d.exec(sysTool('icacls.exe'), [dir, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`, '/grant:r', '*S-1-5-18:(OI)(CI)F'])
  } else {
    d.chmod(dir, 0o700)
  }
  return checkSpool(dir, deps)
}

// ---- CLI side -----------------------------------------------------------------------------------------------

const sleep = ms => new Promise(r => setTimeout(r, ms))

// params: { dir, name?, prompt?, mode?, model?, effort? } -> the daemon's answer: { ok: true, result } | { ok: false, code, message }
export async function submitStart(params, { home, timeoutMs = 15_000, graceMs = 5000, pollMs = 100, deps, alive = pidAlive, now = Date.now, proc = process } = {}) {
  const dir = spoolDir(home)
  const chk = checkSpool(dir, deps)
  if (!chk.ok) {
    const absent = !fs.existsSync(dir)
    throw new Error(absent
      ? 'the local start channel does not exist: mesh-agentd is not installed or not updated (run: mesh-agentd --ensure)'
      : `refusing to use the local start channel: ${chk.problem}`)
  }
  const rec = readPidFile(pidFile(path.dirname(home)))
  if (!rec || !alive(rec.pid)) throw new Error('mesh-agentd is not running (try: mesh-agentd --ensure)')

  const id = crypto.randomBytes(16).toString('hex')
  const req = path.join(dir, `${id}.req.json`)
  const res = path.join(dir, `${id}.res.json`)
  const tmp = path.join(dir, `${id}.tmp`)
  const body = { v: 1, id, created_at: now(), action: 'start', params }
  fs.writeFileSync(tmp, JSON.stringify(body), { mode: 0o600, flag: 'wx' })
  fs.renameSync(tmp, req)

  const take = () => {
    let text
    try { text = fs.readFileSync(res, 'utf8') } catch { return null }
    let json
    try { json = JSON.parse(text) } catch { return null }
    try { fs.unlinkSync(res) } catch { /* the daemon's GC will */ }
    return json
  }
  const waitFor = async ms => {
    for (const end = Date.now() + ms; Date.now() < end;) {
      const r = take()
      if (r) return r
      await sleep(pollMs)
    }
    return take()
  }
  const noAnswer = () => new Error(`no answer from mesh-agentd within ${Math.round(timeoutMs / 1000)}s (is it running? try: mesh-agentd --ensure)`)

  // interrupted while waiting: withdraw the request so it does not run after the user gave up (best effort)
  const withdraw = () => { try { fs.unlinkSync(req) } catch { /* answered, claimed or gone */ } }
  const onSignal = sig => { withdraw(); proc.exit(sig === 'SIGINT' ? 130 : 143) }
  const onInt = () => onSignal('SIGINT'), onTerm = () => onSignal('SIGTERM')
  proc.on('SIGINT', onInt); proc.on('SIGTERM', onTerm); proc.on('exit', withdraw)
  try {
    const r = await waitFor(timeoutMs)
    if (r) return r
    try {
      fs.unlinkSync(req)                 // not picked up: withdraw it so it cannot run later
    } catch {
      const late = await waitFor(graceMs)  // the daemon claimed it: give it a moment to answer
      if (late) return late
    }
    throw noAnswer()
  } finally {
    proc.removeListener('SIGINT', onInt); proc.removeListener('SIGTERM', onTerm); proc.removeListener('exit', withdraw)
  }
}

// ---- daemon side --------------------------------------------------------------------------------------------

const clean = v => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '?').slice(0, 200) : typeof v)
const isPlain = v => v !== null && typeof v === 'object' && !Array.isArray(v)

function validate(raw, id) {
  let req
  try { req = JSON.parse(raw) } catch { return { code: 'bad_request', message: 'the request is not valid JSON' } }
  if (!isPlain(req)) return { code: 'bad_request', message: 'the request must be an object' }
  if (req.v !== 1) return { code: 'bad_request', message: 'unsupported request version' }
  if (req.id !== id) return { code: 'bad_request', message: 'the request id does not match its file name' }
  if (req.action !== 'start') return { code: 'bad_action', message: 'the local channel only starts sessions' }
  if (typeof req.created_at !== 'number' || !Number.isFinite(req.created_at)) return { code: 'bad_request', message: 'created_at must be a number' }
  if (!isPlain(req.params)) return { code: 'bad_request', message: 'params must be an object' }
  for (const k of Object.keys(req.params)) if (!PARAM_KEYS.has(k)) return { code: 'bad_request', message: `unknown parameter "${clean(k)}"` }
  for (const k of Object.keys(req)) if (!['v', 'id', 'created_at', 'action', 'params'].includes(k)) return { code: 'bad_request', message: `unknown field "${clean(k)}"` }
  return { req }
}

export function serveSpool({ agent, dir, logger = () => {}, intervalMs = 300, now = Date.now, check, ...deps } = {}) {
  const ownerCache = new Map()
  let userSid = null                                   // one whoami per daemon, not one per scan
  const sidOnce = () => (userSid ??= userSidOf(resolveDeps({ ...deps, userSid: undefined })))
  const doCheck = check ?? (d => checkSpool(d, { ownerCache, now, userSid: sidOnce, ...deps }))
  let okAt = -Infinity                                 // a passing check is trusted for CHECK_CACHE_MS (the ACL is not re-read every 300 ms)
  let lastProblem = null
  let busy = false

  function writeResult(id, body) {
    const tmp = path.join(dir, `${id}.res.tmp`)
    fs.writeFileSync(tmp, JSON.stringify(body), { mode: 0o600 })
    fs.renameSync(tmp, path.join(dir, `${id}.res.json`))
  }
  const rm = p => { try { fs.unlinkSync(p) } catch { /* gone */ } }

  function gc(names, { keepRequests = false } = {}) {
    const t = now()
    for (const n of names) {
      const limit = n.endsWith('.res.json') ? RES_GC_MS : /(\.claimed|\.tmp|\.req\.json)$/.test(n) ? REQ_GC_MS : null
      if (limit === null || (keepRequests && n.endsWith('.req.json'))) continue
      const p = path.join(dir, n)
      try {
        const st = fs.lstatSync(p)
        if (st.isFile() && t - st.mtimeMs > limit) fs.unlinkSync(p)
      } catch { /* gone */ }
    }
  }

  async function handleOne(id, name) {
    const req = path.join(dir, name)
    const claimed = path.join(dir, `${id}.claimed`)
    try { fs.renameSync(req, claimed) } catch { return }           // withdrawn by the CLI, or already taken
    let refusal = null
    let raw = null
    try {
      const st = fs.lstatSync(claimed)
      if (!st.isFile()) {
        refusal = { code: 'bad_request', message: 'the request is not a regular file' }
        if (st.isDirectory()) { try { fs.rmdirSync(claimed) } catch { /* left for the next look */ } }
        else rm(claimed)
      } else if (st.size > MAX_REQ_BYTES) {
        refusal = { code: 'bad_request', message: 'the request is too large' }
        rm(claimed)
      } else {
        raw = fs.readFileSync(claimed, 'utf8')
        rm(claimed)
      }
    } catch (e) {
      refusal = { code: 'bad_request', message: 'the request could not be read' }
      rm(claimed)
    }
    let out
    let desc = ''
    if (refusal) out = { ok: false, ...refusal }
    else {
      const v = validate(raw, id)
      if (v.code) out = { ok: false, code: v.code, message: v.message }
      else {
        const { params, created_at: createdAt } = v.req
        desc = `dir=${clean(params.dir)} name=${params.name === undefined ? '-' : clean(params.name)} mode=${params.mode === undefined ? 'default' : clean(params.mode)}`
        const deadline = Math.min(createdAt, now()) + REQ_TTL_MS
        const r = await agent.handle('start', params, { deadline })
        out = r.ok ? { ok: true, result: r.result } : { ok: false, code: r.code, message: r.message }
      }
    }
    if (desc) logger(`local start by CLI: ${desc} -> ${out.ok ? `ok id=${out.result?.id}` : out.code}`)
    else logger(`local start refused (request ${id}): ${out.code}: ${out.message}`)
    try { writeResult(id, out) } catch (e) { logger(`local start: could not write the answer for ${id}: ${e.message}`) }
  }

  async function scan() {
    if (busy) return
    busy = true
    try {
      let names
      try { names = fs.readdirSync(dir) } catch { return }
      if (!names.length) return
      // the ACL is inspected only when there is a request to read; otherwise (and when the check fails) only stale files
      // are removed, never a request
      let safe = true
      if (names.some(n => REQ_RE.test(n))) {
        if (now() - okAt < CHECK_CACHE_MS) safe = true
        else {
          const c = doCheck(dir)
          safe = c.ok
          if (c.ok) { okAt = now(); lastProblem = null }
          else {
            okAt = -Infinity
            if (c.problem !== lastProblem) logger(`local start: spool ${dir} is not safe, ignoring it: ${c.problem}`)
            lastProblem = c.problem
          }
        }
        if (safe) {
          for (const name of names) {
            const m = REQ_RE.exec(name)
            if (!m) continue
            try { await handleOne(m[1], name) } catch (e) { logger(`local start: ${name}: ${e.message}`) }
          }
        }
      }
      gc(names, { keepRequests: !safe })
    } finally {
      busy = false
    }
  }

  const timer = setInterval(() => { scan().catch(e => logger(`local start: scan failed: ${e.message}`)) }, intervalMs)
  timer.unref?.()
  return { scan, stop: () => clearInterval(timer) }
}
