// The Claude Code session this process belongs to, read from Claude Code's local files; no
// `claude` process is spawned.
//
// <config dir> is $CLAUDE_CONFIG_DIR or ~/.claude. The live registry is <config dir>/sessions/<pid>.json
// (<pid> = the claude process), { pid, sessionId, name, nameSource: 'user' | 'derived' | ...,
// messagingSocketPath, ... }, updated by Claude Code as the session is renamed.
//
// The session id Claude Code puts in the MCP server's env is the one at spawn time. /clear, a
// /compact continuation or a resume gives the same claude process a new id (and name, and socket)
// later, so the env id goes stale. The record is therefore found by process ancestry first:
//   1. <pid>.json of the nearest ancestor of this process that has one (the claude process),
//   2. an entry whose sessionId is the env session id,
//   3. <config dir>/projects/<cwd with every non-alphanumeric as '-'>/<sessionId>/custom-title.json
//      = { customTitle } (the title only).
// Only nameSource 'user' or 'hook' (or custom-title.json with by: 'hook') counts as a title: a 'derived' name is Claude Code's own guess.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

export const claudeConfigDir = (env = process.env) => env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')

const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null } }
// A name needs at least one letter or digit to survive as a session name.
const usable = t => (typeof t === 'string' && /[A-Za-z0-9]/.test(t) ? t.trim() : null)
const SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/

// "<pid> <ppid>" lines -> Map(pid -> ppid)
export function parseProcessTable(text) {
  const table = new Map()
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line)
    if (m) table.set(Number(m[1]), Number(m[2]))
  }
  return table
}

// Parent chain of `pid`, nearest first (pid itself excluded).
export function walkAncestors(table, pid) {
  const out = [], seen = new Set([pid])
  for (let p = table.get(pid); Number.isInteger(p) && p > 0 && !seen.has(p) && out.length < 64; p = table.get(p)) {
    out.push(p); seen.add(p)
  }
  return out
}

let ancestorCache = null
// Ancestor pids of this process, nearest first, from one process-table listing (PowerShell CIM on
// Windows, `ps` elsewhere), taken once and cached. If the listing fails, only the parent is known.
export function ancestorPids({ pid = process.pid, ppid = process.ppid, platform = process.platform, run = execFileSync } = {}) {
  if (ancestorCache && pid === process.pid) return ancestorCache
  let list = [ppid]
  try {
    const out = platform === 'win32'
      ? run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }'], { encoding: 'utf8', timeout: 20_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024 })
      : run('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024 })
    const table = parseProcessTable(out)
    if (table.size) { if (!table.has(pid)) table.set(pid, ppid); list = walkAncestors(table, pid) }
  } catch { /* parent only */ }
  if (pid === process.pid) ancestorCache = list
  return list
}

// -> { sessionId, title, socket, pid, source: 'ancestry' | 'session-id' | 'title-file' | 'none', startedAt? }
// `sessionId` is the live id (the registry record's, else the given one); `title` the user-set
// name or null; `socket` the record's messagingSocketPath or null. Cheap enough to call on a timer.
export function readClaudeSession(envSessionId, { cwd = process.cwd(), env = process.env, ancestors } = {}) {
  const dir = claudeConfigDir(env)
  const known = envSessionId && !/^anon-/.test(envSessionId) ? envSessionId : null
  let entries = []
  try { entries = fs.readdirSync(path.join(dir, 'sessions')).filter(f => f.endsWith('.json')) } catch {}
  const recAt = f => readJson(path.join(dir, 'sessions', f))
  let rec = null, pid = null, source = 'none'
  if (entries.some(f => /^\d+\.json$/.test(f))) {
    for (const p of ancestors ?? ancestorPids()) {
      if (!entries.includes(`${p}.json`)) continue
      const r = recAt(`${p}.json`)
      if (typeof r?.sessionId === 'string' && SESSION_ID_RE.test(r.sessionId) && (r.pid === undefined || r.pid === p)) { rec = r; pid = p; source = 'ancestry'; break }
    }
  }
  if (!rec && known) {
    for (const f of entries) {
      const r = recAt(f)
      if (r?.sessionId === known) { rec = r; pid = Number.isInteger(r.pid) ? r.pid : null; source = 'session-id'; break }
    }
  }
  const sessionId = rec?.sessionId ?? known
  const readCustomTitle = () => sessionId ? readJson(path.join(dir, 'projects', String(cwd).replace(/[^A-Za-z0-9]/g, '-'), sessionId, 'custom-title.json')) : null
  let title = null
  if (typeof rec?.nameSource === 'string') {
    if (rec.nameSource === 'user' || rec.nameSource === 'hook') title = usable(rec.name)
    else {
      const ct = readCustomTitle()
      if (ct?.by === 'hook') title = usable(ct.customTitle)
    }
  } else if (sessionId) {
    title = usable(readCustomTitle()?.customTitle)
    if (title && !rec) source = 'title-file'
  }
  const socket = typeof rec?.messagingSocketPath === 'string' && rec.messagingSocketPath ? rec.messagingSocketPath : null
  // startedAt (ms): when the claude process started, only when the record has it (orders two tabs of one conversation, lib/lineage.js)
  return { sessionId: sessionId ?? null, title, socket, pid, source, ...(Number.isFinite(rec?.startedAt) ? { startedAt: rec.startedAt } : {}) }
}

export function readSessionTitle(sessionId, opts = {}) {
  return readClaudeSession(sessionId, opts).title
}

// What the session is doing right now, from the same registry entry: { status: 'busy' | 'idle' | ...,
// updatedAt } or null when Claude Code has no (usable) entry for it.
export function readSessionStatus(sessionId, { env = process.env } = {}) {
  if (!sessionId || /^anon-/.test(sessionId)) return null
  const dir = path.join(claudeConfigDir(env), 'sessions')
  let entries = []
  try { entries = fs.readdirSync(dir).filter(f => f.endsWith('.json')) } catch { return null }
  for (const f of entries) {
    const rec = readJson(path.join(dir, f))
    if (rec?.sessionId !== sessionId) continue
    if (typeof rec.status !== 'string' || !/^[a-z][a-z_-]{0,19}$/.test(rec.status)) return null
    const at = Number.isFinite(rec.statusUpdatedAt) ? rec.statusUpdatedAt : Number.isFinite(rec.updatedAt) ? rec.updatedAt : null
    // `waitingFor` ("input needed", ...) only while the session is waiting; short plain label, nothing else
    const waitingFor = rec.status === 'waiting' && typeof rec.waitingFor === 'string' ? rec.waitingFor.replace(/[^A-Za-z0-9 _.,:-]/g, '').trim().slice(0, 40) : ''
    return { status: rec.status, updatedAt: at, ...(waitingFor ? { waitingFor } : {}) }
  }
  return null
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const RESUME_FLAGS = new Set(['--resume', '-r', '--continue', '-c'])

const splitArgs = (cmdline) => {
  const out = []
  let cur = ''
  let quote = null
  for (let i = 0; i < cmdline.length; i++) {
    const ch = cmdline[i]
    if (quote) {
      if (ch === '\\' && cmdline[i + 1] === quote) { cur += quote; i++; continue }
      if (ch === quote) { quote = null; continue }
      cur += ch
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (/\s/.test(ch)) { if (cur) { out.push(cur); cur = '' } continue }
    cur += ch
  }
  if (cur) out.push(cur)
  return out
}

/** Read the command line of `pid`, or null if unavailable. Never throws. */
export function readClaudeArgs(pid, { platform = process.platform, run = execFileSync } = {}) {
  const n = Number(pid)
  if (!Number.isInteger(n) || n <= 0) return null
  try {
    const cmd = platform === 'win32' ? 'powershell.exe' : 'ps'
    const args = platform === 'win32'
      ? ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter 'ProcessId=${n}').CommandLine`]
      : ['-o', 'args=', '-p', String(n)]
    const out = run(cmd, args, { encoding: 'utf8', timeout: 10_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    const text = typeof out === 'string' ? out.trim() : Buffer.isBuffer(out) ? out.toString('utf8').trim() : ''
    return text || null
  } catch {
    return null
  }
}

/** Extract resume intent and candidate session ids from a process command line (or null when unreadable). */
export function resumeHintFromArgs(cmdline) {
  if (typeof cmdline !== 'string') return { intent: false, ids: [], known: false }
  let intent = false
  const ids = new Set()
  for (const tok of splitArgs(cmdline)) {
    if (RESUME_FLAGS.has(tok)) intent = true
    if (tok.startsWith('--resume=')) {
      intent = true
      const val = tok.slice('--resume='.length)
      if (val) ids.add(val)
    } else if (UUID_RE.test(tok)) {
      ids.add(tok)
    }
  }
  return { intent, ids: [...ids], known: true }
}

// A Claude Code teammate or sub-process (agent teams, background agents) runs as its own `claude` process with
// --agent-id <name>@<team> and/or --parent-session-id <id>. Mesh is for main sessions only: such a process has no
// registry entry or messaging socket, so a name it claimed could never be delivered to.
// `ps -o args=` drops the quotes of a prompt, so prompt words such as "--agent-id" cannot be told from flags by the token
// alone. A teammate has the whole shape: --agent-id <name>@<team> with --team-name, or --parent-session-id <uuid>.
// A prompt that merely names a flag ("fix the --agent-id parsing") has no such value and stays a main session.
export function teammateFromArgs(cmdline) {
  if (typeof cmdline !== 'string') return false
  const toks = splitArgs(cmdline)
  const val = flag => {
    for (let i = 0; i < toks.length; i++) {
      if (toks[i] === flag) return toks[i + 1] ?? ''
      if (toks[i].startsWith(flag + '=')) return toks[i].slice(flag.length + 1)
    }
    return null
  }
  const id = val('--agent-id'), parent = val('--parent-session-id')
  if (parent !== null && UUID_RE.test(parent)) return true
  return id !== null && /^[^\s@=]+@[^\s@]+$/.test(id) && val('--team-name') !== null
}

/**
 * Is this process the MCP/channel child of a teammate `claude`? Checks the parent and the grandparent (a wrapper
 * between claude and the server); never deeper, so a test run started from inside a teammate is not mistaken for one.
 * -> the teammate claude pid, or null. Never throws.
 */
export function findTeammateAncestor({ ancestors, readArgs = readClaudeArgs } = {}) {
  try {
    for (const p of (ancestors ?? ancestorPids()).slice(0, 2)) if (teammateFromArgs(readArgs(p))) return p
  } catch { /* unknown: treat as a main session */ }
  return null
}

/**
 * List live local main Claude Code sessions from `<sessionsDir>/<pid>.json`.
 * Skips dead pids, entries without `messagingSocketPath`, teammates/subagents, and this session.
 * Never throws; returns `{ sessions, error }`.
 */
export function listLocalSessions({ sessionsDir, selfSessionId, selfPid = null, env = process.env, isAlive, readArgs = readClaudeArgs } = {}) {
  const dir = sessionsDir ?? path.join(claudeConfigDir(env), 'sessions')
  let entries
  try {
    entries = fs.readdirSync(dir).filter(f => /^\d+\.json$/.test(f))
  } catch (e) {
    return { sessions: [], error: e.message || String(e) }
  }
  const aliveFn = isAlive ?? (p => { try { process.kill(p, 0); return true } catch (e) { return e.code === 'EPERM' } })
  const sessions = []
  for (const f of entries) {
    const filePid = Number(f.slice(0, -5))
    if (!Number.isInteger(filePid) || filePid <= 0) continue
    const rec = readJson(path.join(dir, f))
    if (!rec || typeof rec !== 'object') continue
    if (typeof rec.sessionId !== 'string' || !SESSION_ID_RE.test(rec.sessionId)) continue
    if (rec.pid !== undefined && rec.pid !== filePid) continue
    const pid = Number.isInteger(rec.pid) && rec.pid > 0 ? rec.pid : filePid
    if (selfPid && pid === selfPid) continue
    if (selfSessionId && rec.sessionId === selfSessionId) continue
    if (typeof rec.messagingSocketPath !== 'string' || !rec.messagingSocketPath) continue
    let alive = false
    try { alive = !!aliveFn(pid) } catch { alive = false }
    if (!alive) continue
    let args = null
    try { args = readArgs(pid) } catch { args = null }
    if (teammateFromArgs(args)) continue
    sessions.push({
      pid,
      sessionId: rec.sessionId,
      name: usable(rec.name),
      nameSource: typeof rec.nameSource === 'string' ? rec.nameSource : null,
      cwd: typeof rec.cwd === 'string' && rec.cwd ? rec.cwd : null,
      socket: rec.messagingSocketPath,
      ...(typeof rec.version === 'string' ? { version: rec.version } : {}),
      ...(typeof rec.status === 'string' ? { status: rec.status } : {}),
      ...(Number.isFinite(rec.startedAt) ? { startedAt: rec.startedAt } : {}),
    })
  }
  return { sessions, error: null }
}
