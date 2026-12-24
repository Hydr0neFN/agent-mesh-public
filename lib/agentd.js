// agentd core (bin/mesh-agentd.js): the per-machine helper that starts and stops Claude Code sessions on the
// phone's request. Everything that decides what may run is here and local:
//
// - Where sessions may run is ~/.agent-mesh/agentd.json: `roots` (absent = "*" = any directory on this machine) and
//   `dirs`, presets (label, prompt, model, permission mode, tools) the phone shows first. The hub and the phone can
//   only pick, never change either. A requested directory is resolved with realpath (symlinks, junctions, `..`, 8.3
//   names, case on Windows / macOS) and must be one of the roots or inside one after the same resolution.
// - A session is a Claude Code conversation with an id this agentd chose (`--session-id`) and a title that starts
//   with the phone emoji (`--name`), so it is easy to spot in the interactive /resume picker. Two modes:
//   headless (default): every message is one `claude -p --output-format json` run in the chosen directory
//   (the first with --session-id, then --resume), started by the agentd itself, one at a time per session, the
//   prompt on stdin; window: a new terminal window running interactive `claude` through `mesh-agentd run-session`.
//   <agentd home>/sessions/<id>.json is the spec, <id>.state.json the state. Nothing phone-supplied is ever put on
//   a command line that goes through a shell.
// - A run that ends with the account's usage limit ("You've hit your session limit, resets 1pm (...)") is not a
//   failure of the session: its state becomes `limited` with `limit_resets_at`, the message that hit the limit goes
//   back to the head of the queue, later messages queue behind it, and the queue runs again at the reset + 60 s
//   (lib/limit.js). The waiting messages are kept in the state file, so an agentd restart does not lose them.
//   A run that had taken turns before the limit hit (its tools ran) is not repeated: the retry is a short
//   "continue where you left off" under --resume instead of the original text.
// - A message to a session whose conversation a live interactive `claude` holds (registry entry with a live
//   pid) is routed to it as a mesh message, never run concurrently with `-p --resume`.
// - A run or a window session is stopped by pid, only if this agentd started it (the id is one of its own spec
//   files). Never by image name.
// - `interrupt {id}`: kills the run in progress only, session stays resumable (no stop file, status idle).
// - away (the owner's "I am away" switch): `away_set {on}` creates / deletes ~/.claude/state/away, `away_status` reads
//   whether it exists. That one path, from the home directory; no path ever comes from a request.
// - owner modes (night / perm given switches): `mode_set {mode, on}` / `mode_status`, two more fixed files in the same
//   state directory, expired after MODE_MAX_AGE_MS; night ON also sets perm given.
// - `deliver_answer {claude_session, mesh_session, text}`: a phone answer to an ask, straight into a headless session this
//   agentd started (see deliverAnswer); every other session gets the answer as a mesh message from the hub.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { meshHome, cmdShimLine, sanitizeFilenames, SESSION_RE, stableNodePath } from './util.js'
import { readLineage } from './lineage.js'
import { projectRoot } from './asks.js'
import { resolveClaudeCommand } from './postman.js'
import { claudeConfigDir } from './claude-session.js'
import { redact } from './transcript.js'
import { repoStatus, repoDiff, fsList, fsRead } from './repoview.js'
import { limitFromText, LIMIT_GRACE_MS } from './limit.js'
import { createWorkerRunner, parseProfiles } from './worker.js'

export { cmdShimLine, resolveClaudeCommand }

export const SESSION_ID_RE = /^[a-f0-9]{16}$/
export const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,63}$/
export const MAX_PROMPT_CHARS = 8000
export const START_WAIT_MS = 5000
export const STOP_GRACE_MS = 5000
// By design (docs/MOBILE.md): phone-started sessions run with bypassPermissions unless the local config
// says otherwise, globally or per directory. Neither the hub nor the phone can change it.
export const DEFAULT_PERMISSION_MODE = 'bypassPermissions'
const PERMISSION_MODES = new Set(['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'])
const MODES = new Set(['headless', 'window'])
export const TOOL_RE = /^[A-Za-z0-9_():*./\\ -]{1,100}$/
export const TITLE_PREFIX = '\u{1F4F1} '            // the phone emoji, then the name or the start of the prompt
export const MAX_QUEUE = 5
export const MAX_RESULT_CHARS = 2000
const MAX_LIMIT_RESULT_CHARS = 400      // the CLI's limit error is one line
export const CONTINUE_PROMPT = 'You were cut off by the usage limit. Continue where you left off.'
const MAX_RUN_OUTPUT = 4 * 1024 * 1024
export const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,63}$/
export const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max'])
const TERMINALS = new Set(['auto', 'cmd', 'wt', 'terminal', 'headless'])
const STARTING_MS = 30_000
const KEEP_RECORDS_MS = 30 * 86_400_000
const LIST_LIMIT = 30
export const MAX_BROWSE = 500
export const ANY_DIR = '*'
// The away flag (hub/control.js away_set / away_status): ONE fixed file, ~/.claude/state/away, built from the home
// directory and nothing the hub or the phone sends. Present = the owner is away; a hook in ~/.claude (not part of this
// repo) denies AskUserQuestion while it exists. Its content is the ISO time it was switched on.
export const awayFile = (home = os.homedir()) => path.join(home, '.claude', 'state', 'away')
// The owner modes (hub/control.js mode_set / mode_status): two fixed files in the same state directory, the same rules as
// the away flag. A mode file older than its maximum age counts as off. night implies perm given.
export function modeFile(mode, home = os.homedir()) {
  if (mode === 'night') return path.join(home, '.claude', 'state', 'night')
  if (mode === 'perm') return path.join(home, '.claude', 'state', 'perm-given')
  throw new Error(`unknown mode: ${mode}`)
}
export const MODE_MAX_AGE_MS = { night: 16 * 3600_000, perm: 24 * 3600_000 }
const OWNER_MODES = ['night', 'perm']
export const NIGHT_BOARD_MAX_AGE_MS = 16 * 3600_000
export const NIGHT_CANCEL_TIMEOUT_MS = 20_000
const NIGHT_BOARD_MAX_SESSIONS = 30
export function nightBoardFile(home = os.homedir(), env = process.env) {
  const stateDir = typeof env.NIGHT_BOARD_STATE === 'string' && env.NIGHT_BOARD_STATE
    ? env.NIGHT_BOARD_STATE
    : path.join(home, '.claude', 'state')
  return path.join(stateDir, 'night-board', 'board.json')
}
export const nightBoardScript = (home = os.homedir()) => path.join(home, '.claude', 'bin', 'night-board.py')
const CLAUDE_SESSION_RE = /^[A-Za-z0-9._:-]{1,128}$/
const SCRIPT = fileURLToPath(new URL('../bin/mesh-agentd.js', import.meta.url))

export const configFile = () => path.join(meshHome(), 'agentd.json')
export const agentdHome = () => path.join(meshHome(), 'agentd')

// ---- config ---------------------------------------------------------------------------------------------

// { "roots": ["*"], "dirs": ["C:\\code\\app", { "path": "...", "label": "...", "prompt": "...", "model": "...", "permission_mode": "..." }],
//   "mode": "headless", "permission_mode": "bypassPermissions", "claude_bin": "claude", "terminal": "auto", "max_sessions": 5,
//   "tmux": true | false | "<path to tmux>" }   (macOS window mode; absent: on when tmux is installed)
// (a dir may also carry "allowed_tools": ["Read", "Bash(npm test)"]). `roots` absent = ["*"]; a list whose entries are
// all invalid allows nothing.
// Read again for every request, so an edit takes effect without a restart. A bad entry is dropped and reported.
export function loadConfig(file = configFile()) {
  const problems = []
  let raw = {}
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')) } catch (e) { if (e.code !== 'ENOENT') problems.push(`${file}: ${e.message}`) }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) { problems.push(`${file}: not a JSON object`); raw = {} }
  const dirs = []
  for (const d of Array.isArray(raw.dirs) ? raw.dirs : []) {
    const e = typeof d === 'string' ? { path: d } : d
    if (!e || typeof e.path !== 'string' || !path.isAbsolute(e.path) || e.path.includes('\0')) { problems.push(`dirs: "${e?.path ?? d}" is not an absolute path`); continue }
    const entry = { path: e.path, label: typeof e.label === 'string' && e.label ? e.label.slice(0, 60) : path.basename(e.path) || e.path }
    if (typeof e.prompt === 'string' && e.prompt) entry.prompt = e.prompt.slice(0, MAX_PROMPT_CHARS)
    if (typeof e.model === 'string' && MODEL_RE.test(e.model)) entry.model = e.model
    else if (e.model !== undefined) problems.push(`dirs: model of "${e.path}" ignored`)
    if (EFFORTS.has(e.effort)) entry.effort = e.effort
    else if (e.effort !== undefined) problems.push(`dirs: effort of "${e.path}" ignored (allowed: ${[...EFFORTS].join(', ')})`)
    if (PERMISSION_MODES.has(e.permission_mode)) entry.permission_mode = e.permission_mode
    else if (e.permission_mode !== undefined) problems.push(`dirs: permission_mode of "${e.path}" ignored (allowed: ${[...PERMISSION_MODES].join(', ')})`)
    if (Array.isArray(e.allowed_tools)) {
      const tools = e.allowed_tools.filter(t => typeof t === 'string' && TOOL_RE.test(t))
      if (tools.length !== e.allowed_tools.length) problems.push(`dirs: some allowed_tools of "${e.path}" ignored`)
      if (tools.length) entry.allowed_tools = tools
    }
    dirs.push(entry)
  }
  const roots = []
  if (raw.roots === undefined) roots.push(ANY_DIR)
  else if (!Array.isArray(raw.roots)) problems.push('roots: not a list, so no directory is allowed')
  else {
    for (const r of raw.roots) {
      if (r === ANY_DIR || (typeof r === 'string' && path.isAbsolute(r) && !r.includes('\0') && r.length <= 1024)) roots.push(r)
      else problems.push(`roots: "${String(r).slice(0, 100)}" is not "*" or an absolute path`)
    }
    if (!roots.length) problems.push('roots: no valid entry, so no directory is allowed')
  }
  if (raw.permission_mode !== undefined && !PERMISSION_MODES.has(raw.permission_mode)) problems.push(`permission_mode ignored (allowed: ${[...PERMISSION_MODES].join(', ')})`)
  if (raw.mode !== undefined && !MODES.has(raw.mode)) problems.push('mode ignored (headless or window)')
  let tmux = 'auto'
  if (raw.tmux === false) tmux = false
  else if (typeof raw.tmux === 'string' && raw.tmux.trim() && !raw.tmux.includes('\0')) tmux = raw.tmux.trim()
  else if (raw.tmux !== undefined && raw.tmux !== true) problems.push('tmux ignored (true, false or a path)')
  const maxSessions = Number.isInteger(raw.max_sessions) && raw.max_sessions >= 1 ? Math.min(raw.max_sessions, 20) : 5
  const wp = parseProfiles(raw)
  problems.push(...wp.problems)
  return {
    roots, dirs, problems, max_sessions: maxSessions,
    mode: MODES.has(raw.mode) ? raw.mode : 'headless',
    permission_mode: PERMISSION_MODES.has(raw.permission_mode) ? raw.permission_mode : DEFAULT_PERMISSION_MODE,
    claude_bin: typeof raw.claude_bin === 'string' && raw.claude_bin ? raw.claude_bin : (process.env.MESH_CLAUDE_BIN || 'claude'),
    terminal: TERMINALS.has(raw.terminal) ? raw.terminal : 'auto',
    tmux,
    worker_profiles: wp.profiles,
  }
}

// ---- roots and presets ----------------------------------------------------------------------------------

// The comparison key of a resolved path: case-insensitive where the file system usually is.
export function pathKey(p, platform = process.platform) {
  let k = (platform === 'win32' ? path.win32 : path.posix).normalize(String(p))
  if (platform === 'win32') k = k.replace(/^\\\\\?\\(?=[A-Za-z]:)/, '')
  if (k.length > 1) k = k.replace(/[\\/]+$/, '') || k
  return platform === 'win32' || platform === 'darwin' ? k.toLowerCase() : k
}

export function realDir(p) {
  const real = fs.realpathSync.native(p)
  if (!fs.statSync(real).isDirectory()) throw Object.assign(new Error('not a directory'), { code: 'ENOTDIR' })
  return process.platform === 'win32' ? real.replace(/^\\\\\?\\(?=[A-Za-z]:)/, '') : real
}

// The roots as comparison keys: null = no restriction ("*"), [] = nothing. A root that does not exist allows nothing.
export function rootKeys(cfg) {
  const roots = cfg.roots ?? [ANY_DIR]
  if (roots.includes(ANY_DIR)) return null
  const out = []
  for (const r of roots) { try { out.push(pathKey(realDir(r))) } catch { /* missing */ } }
  return out
}
const within = (key, keys) => keys === null || keys.some(k => key === k || key.startsWith(k.endsWith(path.sep) ? k : k + path.sep))

const REFUSE = { ok: false, code: 'not_allowed', message: 'that directory is not allowed on this machine' }

function resolveDir(requested, keys) {
  if (typeof requested !== 'string' || !requested || requested.length > 1024 || requested.includes('\0') || !path.isAbsolute(requested)) return REFUSE
  let real
  try { real = realDir(requested) } catch { return REFUSE }
  return within(pathKey(real), keys) ? { ok: true, real } : REFUSE
}

// -> { ok: true, entry, real } | { ok: false, code: 'not_allowed', message }; `entry` is the preset of exactly this
// directory or null. The message never says which of "does not exist", "is a file" or "is outside the roots" it was.
export function resolveAllowed(requested, cfg) {
  const r = resolveDir(requested, rootKeys(cfg))
  if (!r.ok) return r
  const want = pathKey(r.real)
  for (const entry of cfg.dirs ?? []) {
    let er
    try { er = realDir(entry.path) } catch { continue }
    if (pathKey(er) === want) return { ok: true, entry, real: r.real }
  }
  return { ok: true, entry: null, real: r.real }
}

// Presets as this machine resolves them; one outside the roots is a problem and not offered.
export function checkPresets(cfg) {
  const keys = rootKeys(cfg)
  const presets = [], problems = []
  for (const d of cfg.dirs ?? []) {
    let real = null
    try { real = realDir(d.path) } catch { /* missing */ }
    if (real && !within(pathKey(real), keys)) problems.push(`dirs: "${d.path}" is outside roots, not offered`)
    else presets.push({ entry: d, real })
  }
  return { presets, problems }
}

const dotLast = (a, b) => (a.startsWith('.') - b.startsWith('.')) || (a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0) || (a < b ? -1 : a > b ? 1 : 0)

// The subdirectories of a directory, for the phone's folder picker. Same resolution and root check as a start.
// A link is listed only if it leads to a directory inside the roots. Unreadable = empty, not an error.
export function browseDir(requested, cfg, { home = os.homedir(), readdir = fs.readdirSync } = {}) {
  const keys = rootKeys(cfg)
  let want = requested
  const homeIn = resolveDir(home, keys).ok                 // `home` is reported only inside the roots (it names the account)
  if (want === undefined || want === null || want === '') {
    want = home
    if (!homeIn) want =(cfg.roots ?? []).find(r => r !== ANY_DIR && resolveDir(r, keys).ok)   // home is outside the roots
  }
  const r = resolveDir(want, keys)
  if (!r.ok) return r
  let found = []
  try { found = readdir(r.real, { withFileTypes: true }) } catch { /* unreadable */ }
  const entries = []
  for (const e of found) {
    let dir = e.isDirectory()
    if (!dir && e.isSymbolicLink()) { try { dir = within(pathKey(realDir(path.join(r.real, e.name))), keys) } catch { dir = false } }
    if (dir) entries.push({ name: e.name, path: path.join(r.real, e.name) })
  }
  entries.sort((a, b) => dotLast(a.name, b.name))
  const up = path.dirname(r.real)
  const parent = up !== r.real && within(pathKey(up), keys) ? up : null
  return { ok: true, result: { path: r.real, parent, ...(homeIn ? { home } : {}), entries: entries.slice(0, MAX_BROWSE), ...(entries.length > MAX_BROWSE ? { truncated: true } : {}) } }
}

// ---- session records ------------------------------------------------------------------------------------

const specFile = (home, id) => path.join(home, 'sessions', `${id}.json`)
const stateFile = (home, id) => path.join(home, 'sessions', `${id}.state.json`)
const stopFile = (home, id) => path.join(home, 'sessions', `${id}.stop`)
const logFile = (home, id) => path.join(home, 'sessions', `${id}.log`)

function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null } }
function writeJson(file, value) {
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 })
  fs.renameSync(tmp, file)
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
}

// `running(id)`: the agentd itself is in the middle of a run of this session (its process may already be gone while
// the exit is being recorded)
export function sessionStatus(home, spec, { now = Date.now, alive = pidAlive, running = () => false } = {}) {
  const st = readJson(stateFile(home, spec.id))
  const stopped = fs.existsSync(stopFile(home, spec.id))
  if (spec.mode === 'headless') {
    if (!st) return { status: now() - spec.created_at < STARTING_MS ? 'starting' : 'failed' }
    const more = { runs: st.runs ?? 0, queued: st.queued ?? 0, ...(st.last_result ? { last_result: st.last_result } : {}), ...(st.last_error ? { last_error: st.last_error } : {}), ...(st.last_run_at ? { last_run_at: st.last_run_at } : {}), ...(st.last_interrupted_at ? { last_interrupted_at: st.last_interrupted_at } : {}) }
    if (st.status === 'stopped' || stopped) return { status: 'stopped', ...more }
    if (st.status === 'failed') return { status: 'failed', ...more }
    if (st.status === 'running' && (alive(st.run_pid) || running(spec.id))) return { status: 'running', pid: st.run_pid, ...more }
    if (st.limit_resets_at) return { status: 'limited', limit_resets_at: st.limit_resets_at, ...more }      // waiting for the usage reset
    return { status: 'idle', ...more }
  }
  if (!st) return { status: now() - spec.created_at < STARTING_MS ? 'starting' : 'failed' }
  if (st.status === 'running' && alive(st.runner_pid)) return { status: 'running', pid: st.claude_pid ?? st.runner_pid, runner_pid: st.runner_pid }
  return { status: stopped ? 'stopped' : 'exited', pid: st.claude_pid, ended_at: st.ended_at, exit_code: st.exit_code }
}

export function listSessions(home, opts = {}) {
  const dir = path.join(home, 'sessions')
  let names = []
  try { names = fs.readdirSync(dir) } catch { return [] }
  const out = []
  for (const f of names) {
    const m = /^([a-f0-9]{16})\.json$/.exec(f)
    if (!m) continue
    const spec = readJson(path.join(dir, f))
    if (!spec || spec.id !== m[1]) continue
    out.push({ id: spec.id, dir: spec.dir, name: spec.name ?? null, title: spec.title ?? null, ...(spec.title_pending ? { title_pending: true } : {}), mode: spec.mode, claude_session: spec.claude_session ?? null, started_at: spec.created_at, ...(spec.model ? { model: spec.model } : {}), ...(spec.effort ? { effort: spec.effort } : {}), ...sessionStatus(home, spec, opts) })
  }
  return out.sort((a, b) => b.started_at - a.started_at).slice(0, LIST_LIMIT)
}

// Old records of sessions that ended long ago (the agentd's own files).
export function pruneRecords(home, { now = Date.now } = {}) {
  const dir = path.join(home, 'sessions')
  let names = []
  try { names = fs.readdirSync(dir) } catch { return 0 }
  let n = 0
  for (const f of names) {
    const m = /^([a-f0-9]{16})\.(json|state\.json|stop|log)$/.exec(f)
    if (!m) continue
    try {
      if (now() - fs.statSync(path.join(dir, f)).mtimeMs < KEEP_RECORDS_MS) continue
      fs.unlinkSync(path.join(dir, f)); n++
    } catch { /* gone or busy */ }
  }
  pruneStartFiles(home, now)
  return n
}

// Attachments of a start (inbox/start-<id>) go once they are as old and no session record names the folder (a branch shares it).
function pruneStartFiles(home, now) {
  const inbox = path.join(path.dirname(home), 'inbox')
  let dirs = [], used
  try {
    dirs = fs.readdirSync(inbox).filter(f => /^start-[a-f0-9]{16}$/.test(f))
    if (!dirs.length) return
    used = new Set(fs.readdirSync(path.join(home, 'sessions')).filter(f => /^[a-f0-9]{16}\.json$/.test(f)).map(f => readJson(path.join(home, 'sessions', f))?.files_dir))
  } catch { return }
  for (const d of dirs) {
    const p = path.join(inbox, d)
    try { if (!used.has(p) && now() - fs.statSync(p).mtimeMs >= KEEP_RECORDS_MS) fs.rmSync(p, { recursive: true, force: true }) } catch { /* gone or busy */ }
  }
}

// ---- launching ------------------------------------------------------------------------------------------

const shq = s => `'${String(s).replace(/'/g, `'\\''`)}'`

// The command line that opens the session's terminal window. Pure (no spawn), so the tests can check it.
// Only fixed, validated tokens reach a shell: node and script paths (ours) and the 16-hex session id; the
// directory is the spawn cwd (win32) or single-quoted (macOS), the prompt is in the spec file.
// macOS with `tmux` (an absolute path): the window runs claude inside its own tmux session, like the owner's `claude`
// shell function does, so the idle-checkpoint / haiku-compact injector (`tmux send-keys`) can reach a phone-started
// session. tmux gets the command as separate arguments (no second shell); `destroy-unattached` ends it with the window.
export function terminalCommand({ id, dir, terminal, platform = process.platform, execPath = stableNodePath(), script = SCRIPT, tmux = null }) {
  const args = [script, 'run-session', id]
  if (terminal === 'headless' || (terminal === 'auto' && platform !== 'win32' && platform !== 'darwin')) return { headless: true }
  if (platform === 'win32') {
    if (terminal === 'wt') return { command: 'wt.exe', args: ['-d', dir, execPath, ...args], options: {} }
    if (/["%\r\n]/.test(execPath + script)) throw new Error('node or agentd path contains a character cmd.exe cannot start safely (" or %)')
    return {
      command: 'cmd.exe',
      args: ['/d', '/s', '/c', `start "agent-mesh ${id}" "${execPath}" "${script}" run-session ${id}`],
      options: { cwd: dir, windowsVerbatimArguments: true },
    }
  }
  if (platform === 'darwin') {
    const run = `${shq(execPath)} ${shq(script)} run-session ${id}`
    const line = tmux
      ? `cd ${shq(dir)} && exec ${shq(tmux)} new-session -s cc-mesh-${id} -c ${shq(dir)} ${run}`
      : `cd ${shq(dir)} && exec ${run}`
    return {
      command: 'osascript',
      args: ['-e', 'on run argv', '-e', 'tell application "Terminal"', '-e', 'activate', '-e', 'do script (item 1 of argv)', '-e', 'end tell', '-e', 'end run', line],
      options: {},
    }
  }
  throw new Error(`terminal "${terminal}" is not supported on ${platform}`)
}

function launch(cmd, { dir, spawnImpl, env }) {
  const child = spawnImpl(cmd.command, cmd.args, { detached: true, stdio: 'ignore', windowsHide: true, env, ...cmd.options })
  child.on?.('error', () => {})           // a missing osascript / wt.exe shows up as a session that never started
  child.unref?.()
  return child
}

// Where tmux is, for a macOS window session: `tmux: false` = not used; a path is taken as given when it exists;
// absent = PATH, then the Homebrew and system directories (a launchd PATH lacks /opt/homebrew/bin). -> path | null
export function findTmux(cfg, { env = process.env, exists = p => { try { return fs.statSync(p).isFile() } catch { return false } } } = {}) {
  const want = cfg?.tmux === undefined ? 'auto' : cfg.tmux
  if (want === false) return null
  if (want !== 'auto') return path.posix.isAbsolute(want) && exists(want) ? want : null
  const dirs = [...String(env.PATH ?? '').split(':').filter(d => path.posix.isAbsolute(d)), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']
  for (const d of dirs) { const f = path.posix.join(d, 'tmux'); if (exists(f)) return f }
  return null
}

// ---- titles -----------------------------------------------------------------------------------------------

// What the interactive /resume picker shows for a phone-started session: the phone emoji, then the name the phone
// entered, else the start of the prompt, else the directory name. Set with `--name` (Claude Code writes it to the
// transcript as a custom-title entry, the same thing /rename does).
export function sessionTitle({ name, prompt, dir }) {
  const clean = t => String(t ?? '').replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩]+/g, ' ').replace(/\s+/g, ' ').trim()
  let t = clean(name)
  if (!t) { t = clean(prompt); if (t.length > 40) t = `${t.slice(0, 39).trimEnd()}…` }
  if (!t) t = path.basename(String(dir ?? '')) || 'session'
  return TITLE_PREFIX + t
}

const cleanStr = (v, n) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, n) : undefined)

// Run `<home>/.claude/bin/night-board.py cancel` via execFile (no shell). On win32 try py -3, then python, then python3.
export async function runNightBoard(script, { cwd, timeoutMs = NIGHT_CANCEL_TIMEOUT_MS, platform = process.platform, execFileImpl = execFile } = {}) {
  const execOne = (bin, args) => new Promise(resolve => {
    try {
      execFileImpl(bin, args, { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
        if (!err) return resolve({ code: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
        resolve({
          code: typeof err.code === 'number' ? err.code : 1,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          error: err.killed ? 'timeout' : ((err.code === 'ENOENT' || (platform === 'win32' && err.code === 9009)) ? 'not_found' : 'failed'),
        })
      })
    } catch (e) { resolve({ code: 1, stdout: '', stderr: String(e.message), error: 'failed' }) }
  })
  const candidates = platform === 'win32'
    ? [['py', ['-3', script, 'cancel']], ['python', [script, 'cancel']], ['python3', [script, 'cancel']]]
    : [['python3', [script, 'cancel']]]
  let r
  for (const [bin, args] of candidates) {
    r = await execOne(bin, args)
    if (r.error !== 'not_found') break
  }
  return r
}

// Windows only: the gate lines of the outer (Medium) script that decide whether a RunAs may run. Fail closed: with anything
// unknown the script never reaches Start-Process, so no UAC or credential prompt can show on the desktop.
//   'nolua'  : EnableLUA is not 1 (agentd already has the full token, or the state is unknown) -> RunAs adds nothing
//   'prompt' : the policy prompts admins (ConsentPromptBehaviorAdmin not 0, or missing), or the user is no administrator
// $k holds the Policies\System key (null when unreadable). Exported so a test can run the lines against fake $k objects.
export const ELEVATION_KEY_GATE = [
  `if (-not ($k -and $k.EnableLUA -eq 1)) { 'nolua'; exit }`,
  `if ($k.ConsentPromptBehaviorAdmin -ne 0) { 'prompt'; exit }`,
].join('; ')
// whoami lists the deny-only Administrators group of a filtered token too; the SID match does not depend on the locale
export const ELEVATION_ADMIN_GATE = `if (-not ((& (Join-Path $env:SystemRoot 'System32/whoami.exe') /groups /fo csv) -match 'S-1-5-32-544')) { 'prompt'; exit }`

// Windows only: taskkill /T /F the pid from an elevated child. agentd runs at Medium integrity and cannot end a High
// one (a terminal in an elevated Windows Terminal). The elevated child holds the process handle (Windows cannot reuse the pid
// while it is open) and checks the start time (procStart, a FILETIME string) before it kills, so a reused pid is never hit.
// -> 'ok' | 'prompt' (policy prompts or not an admin: never raised) | 'mismatch' (not the same process) | 'failed' (also EnableLUA not 1)
export function runElevatedKill(pid, procStart, { execFileImpl = execFile, timeoutMs = 15000 } = {}) {
  if (!Number.isInteger(pid) || pid <= 0 || typeof procStart !== 'string' || !/^\d+$/.test(procStart)) return Promise.resolve('failed')
  const inner = [
    `$p = Get-Process -Id ${pid} -ErrorAction Stop`,
    `$null = $p.Handle`,
    `if ($p.StartTime.ToFileTimeUtc() -ne ${procStart}) { exit 3 }`,
    `& (Join-Path $env:SystemRoot 'System32/taskkill.exe') /PID ${pid} /T /F`,
    `exit $LASTEXITCODE`,
  ].join('; ')
  const encoded = Buffer.from(inner, 'utf16le').toString('base64')
  const script = [
    String.raw`$k = Get-ItemProperty -Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System' -ErrorAction SilentlyContinue`,
    ELEVATION_KEY_GATE,
    ELEVATION_ADMIN_GATE,
    `$ps = Join-Path $env:SystemRoot 'System32/WindowsPowerShell/v1.0/powershell.exe'`,
    `try { $p = Start-Process -FilePath $ps -ArgumentList '-NoProfile','-NonInteractive','-EncodedCommand','${encoded}' -Verb RunAs -WindowStyle Hidden -Wait -PassThru; 'exit:' + $p.ExitCode } catch { 'error' }`,
  ].join('; ')
  return new Promise(resolve => {
    try {
      execFileImpl('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: timeoutMs, windowsHide: true, encoding: 'utf8' }, (err, stdout) => {
        if (err) return resolve('failed')
        const out = String(stdout ?? '').trim()
        resolve(out === 'prompt' ? 'prompt' : out === 'exit:0' ? 'ok' : out === 'exit:3' ? 'mismatch' : 'failed')
      })
    } catch { resolve('failed') }
  })
}

// ---- the agent: what the hub's requests do ---------------------------------------------------------------

const deny = (code, message) => ({ ok: false, denied: true, code, message })
const fail = (code, message) => ({ ok: false, code, message })
const ASK_ID_RE = /^ask_[a-z0-9]{8,40}$/
const ASK_IN_ANSWER_RE = /to your ask (ask_[a-z0-9]{8,40}):/      // the hub's answer text (hub/meshd.js answerText)
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CLAUDE_IMAGE_RE = /^(claude|node|bun)(\.exe)?$/i
const KILL_CONFIRM_MS = 2000      // stop_terminal: how long the killed process may take to leave
const PROC_START_SLACK_MS = 30000 // POSIX: Claude Code writes startedAt after its startup; ps lstart has 1 s steps
const sleep = ms => new Promise(r => setTimeout(r, ms))

// askStatus({ askId, project }) -> the ask's status ('answered', 'consumed', ...) or null when unknown (bin/mesh-agentd.js asks the hub,
// see hubAskStatus): lets an answer that arrives while a run is going wait for the run's end (deliverAnswer).
// router({ claudeSession, text }) -> { ok: true, address } | { ok: false, code, message }: delivers `text` as a mesh
// message to the live interactive session that holds `claudeSession` (bin/mesh-agentd.js asks the hub who is online).
export function createAgent({
  home = agentdHome(), loadConfigImpl = loadConfig, now = Date.now, spawnImpl = spawn, execFileImpl = execFile,
  killImpl = (pid, sig) => process.kill(pid, sig), alive = pidAlive, platform = process.platform, env = process.env,
  startWaitMs = START_WAIT_MS, stopGraceMs = STOP_GRACE_MS, logger = () => {}, router = null,
  registryDir = path.join(claudeConfigDir(env), 'sessions'), homeDir = os.homedir, meshDir = path.dirname(home),
  nightRunner = runNightBoard,
  tmuxFind = cfg => findTmux(cfg, { env }),
  limitRetryGraceMs = LIMIT_GRACE_MS, setTimer = (fn, ms) => setTimeout(fn, ms), askStatus = null,
  workerRunner = null, workerReport = null, workerNode = os.hostname(), processStart = null, elevatedKillImpl = runElevatedKill,
  fetchFile = null,            // ({ id, n, target, timeoutMs }) -> { size }: attachment n of hub request id, saved to target
} = {}) {
  fs.mkdirSync(path.join(home, 'sessions'), { recursive: true })
  const worker = workerRunner ?? createWorkerRunner({
    home, loadConfigImpl, env, now, spawnImpl, execFileImpl, killImpl, alive, platform, stopGraceMs, logger,
    report: workerReport, node: workerNode, setTimer,
  })
  let closing = false             // shutdown() ran: no run starts and no stored answer is touched, the next agentd settles them
  const live = new Map()          // id -> { child, running, queue: [text], answers: [{ askId, text, project }], settling, stopping, pid, limited, timer }: headless sessions of this process

  function listDirs() {
    const cfg = loadConfigImpl()
    const { presets, problems } = checkPresets(cfg)
    return {
      ok: true,
      result: {
        mode: cfg.mode,
        permission_mode: cfg.permission_mode,
        roots: cfg.roots ?? [ANY_DIR],
        ...(resolveDir(homeDir(), rootKeys(cfg)).ok ? { home: homeDir() } : {}),     // not outside the roots: it would name the account
        dirs: presets.map(({ entry: d, real }) => ({
          path: d.path, ...(real ? { real } : {}), label: d.label, exists: !!real, has_prompt: !!d.prompt, ...(d.model ? { model: d.model } : {}), permission_mode: d.permission_mode ?? cfg.permission_mode,
        })),
        problems: [...cfg.problems, ...problems],
      },
    }
  }

  const sessions = () => listSessions(home, { now, alive, running: id => live.get(id)?.running === true })
  let downloading = 0             // starts still fetching their attachments: they count towards max_sessions
  const active = () => downloading + sessions().filter(s => s.status === 'running' || s.status === 'starting').length

  const loadSpec = id => { const spec = readJson(specFile(home, id)); return spec && spec.id === id ? spec : null }
  const saveState = (id, patch) => { const next = { ...(readJson(stateFile(home, id)) ?? {}), ...patch }; writeJson(stateFile(home, id), next); return next }

  // The live interactive claude that holds this conversation, from Claude Code's own registry
  // (<config dir>/sessions/<pid>.json): same sessionId, pid alive, and not a run this agentd started itself.
  function scanHolders(claudeSession, { excludeSelf = false } = {}) {
    const own = new Set([...live.values()].map(l => l.pid).filter(Boolean))
    let names = []
    try { names = fs.readdirSync(registryDir).filter(f => f.endsWith('.json')) } catch { return [] }
    const out = []
    for (const f of names) {
      const rec = readJson(path.join(registryDir, f))
      if (rec?.sessionId === claudeSession && Number.isInteger(rec.pid) && !own.has(rec.pid) && (!excludeSelf || rec.pid !== process.pid) && alive(rec.pid)) out.push(rec)
    }
    return out
  }

  function holder(claudeSession) {
    return scanHolders(claudeSession)[0] ?? null
  }

  function resolveSettings(entry, cfg) {
    return { permission_mode: entry.permission_mode ?? cfg.permission_mode, ...(entry.model ? { model: entry.model } : {}), ...(entry.effort ? { effort: entry.effort } : {}), ...(entry.allowed_tools ? { allowed_tools: entry.allowed_tools } : {}) }
  }

  // `model` from the request overrides the preset's; it is stored in the spec, so later headless runs (send) and the
  // window's interactive claude use it too
  // `files` (action start_files only): [{ name, size, type? }] of the hub request `request`, saved under
  // <mesh home>/inbox/start-<id>/ before anything runs; the prompt then ends with one path line per file. All or nothing.
  async function fetchStartFiles(id, files, request, requestDeadline) {
    // a window start then waits up to startWaitMs for its runner: the answer must still reach the phone in time
    const deadline = (requestDeadline ?? now() + 55_000) - startWaitMs - 2000
    const dir = path.join(meshDir, 'inbox', `start-${id}`)
    try {
      fs.mkdirSync(dir, { recursive: true })
      const names = sanitizeFilenames(files.map(f => f.name))
      const count = { image: 0, file: 0 }
      const lines = []
      for (const [n, f] of files.entries()) {
        const target = path.join(dir, names[n])
        const got = await fetchFile({ id: request, n, target, timeoutMs: Math.max(1, deadline - now()) })
        if (got?.size !== f.size) throw new Error(`${names[n]} is incomplete`)
        const kind = String(f.type ?? '').startsWith('image/') ? 'image' : 'file'
        lines.push(`[${kind}${++count[kind]}] ${target}`)
      }
      if (now() > deadline) throw new Error('it took too long')
      return { dir, lines }
    } catch (e) {
      fs.rmSync(dir, { recursive: true, force: true })
      logger(`start: attachments failed: ${e.message}`)
      return { error: `could not fetch the attachments (${e.message}); nothing was started` }
    }
  }

  async function start({ dir, prompt, name, mode, model, effort } = {}, { deadline } = {}, attached = null) {
    if (deadline !== undefined && now() > deadline) return fail('expired', 'the request was too old to run')
    const cfg = loadConfigImpl()
    const r = resolveAllowed(dir, cfg)
    if (!r.ok) return deny(r.code, r.message)
    if (prompt !== undefined && (typeof prompt !== 'string' || prompt.length > MAX_PROMPT_CHARS)) return fail('bad_prompt', 'prompt is not valid text')
    if (name !== undefined && (typeof name !== 'string' || !NAME_RE.test(name))) return fail('bad_name', 'name is not valid')
    if (mode !== undefined && !MODES.has(mode)) return fail('bad_mode', 'mode must be headless or window')
    if (model !== undefined && (typeof model !== 'string' || !MODEL_RE.test(model))) return fail('bad_model', 'model is not valid')
    if (effort !== undefined && !EFFORTS.has(effort)) return fail('bad_effort', `effort must be one of ${[...EFFORTS].join(', ')}`)
    const running = active()
    if (running >= cfg.max_sessions) return fail('too_many_sessions', `already ${running} sessions running on this machine (limit ${cfg.max_sessions})`)

    const id = crypto.randomBytes(8).toString('hex')
    let want = mode ?? cfg.mode
    let cmd = null
    if (want === 'window') {
      try { cmd = terminalCommand({ id, dir: r.real, terminal: cfg.terminal, platform, tmux: platform === 'darwin' ? tmuxFind(cfg) : null }) } catch (e) { return fail('no_terminal', e.message) }
      if (cmd.headless) { want = 'headless'; cmd = null }            // no terminal on this machine
    }
    let text = (prompt && prompt.trim()) || r.entry?.prompt || ''
    if (want === 'headless' && !text && !attached) return fail('prompt_required', 'a headless session needs a prompt')

    const claudeSession = crypto.randomUUID()
    const title = sessionTitle({ name, prompt: text, dir: r.real })
    let filesDir = null
    if (attached) {
      downloading++
      let got
      try { got = await fetchStartFiles(id, attached.files, attached.request, deadline) } finally { downloading-- }
      if (got.error) return fail('files_failed', got.error)
      filesDir = got.dir
      text = `${text ? `${text}\n\n` : ''}Attached files, saved on this machine:\n${got.lines.join('\n')}`
    }
    const spec = {
      id, dir: r.real, mode: want, created_at: now(), claude_bin: cfg.claude_bin, claude_session: claudeSession, title,
      ...(name ? { name } : {}), ...(filesDir ? { files_dir: filesDir } : {}), ...(want === 'window' && text ? { prompt: text } : {}), ...resolveSettings(r.entry ?? {}, cfg), ...(model ? { model } : {}), ...(effort ? { effort } : {}),
    }
    writeJson(specFile(home, id), spec)

    if (want === 'headless') {
      saveState(id, { status: 'idle', runs: 0, queued: 0, first_done: false, daemon_pid: process.pid })
      live.set(id, { child: null, running: false, queue: [], answers: [], stopping: false, pid: null })
      pump(id, text)
      logger(`started session ${id} in ${r.real} (headless)`)
      const st = readJson(stateFile(home, id))
      return { ok: true, result: { id, dir: r.real, name: name ?? null, title, mode: 'headless', claude_session: claudeSession, status: 'running', ...(spec.model ? { model: spec.model } : {}), ...(spec.effort ? { effort: spec.effort } : {}), ...(st?.run_pid ? { pid: st.run_pid } : {}) } }
    }
    try {
      launch(cmd, { dir: r.real, spawnImpl, env })
    } catch (e) {
      if (filesDir) fs.rmSync(filesDir, { recursive: true, force: true })
      logger(`start: launch failed: ${e.message}`)
      return fail('launch_failed', e.message)
    }
    // the runner writes its state file as soon as it is up
    const until = now() + startWaitMs
    let st
    while (!(st = readJson(stateFile(home, id))) && Date.now() < until) await sleep(100)
    logger(`started session ${id} in ${r.real} (window)`)
    return { ok: true, result: { id, dir: r.real, name: name ?? null, title, mode: 'window', claude_session: claudeSession, status: st ? 'running' : 'starting', ...(spec.model ? { model: spec.model } : {}), ...(spec.effort ? { effort: spec.effort } : {}), ...(st ? { pid: st.claude_pid ?? st.runner_pid } : {}) } }
  }

  // ---- headless runs ----

  // Start a run (`text`, else the head of the queue) unless one is already going.
  function pump(id, text) {
    const l = live.get(id)
    const spec = loadSpec(id)
    if (!l || !spec || l.running || l.settling || closing) return
    if (l.limited) return           // out of usage: the queue waits for the reset (scheduleRetry)
    const next = text !== undefined ? text : l.queue.shift()
    if (next !== undefined) runOnce(id, spec, l, next)
  }

  // The account is out of usage until `resetsAt`: run the queue again at the reset + grace.
  function scheduleRetry(id, l, resetsAt) {
    if (l.timer) clearTimeout(l.timer)
    l.limited = true
    const wait = Math.max(0, resetsAt + limitRetryGraceMs - now())
    l.timer = setTimer(() => {
      l.timer = null; l.limited = false
      if (l.stopping || readJson(stateFile(home, id))?.status === 'stopped') return
      logger(`session ${id}: the usage limit should be reset, running ${l.queue.length} waiting message(s)`)
      pump(id)
    }, wait)
    l.timer.unref?.()
  }

  function runOnce(id, spec, l, text) {
    const st = readJson(stateFile(home, id)) ?? {}
    const first = !st.first_done
    const args = claudeRunArgs(spec, first)
    l.appliedTitle = spec.title && (first || spec.title_pending) ? spec.title : null      // a rename during the run stays pending
    const cmd = resolveClaudeCommand(loadConfigImpl().claude_bin || spec.claude_bin || 'claude', { env })      // the local config, as of now
    const full = [...cmd.prefix, ...args]
    // MESH_AGENTD_RUN=<the run's claude session id> marks a headless run of ours: its MCP server tells the hub to keep the session's
    // open asks when the run ends, but only when the value is its OWN session id, so a claude started inside the run (another id) does not.
    // start chose the id (--session-id) and every --resume keeps it, so it is known before the spawn.
    const opts = { cwd: spec.dir, env: { ...childEnv(env), ...(spec.claude_session ? { MESH_AGENTD_RUN: spec.claude_session } : {}) }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
    let child
    try {
      child = cmd.shell ? spawnImpl(cmdShimLine(cmd.command, full), [], { ...opts, shell: true }) : spawnImpl(cmd.command, full, opts)
    } catch (e) { return endRun(id, l, { error: `could not start claude: ${e.message}`, code: 127 }) }
    l.running = true; l.child = child; l.pid = child.pid ?? null
    saveState(id, { status: 'running', run_pid: l.pid, queued: l.queue.length, last_run_at: now() })
    let out = '', errText = '', over = false
    child.stdout?.on('data', d => { if (out.length < MAX_RUN_OUTPUT) out += d; else over = true })
    child.stderr?.on('data', d => { if (errText.length < 4000) errText += d })
    child.stdin?.on('error', () => {})
    child.stdin?.end(text)
    let done = false
    const finish = (code, signal, err) => {
      if (done) return
      done = true
      let json = null
      if (!over) { try { json = JSON.parse(out.trim().split('\n').filter(Boolean).pop() ?? '') } catch { json = null } }
      endRun(id, l, { code, signal, json, errText, err, text, rawOut: json ? '' : out.slice(-2000) })
    }
    child.once('error', e => finish(127, null, e))
    child.once('close', (code, signal) => finish(code, signal))
  }

  // Did this run end because the account is out of usage? -> { resets_at, kind, estimated, text } | null
  // The CLI's own error result is a one-line message; a longer result, or one the CLI did not flag as an error,
  // is the model's text (it may merely quote a limit message) and is not read.
  function runLimit({ json, errText, rawOut, error, err }) {
    const result = json?.is_error === true && typeof json.result === 'string' && json.result.length <= MAX_LIMIT_RESULT_CHARS ? json.result : null
    for (const c of [result, errText, rawOut, error, err?.message]) {
      if (typeof c !== 'string' || !c) continue
      const lim = limitFromText(c, now())
      if (lim) return lim
    }
    return null
  }

  function endRun(id, l, { code = 1, signal = null, json = null, errText = '', error = null, err = null, text, rawOut = '' }) {
    const interrupted = l.interrupting === true
    l.interrupting = false
    l.running = false; l.child = null; l.pid = null
    const prev = readJson(stateFile(home, id)) ?? {}
    const ok = !!json && json.type === 'result' && json.is_error !== true && code === 0
    // the conversation exists once claude answered under the id we chose (even with an error result)
    const created = json?.type === 'result' && json.session_id === loadSpec(id)?.claude_session
    // the run got part-way (claude took turns before the limit hit): its tool calls happened
    const advanced = json?.type === 'result' && Number(json.num_turns) > 0
    const stopped = l.stopping || prev.status === 'stopped'
    // an interrupted turn is never a usage limit: its kill says nothing about the account
    const lim = !interrupted && !ok && !stopped && typeof text === 'string' ? runLimit({ json, errText, rawOut, error, err }) : null
    const patch = { run_pid: null, runs: (prev.runs ?? 0) + 1, last_exit: code, ended_at: now(), queued: l.queue.length }
    if (typeof json?.result === 'string') patch.last_result = redact(json.result).slice(0, MAX_RESULT_CHARS)
    const spec = loadSpec(id)
    patch.limit_resets_at = null
    if (interrupted && !stopped) {
      // not a failure: the turn was cut short on purpose, the conversation stays resumable as idle
      patch.last_error = null
      patch.last_interrupted_at = now()
      patch.status = 'idle'
      patch.pending = l.queue.length ? l.queue.slice() : null
      // the queue was dropped (and counted) by interrupt(); whatever arrived since is a new message and stays queued
      const transcript = transcriptPath(spec)
      // the conversation exists: resume it next time; without a transcript the next run creates it (--session-id again)
      if (transcript && fs.existsSync(transcript)) patch.first_done = true
    } else {
      if (ok || created || advanced) patch.first_done = true
      if (ok && spec?.title_pending && l.appliedTitle === spec.title) { delete spec.title_pending; writeJson(specFile(home, id), spec) }
      if (ok) patch.last_error = null
      else if (!stopped) {
        const why = error ?? err?.message ?? (typeof json?.result === 'string' ? json.result : '') ?? ''
        patch.last_error = redact(String(why || errText || `claude exited with ${signal ?? code}`)).replace(/\s+/g, ' ').trim().slice(0, 300)
      }
      if (lim) {
        // not a failure of the session: the message goes back to the head of the queue and everything waits.
        // A run that got part-way is not repeated (its side effects would be): the retry continues the conversation.
        l.queue.unshift(advanced ? CONTINUE_PROMPT : text)
        Object.assign(patch, { status: 'idle', limit_resets_at: lim.resets_at, limit_kind: lim.kind, limit_estimated: lim.estimated, queued: l.queue.length, pending: l.queue.slice() })
      } else {
        patch.pending = null
        if (stopped) { patch.status = 'stopped'; l.queue.length = 0; l.answers.length = 0; patch.queued = 0; patch.answers = null }
        else if (!patch.first_done && !prev.first_done) { patch.status = 'failed'; patch.answers = null }      // the conversation never came to exist
        else patch.status = 'idle'
      }
    }
    saveState(id, patch)
    logger(`run of session ${id} ended (${signal ?? code}${ok ? '' : interrupted && !stopped ? ', interrupted' : ', failed'}${lim ? `, usage limit until ${new Date(lim.resets_at).toISOString()}` : ''})`)
    if (closing) return             // the run died with the agentd: queue / answers stay in the state file for the next one
    if (lim) scheduleRetry(id, l, lim.resets_at)
    // answers that arrived during the run (deliverAnswer): a run that consumed its ask has nothing to resume for
    if (patch.status === 'idle' && l.answers.length) settleAnswers(id, l, l.answers.splice(0))
    else if (!lim && patch.status === 'idle' && l.queue.length) pump(id)
    else if (patch.status !== 'idle') { l.answers.length = 0; live.delete(id) }
  }

  // claude's transcript of a session (<config dir>/projects/<dir with non-alphanumerics as ->/<claude session>.jsonl), or null
  const transcriptPath = spec => spec?.dir && spec.claude_session
    ? path.join(claudeConfigDir(env), 'projects', String(spec.dir).replace(/[^A-Za-z0-9]/g, '-'), `${spec.claude_session}.jsonl`)
    : null

  const answersState = l => (l.answers.length ? l.answers.map(a => ({ ask_id: a.askId, text: a.text, project: a.project })) : null)

  // The run is over. Of the answers that came in meanwhile, the ones whose ask is still `answered` (the run did not consume,
  // withdraw or outlive it) go to the HEAD of the queue, so the next run is the resume that carries them with no other
  // run in between that could consume them first; an ask the hub reports in any other state is dropped. A status the hub
  // cannot give (null: unreachable, not visible) delivers: a lost answer is worse than a resumed session that finds the
  // ask already consumed. `settling` holds back pump / send for the length of the hub calls, so nothing runs in between.
  async function settleAnswers(id, l, items) {
    l.settling = true
    try {
      const ready = []
      for (const it of items) {
        let st = null
        if (askStatus) { try { st = await askStatus({ askId: it.askId, project: it.project }) } catch { st = null } }
        if (typeof st === 'string' && st !== 'answered') { logger(`session ${id}: answer to ${it.askId} not delivered, the ask is ${st}`); continue }
        ready.push(it.text)
      }
      if (l.stopping || readJson(stateFile(home, id))?.status === 'stopped') ready.length = 0
      else if (closing) {             // shut down while asking the hub: nothing is decided, the answers stay for the next agentd
        l.answers.unshift(...items)
        saveState(id, { answers: answersState(l) })
        return
      }
      l.queue.unshift(...ready)
      saveState(id, { answers: answersState(l), queued: l.queue.length, ...(l.limited ? { pending: l.queue.slice() } : {}) })
      if (ready.length) logger(`session ${id}: ${ready.length} phone answer(s) received during the run go to the next resume`)
    } catch (e) {
      logger(`session ${id}: settling the answers failed: ${e.stack ?? e}`)
    } finally {
      l.settling = false
      // an answer that came in while we were asking the hub gets the same check (no run has started since)
      if (closing) { /* nothing starts */ } else if (l.answers.length && !l.stopping) settleAnswers(id, l, l.answers.splice(0))
      else pump(id)
    }
  }

  async function send({ id, text, mode } = {}, { deadline } = {}) {
    if (deadline !== undefined && now() > deadline) return fail('expired', 'the request was too old to run')
    if (typeof id !== 'string' || !SESSION_ID_RE.test(id)) return fail('bad_id', 'id is not valid')
    if (typeof text !== 'string' || !text.trim() || text.length > MAX_PROMPT_CHARS) return fail('bad_prompt', 'message is not valid text')
    if (mode !== undefined && mode !== 'queue' && mode !== 'interrupt') return fail('bad_mode', 'mode must be queue or interrupt')
    const spec = loadSpec(id)
    if (!spec) return deny('not_ours', 'this machine did not start that session')
    const st = readJson(stateFile(home, id)) ?? {}
    if (st.status === 'stopped' || fs.existsSync(stopFile(home, id))) return fail('session_stopped', 'that session was stopped')
    if (st.status === 'failed') return fail('session_failed', 'that session never started; start a new one')
    // an interactive claude holds the conversation: talk to it through the mesh, never run it a second time
    const h = spec.claude_session ? holder(spec.claude_session) : null
    if (h) {
      if (!router) return fail('session_busy', 'an interactive claude holds that session and no mesh route is available')
      const r = await router({ claudeSession: spec.claude_session, text })
      if (!r.ok) return fail(r.code ?? 'session_busy', r.message ?? 'an interactive claude holds that session and it is not reachable through the mesh')
      return { ok: true, result: { id, status: 'delivered', via: 'mesh', to: r.address } }
    }
    if (spec.mode === 'window') {
      const w = readJson(stateFile(home, id))
      if (w?.status === 'running' && alive(w.runner_pid)) return fail('session_busy', 'the session window is open but its claude is not reachable through the mesh')
    }
    // no live interactive process: continue it headless
    let l = live.get(id)
    if (!l) {
      const cfg = loadConfigImpl()
      if (active() >= cfg.max_sessions) return fail('too_many_sessions', `already ${active()} sessions running on this machine (limit ${cfg.max_sessions})`)
      l = { child: null, running: false, queue: [], answers: [], stopping: false, pid: null }
      live.set(id, l)
      if (!readJson(stateFile(home, id))) writeJson(stateFile(home, id), { status: 'idle', runs: 0, queued: 0, first_done: spec.mode === 'window', daemon_pid: process.pid })
      else saveState(id, { first_done: spec.mode === 'window' ? true : (st.first_done ?? false), status: 'idle' })
    }
    // interrupt mode: a headless run is going, so put the new message at the head of the queue (the queued
    // ones stay behind it) and cut the current turn short; endRun() then runs the new head under --resume.
    const going = l.running && l.pid && !(l.child && l.child.exitCode !== null && l.child.exitCode !== undefined)
    if (mode === 'interrupt' && spec.mode === 'headless' && going) {
      if (l.queue.length >= MAX_QUEUE) return fail('queue_full', `${MAX_QUEUE} messages are already waiting for that session`)
      l.queue.unshift(text)
      l.interrupting = true
      const queued = l.queue.length
      saveState(id, { queued })
      const pid = l.pid
      await killTree(pid)
      logger(`interrupted session ${id} (pid ${pid}) for a new message`)
      return { ok: true, result: { id, status: 'interrupting', queued } }
    }
    if (l.running || l.limited || l.settling) {
      if (l.queue.length >= MAX_QUEUE) return fail('queue_full', `${MAX_QUEUE} messages are already waiting for that session`)
      l.queue.push(text)
      saveState(id, { queued: l.queue.length, ...(l.limited ? { pending: l.queue.slice() } : {}) })
      const until = l.limited ? readJson(stateFile(home, id))?.limit_resets_at : 0
      return { ok: true, result: { id, status: 'queued', queued: l.queue.length, ...(until ? { limited: true, limit_resets_at: until } : {}) } }
    }
    pump(id, text)
    return { ok: true, result: { id, status: 'running', ...(l.pid ? { pid: l.pid } : {}) } }
  }

  // Branch an existing conversation into a new headless session (claude --fork-session). The source is only read:
  // its spec, state, queue and transcript are never touched, whether it is running, stopped or idle.
  async function fork({ id, text, name } = {}, { deadline } = {}) {
    if (deadline !== undefined && now() > deadline) return fail('expired', 'the request was too old to run')
    if (typeof id !== 'string' || !SESSION_ID_RE.test(id)) return fail('bad_id', 'id is not valid')
    if (typeof text !== 'string' || !text.trim() || text.length > MAX_PROMPT_CHARS) return fail('bad_prompt', 'text is not valid')
    if (name !== undefined && (typeof name !== 'string' || !NAME_RE.test(name))) return fail('bad_name', 'name is not valid')
    const source = loadSpec(id)
    if (!source) return deny('not_ours', 'agentd on this machine did not start that session, so it cannot branch it')
    const st = readJson(stateFile(home, id)) ?? {}
    if (st.status === 'failed') return fail('session_failed', 'that session never started; there is nothing to branch')
    const tp = transcriptPath(source)
    if (!st.first_done && !(tp && fs.existsSync(tp))) return fail('nothing_to_branch', 'that session has no conversation to branch yet')
    const cfg = loadConfigImpl()
    const r = resolveAllowed(source.dir, cfg)
    if (!r.ok) return deny(r.code, r.message)
    const running = active()
    if (running >= cfg.max_sessions) return fail('too_many_sessions', `already ${running} sessions running on this machine (limit ${cfg.max_sessions})`)

    const newId = crypto.randomBytes(8).toString('hex')
    const claudeSession = crypto.randomUUID()
    const branchName = name ?? `Branch of ${source.name ?? path.basename(r.real)}`
    const title = sessionTitle({ name: branchName, dir: r.real })
    // only model, effort and the folder of its attachments carry over from the source; permission_mode and allowed_tools are the local config's call,
    // exactly as in start()
    const settings = {}
    for (const k of ['model', 'effort', 'files_dir']) if (source[k] !== undefined) settings[k] = source[k]
    const local = resolveSettings(r.entry ?? {}, cfg)
    const spec = {
      id: newId, dir: r.real, mode: 'headless', created_at: now(), claude_bin: cfg.claude_bin, claude_session: claudeSession, title,
      ...(name ? { name } : {}), fork_from: source.claude_session, ...local, ...settings,
    }
    writeJson(specFile(home, newId), spec)
    saveState(newId, { status: 'idle', runs: 0, queued: 0, first_done: false, daemon_pid: process.pid })
    live.set(newId, { child: null, running: false, queue: [], answers: [], stopping: false, pid: null })
    pump(newId, text)
    logger(`forked session ${id} into ${newId} in ${r.real}`)
    return { ok: true, result: { id: newId, dir: r.real, name: name ?? null, title, mode: 'headless', claude_session: claudeSession, status: 'running', fork_of: id } }
  }

  // The common checks of the queue actions: ours, not stopped, and headless (only a headless session has a queue).
  function queueSession({ id } = {}) {
    if (typeof id !== 'string' || !SESSION_ID_RE.test(id)) return { err: fail('bad_id', 'id is not valid') }
    const spec = loadSpec(id)
    if (!spec) return { err: deny('not_ours', 'this machine did not start that session') }
    const st = readJson(stateFile(home, id))
    if (st?.status === 'stopped' || fs.existsSync(stopFile(home, id))) return { err: fail('session_stopped', 'that session was stopped') }
    if (spec.mode !== 'headless') return { err: fail('queue_unavailable', 'only a headless session has a queue') }
    return { id, spec, l: live.get(id) }
  }

  const queueItems = l => (l?.queue ?? []).map((text, index) => ({ index, text }))

  // The text at `index` only while it is still exactly what the phone saw; anything else means the queue moved.
  function queueAt(l, index, text) {
    if (!l || !Number.isInteger(index) || index < 0 || index >= l.queue.length || l.queue[index] !== text) return null
    return l.queue[index]
  }

  function queueList({ id } = {}) {
    const q = queueSession({ id })
    if (q.err) return q.err
    const l = q.l
    return { ok: true, result: { id, items: queueItems(l), running: l?.running === true, limited: l?.limited === true } }
  }

  function queueDrop({ id, index, text } = {}) {
    const q = queueSession({ id })
    if (q.err) return q.err
    const l = q.l
    if (queueAt(l, index, text) === null) return fail('queue_changed', 'the queue changed; reload')
    l.queue.splice(index, 1)
    saveState(id, { queued: l.queue.length, ...(l.limited ? { pending: l.queue.slice() } : {}) })
    return { ok: true, result: { id, text, queued: l.queue.length } }
  }

  // Move a queued message to the head of the queue, running it now: cut the current turn short if one is going.
  // A limited session waits for its reset (the queue stays as it is).
  async function queueNow({ id, index, text } = {}) {
    const q = queueSession({ id })
    if (q.err) return q.err
    const l = q.l
    if (queueAt(l, index, text) === null) return fail('queue_changed', 'the queue changed; reload')
    if (l.limited) return fail('limited', 'waiting for the usage reset')
    if (index !== 0) {
      const [item] = l.queue.splice(index, 1)
      l.queue.unshift(item)
    }
    const queued = l.queue.length
    saveState(id, { queued })
    const going = l.running && l.pid && !(l.child && l.child.exitCode !== null && l.child.exitCode !== undefined)
    if (!going) {
      pump(id)
      return { ok: true, result: { id, text, status: l.running ? 'running' : 'queued', queued: l.queue.length } }
    }
    l.interrupting = true
    const pid = l.pid
    await killTree(pid)
    logger(`interrupted session ${id} (pid ${pid}) to run a queued message now`)
    return { ok: true, result: { id, text, status: 'interrupting', pid, queued } }
  }

  // Rename from the phone. The one documented mechanism is `claude --name <title>` (shown in the /resume picker),
  // which a headless session applies on its next `-p` run. A conversation an interactive claude holds, or a
  // window session, cannot be renamed from here (a model cannot run /rename): rename it at the machine.
  async function rename({ id, name } = {}) {
    if (typeof id !== 'string' || !SESSION_ID_RE.test(id)) return fail('bad_id', 'id is not valid')
    if (typeof name !== 'string' || !NAME_RE.test(name)) return fail('bad_name', 'name is not valid')
    const spec = loadSpec(id)
    if (!spec) return deny('not_ours', 'this machine did not start that session')
    const st = readJson(stateFile(home, id))
    if (st?.status === 'stopped' || fs.existsSync(stopFile(home, id))) return fail('session_stopped', 'that session was stopped')
    if (spec.mode !== 'headless') return fail('rename_unavailable', 'a terminal-window session can only be renamed at the machine (/rename)')
    if (spec.claude_session && holder(spec.claude_session)) return fail('rename_unavailable', 'an interactive claude holds that session; rename it there (/rename)')
    const title = TITLE_PREFIX + name
    writeJson(specFile(home, id), { ...spec, name, title, title_pending: true })
    return { ok: true, result: { id, title, status: 'pending' } }
  }

  // Model / effort of an existing session, from the phone. A headless session reads its spec at every run, so the
  // change applies from the next send (a run in progress is not touched). null or "" clears a field (the CLI default).
  // A window session's interactive claude is already running with its flags: change it there (/model, /effort).
  async function configure({ id, model, effort } = {}) {
    if (typeof id !== 'string' || !SESSION_ID_RE.test(id)) return fail('bad_id', 'id is not valid')
    if (model === undefined && effort === undefined) return fail('bad_params', 'model or effort is required')
    const clear = v => v === null || v === ''
    if (model !== undefined && !clear(model) && (typeof model !== 'string' || !MODEL_RE.test(model))) return fail('bad_model', 'model is not valid')
    if (effort !== undefined && !clear(effort) && !EFFORTS.has(effort)) return fail('bad_effort', `effort must be one of ${[...EFFORTS].join(', ')}`)
    const spec = loadSpec(id)
    if (!spec) return deny('not_ours', 'this machine did not start that session')
    const st = readJson(stateFile(home, id))
    if (st?.status === 'stopped' || fs.existsSync(stopFile(home, id))) return fail('session_stopped', 'that session was stopped')
    if (spec.mode !== 'headless') return fail('window_live', 'a window session changes model at the machine (/model, /effort)')
    const next = { ...spec }
    for (const [k, v] of [['model', model], ['effort', effort]]) {
      if (v === undefined) continue
      if (clear(v)) delete next[k]
      else next[k] = v
    }
    writeJson(specFile(home, id), next)
    return { ok: true, result: { id, model: next.model ?? null, effort: next.effort ?? null } }
  }

  async function stop({ id } = {}) {
    if (typeof id !== 'string' || !SESSION_ID_RE.test(id)) return fail('bad_id', 'id is not valid')
    const spec = loadSpec(id)
    if (!spec) return deny('not_ours', 'this machine did not start that session')
    const st = readJson(stateFile(home, id))
    if (spec.mode === 'headless') {
      if (!st || st.status === 'stopped') return fail('not_running', 'that session is not running')
      const l = live.get(id)
      fs.writeFileSync(stopFile(home, id), String(now()), { mode: 0o600 })
      saveState(id, { status: 'stopped', queued: 0 })
      if (l) { l.stopping = true; l.queue.length = 0; l.answers.length = 0; if (l.timer) { clearTimeout(l.timer); l.timer = null } }
      saveState(id, { pending: null, answers: null, limit_resets_at: null })
      const pid = l?.running ? l.pid : null
      if (pid) await killTree(pid)
      logger(`stopped session ${id}${pid ? ` (pid ${pid})` : ''}`)
      return { ok: true, result: { id, status: 'stopping', ...(pid ? { pid } : {}) } }
    }
    if (!st || st.status !== 'running' || !alive(st.runner_pid)) return fail('not_running', 'that session is not running')
    const pid = Number.isInteger(st.claude_pid) ? st.claude_pid : st.runner_pid
    fs.writeFileSync(stopFile(home, id), String(now()), { mode: 0o600 })
    await killTree(pid)
    logger(`stopped session ${id} (pid ${pid})`)
    return { ok: true, result: { id, status: 'stopping', pid } }
  }

  function readProcessImage(pid) {
    const [cmd, args] = platform === 'win32'
      ? ['tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH']]
      : ['ps', ['-o', 'comm=', '-p', String(pid)]]
    return new Promise(resolve => {
      try {
        execFileImpl(cmd, args, { timeout: 5000, windowsHide: true, encoding: 'utf8' }, (err, stdout) => {
          if (err) return resolve('')
          const line = String(stdout ?? '').split(/\r?\n/).find(l => l.trim()) ?? ''
          if (!line) return resolve('')
          if (platform === 'win32') {
            const first = line.trim().split(',')[0]?.trim() ?? ''
            return resolve(first.startsWith('"') && first.endsWith('"') ? first.slice(1, -1) : (first.startsWith('"') ? '' : first))
          }
          resolve(path.posix.basename(line.trim().replace(/\\/g, '/')))
        })
      } catch { resolve('') }
    })
  }

  // The real start of a process, to tell a live registry record from a stale one whose pid was reused.
  // win32: the creation time as a FILETIME string (compare with rec.procStart); POSIX: ms since the epoch (compare with rec.startedAt).
  // null when the lookup fails.
  function readProcessStart(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve(null)
    const [cmd, args] = platform === 'win32'
      ? ['powershell', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid}).StartTime.ToFileTimeUtc()`]]
      : ['ps', ['-o', 'lstart=', '-p', String(pid)]]
    return new Promise(resolve => {
      try {
        execFileImpl(cmd, args, { timeout: 10000, windowsHide: true, encoding: 'utf8', env: { ...env, LC_ALL: 'C' } }, (err, stdout) => {
          if (err) return resolve(null)
          const text = String(stdout ?? '').trim()
          if (platform === 'win32') return resolve(/^\d+$/.test(text) ? text : null)
          const ms = Date.parse(text)
          resolve(Number.isFinite(ms) ? ms : null)
        })
      } catch { resolve(null) }
    })
  }

  // Fail safe: a record with no identity field, or one that does not match the live process, is never trusted.
  async function sameProcess(rec) {
    const actual = await (processStart ?? readProcessStart)(rec.pid)
    if (actual === null || actual === undefined) return false
    if (platform === 'win32') return typeof rec.procStart === 'string' && /^\d+$/.test(rec.procStart) && String(actual) === rec.procStart
    return Number.isFinite(rec.startedAt) && Number.isFinite(actual) && Math.abs(actual - rec.startedAt) <= PROC_START_SLACK_MS
  }

  async function stopTerminal({ claude_session } = {}, { deadline } = {}) {
    const expired = () => deadline !== undefined && now() > deadline
    if (expired()) return fail('expired', 'the request was too old to run')
    if (typeof claude_session !== 'string' || !UUID_RE.test(claude_session)) return deny('bad_request', 'claude_session must be a UUID')
    // an agentd session with this conversation: stop() first; a terminal claude can hold it too (a --resume of a stopped one)
    const spec = sessions().find(s => s.claude_session === claude_session)
    let first = null
    if (spec) {
      first = await stop({ id: spec.id })
      if (!first.ok && first.code !== 'not_running') return first
    }
    const stoppedPid = first?.result?.pid
    const hits = []
    for (const rec of scanHolders(claude_session, { excludeSelf: true })) {
      if (rec.pid !== stoppedPid && await sameProcess(rec)) hits.push(rec)
    }
    if (hits.length === 0) return first ?? deny('not_found', 'Session is not running')
    if (hits.length > 1) return first?.ok ? first : deny('ambiguous', 'Could not find the session process')
    const rec = hits[0]
    const image = await readProcessImage(rec.pid)
    if (!CLAUDE_IMAGE_RE.test(image)) return first?.ok ? first : deny('not_claude', 'Could not find the session process')
    if (expired()) return fail('expired', 'the request was too old to run')
    const code = await killTree(rec.pid)
    // taskkill from a Medium agentd fails on a High (elevated terminal) process: kill it from an elevated child, only for a live pid.
    // The child checks the process identity while it holds the handle. Its time comes out of the request's deadline.
    if (platform === 'win32' && code !== 0 && alive(rec.pid)) {
      const budget = deadline === undefined ? 15000 : deadline - now() - KILL_CONFIRM_MS
      if (budget < 1000) return fail('expired', 'the request was too old to run')
      const r = await elevatedKillImpl(rec.pid, rec.procStart, { execFileImpl, timeoutMs: Math.min(15000, budget) })
      logger(`elevated kill of terminal session ${claude_session} (pid ${rec.pid}): ${r}`)
      if (r === 'prompt') return fail('access_denied', 'The session runs as administrator. Stop it at the PC.')
      if (r === 'mismatch') return deny('not_found', 'Session is not running')
    }
    const until = Date.now() + KILL_CONFIRM_MS
    while (alive(rec.pid) && Date.now() < until) await sleep(100)
    if (alive(rec.pid)) return fail('still_running', 'The session process did not end')
    logger(`stopped terminal session ${claude_session} (pid ${rec.pid})`)
    return { ok: true, result: { ok: true, pid: rec.pid, name: rec.name ?? null } }
  }

  // Lift the stop mark so the session can be sent to again (the phone's "resume", passkey-gated on the hub). It only
  // clears marks and never starts a process: the next send runs `claude -p --resume` as usual.
  async function resume({ id } = {}, { deadline } = {}) {
    if (deadline !== undefined && now() > deadline) return fail('expired', 'the request was too old to run')
    if (typeof id !== 'string' || !SESSION_ID_RE.test(id)) return fail('bad_id', 'id is not valid')
    const spec = loadSpec(id)
    if (!spec) return deny('not_ours', 'this machine did not start that session')
    const st = readJson(stateFile(home, id)) ?? {}
    if (st.status === 'failed') return fail('session_failed', 'that session never started; start a new one')
    const statusNow = () => sessionStatus(home, spec, { now, alive, running: i => live.get(i)?.running === true }).status
    if (!fs.existsSync(stopFile(home, id)) && st.status !== 'stopped') return { ok: true, result: { id, status: statusNow(), resumed: false } }
    const l = live.get(id)
    if (l?.running || l?.settling) return fail('session_busy', 'the stopped run is still ending; try again in a moment')
    if (spec.mode === 'headless' && alive(st.run_pid)) return fail('session_busy', 'the stopped run is still ending; try again in a moment')
    if (spec.mode !== 'headless' && st.status === 'running' && alive(st.runner_pid)) return fail('session_busy', 'the stopped session is still ending; try again in a moment')
    try { fs.unlinkSync(stopFile(home, id)) } catch (e) { if (e?.code !== 'ENOENT') throw e }
    live.delete(id)
    if (spec.mode === 'headless') {
      // a stop during the first run leaves first_done false although the conversation exists: --session-id again would be refused
      const tp = transcriptPath(spec)
      saveState(id, { status: 'idle', queued: 0, pending: null, answers: null, limit_resets_at: null, ...(!st.first_done && tp && fs.existsSync(tp) ? { first_done: true } : {}) })
    }
    logger(`resumed session ${id}`)
    return { ok: true, result: { id, status: spec.mode === 'headless' ? 'idle' : statusNow(), resumed: true } }
  }

  // Kill only the run in progress: the session stays resumable (no stop file, status idle) and the next send
  // runs `claude -p --resume` as usual. Unlike stop, nothing marks the session as stopped.
  async function interrupt({ id } = {}, { deadline } = {}) {
    if (deadline !== undefined && now() > deadline) return fail('expired', 'the request was too old to run')
    if (typeof id !== 'string' || !SESSION_ID_RE.test(id)) return fail('bad_id', 'id is not valid')
    const spec = loadSpec(id)
    if (!spec) return deny('not_ours', 'this machine did not start that session')
    if (spec.mode !== 'headless') return fail('interrupt_unavailable', 'only a headless session can be interrupted from here')
    const st = readJson(stateFile(home, id))
    if (st?.status === 'stopped' || fs.existsSync(stopFile(home, id))) return fail('session_stopped', 'that session was stopped')
    const l = live.get(id)
    if (!l || !l.running || !l.pid || (l.child && l.child.exitCode !== null && l.child.exitCode !== undefined)) return fail('not_running', 'no turn is running in that session')
    l.interrupting = true
    const dropped = l.queue.length + l.answers.length
    l.queue.length = 0
    l.answers.length = 0
    if (l.timer) { clearTimeout(l.timer); l.timer = null }
    saveState(id, { queued: 0, pending: null, answers: null })
    const pid = l.pid
    await killTree(pid)
    logger(`interrupted session ${id} (pid ${pid})`)
    return { ok: true, result: { id, status: 'interrupting', pid, dropped } }
  }

  // By pid only. Windows: taskkill /PID <pid> /T /F (the process and its children, the MCP servers; a console
  // program has no window to close, so the polite form never works); elsewhere SIGTERM, then SIGKILL after
  // the grace period.
  async function killTree(pid) {
    if (platform === 'win32') {
      // -> the taskkill exit code (0 = done; a spawn error = -1)
      return new Promise(resolve => execFileImpl('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, err => resolve(err ? (typeof err.code === 'number' ? err.code : -1) : 0)))
    }
    try { killImpl(pid, 'SIGTERM') } catch { return }
    const until = Date.now() + stopGraceMs
    while (alive(pid) && Date.now() < until) await sleep(100)
    if (alive(pid)) { try { killImpl(pid, 'SIGKILL') } catch { /* gone */ } }
  }

  // ---- away flag ----

  function awayState(file) {
    let st
    try { st = fs.lstatSync(file) } catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return { away: false }; throw e }
    if (!st.isFile()) throw Object.assign(new Error('not a regular file'), { code: 'ENOTFILE' })
    let since
    try { const t = fs.readFileSync(file, 'utf8').trim(); if (/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(t) && Number.isFinite(Date.parse(t))) since = t } catch { /* the file is the flag; the time is a courtesy */ }
    return { away: true, ...(since ? { since } : {}) }
  }
  const awayFail = (what, e) => fail('away_failed', `could not ${what} the away flag (${e.code ?? 'error'})`)

  function awayStatus() {
    try { return { ok: true, result: awayState(awayFile(homeDir())) } } catch (e) { return awayFail('read', e) }
  }

  // on: create the file (mkdir -p the state directory; content = the ISO time; an existing flag keeps its time).
  // off: delete it (already gone is fine).
  function awaySet({ on } = {}, { deadline } = {}) {
    if (deadline !== undefined && now() > deadline) return fail('expired', 'the request was too old to run')
    if (typeof on !== 'boolean') return fail('bad_on', 'on must be true or false')
    const file = awayFile(homeDir())
    try {
      if (on) {
        fs.mkdirSync(path.dirname(file), { recursive: true })
        try { fs.writeFileSync(file, new Date(now()).toISOString(), { flag: 'wx' }) } catch (e) { if (e.code !== 'EEXIST') throw e }
      } else {
        try { fs.unlinkSync(file) } catch (e) { if (e.code !== 'ENOENT') throw e }
      }
      const out = awayState(file)
      logger(`away: ${out.away ? 'on' : 'off'}`)
      return { ok: true, result: out }
    } catch (e) { return awayFail(on ? 'set' : 'clear', e) }
  }

  // ---- owner modes (night / perm given) ----
  // The away rules per file (fixed path, ISO time in it, an existing file keeps its time, not a regular file is an
  // error, OFF on a missing file is fine), plus a maximum age: an older file reads as off and is deleted.
  function modeState(mode, file) {
    let st
    try { st = fs.lstatSync(file) } catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return {}; throw e }
    if (!st.isFile()) throw Object.assign(new Error('not a regular file'), { code: 'ENOTFILE' })
    let since, at = st.mtimeMs
    try {
      const t = fs.readFileSync(file, 'utf8').trim()
      if (/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(t) && Number.isFinite(Date.parse(t))) { since = t; at = Date.parse(t) }
    } catch { /* no readable time: the file mtime decides the age */ }
    if (now() - at > MODE_MAX_AGE_MS[mode]) {
      try { fs.unlinkSync(file) } catch { /* best effort */ }
      return {}
    }
    return { on: true, ...(since ? { since } : {}) }
  }
  const modeFail = (what, mode, e) => fail('mode_failed', `could not ${what} the ${mode} flag (${e.code ?? 'error'})`)

  function modeStatus() {
    const home = homeDir()
    const out = {}
    for (const mode of OWNER_MODES) {
      let s
      try { s = modeState(mode, modeFile(mode, home)) } catch (e) { return modeFail('read', mode, e) }
      out[mode] = !!s.on
      if (s.since) out[`${mode}_since`] = s.since
    }
    return { ok: true, result: out }
  }

  // night on: both files (night implies perm given). night off: both go. perm on / off: only perm-given.
  function modeSet({ mode, on } = {}, { deadline } = {}) {
    if (!OWNER_MODES.includes(mode)) return fail('bad_mode', 'mode must be night or perm')
    if (typeof on !== 'boolean') return fail('bad_on', 'on must be true or false')
    if (deadline !== undefined && now() > deadline) return fail('expired', 'the request was too old to run')
    const home = homeDir()
    const modes = mode === 'night' ? OWNER_MODES : ['perm']
    const at = new Date(now()).toISOString()
    try {
      for (const m of modes) {
        const file = modeFile(m, home)
        if (on) {
          fs.mkdirSync(path.dirname(file), { recursive: true })
          modeState(m, file)          // drops an expired file first, so ON starts a new period
          try { fs.writeFileSync(file, at, { flag: 'wx' }) } catch (e) { if (e.code !== 'EEXIST') throw e }
          modeState(m, file)          // an existing file at the path must still be a regular file
        } else {
          try { fs.unlinkSync(file) } catch (e) { if (e.code !== 'ENOENT') throw e }
        }
      }
    } catch (e) { return modeFail(on ? 'set' : 'clear', mode, e) }
    const out = modeStatus()
    if (!out.ok) return out
    logger(`mode: ${mode} ${on ? 'on' : 'off'}`)
    return out
  }

  // ---- night board (night-board.py status / cancel) ----
  function nightStatus() {
    let raw
    try { raw = JSON.parse(fs.readFileSync(nightBoardFile(homeDir(), env), 'utf8')) } catch { return { ok: true, result: { active: false } } }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: true, result: { active: false } }
    if (raw.closed !== false) return { ok: true, result: { active: false } }
    if (typeof raw.started !== 'number' || !Number.isFinite(raw.started)) return { ok: true, result: { active: false } }
    const started = Math.round(raw.started * 1000)
    if (now() - started >= NIGHT_BOARD_MAX_AGE_MS) return { ok: true, result: { active: false } }
    const shutdown_at = typeof raw.shutdown_at === 'number' && Number.isFinite(raw.shutdown_at) ? Math.round(raw.shutdown_at * 1000) : null
    const sessions = []
    if (Array.isArray(raw.sessions)) {
      for (const s of raw.sessions) {
        if (sessions.length >= NIGHT_BOARD_MAX_SESSIONS) break
        if (!s || typeof s !== 'object' || Array.isArray(s)) continue
        sessions.push({
          name: cleanStr(s.name, 200) ?? '',
          state: cleanStr(s.state, 200) ?? '',
          note: cleanStr(s.note, 200) ?? '',
          summary: cleanStr(s.summary, 200) ?? '',
        })
      }
    } else if (raw.sessions && typeof raw.sessions === 'object') {
      for (const [key, s] of Object.entries(raw.sessions)) {
        if (sessions.length >= NIGHT_BOARD_MAX_SESSIONS) break
        if (!s || typeof s !== 'object' || Array.isArray(s)) continue
        sessions.push({
          name: cleanStr(s.name ?? key, 200) ?? '',
          state: cleanStr(s.state, 200) ?? '',
          note: cleanStr(s.note, 200) ?? '',
          summary: cleanStr(s.summary, 200) ?? '',
        })
      }
    }
    return {
      ok: true,
      result: {
        active: true,
        id: cleanStr(raw.id, 200) ?? '',
        started,
        shutdown: cleanStr(raw.shutdown, 200) ?? '',
        shutdown_at,
        gate: cleanStr(raw.gate, 200) ?? '',
        sessions,
      },
    }
  }

  async function nightCancel({ deadline } = {}) {
    if (deadline !== undefined && now() > deadline) return fail('expired', 'the request was too old to run')
    const home = homeDir()
    const script = nightBoardScript(home)
    let st
    try { st = fs.statSync(script) } catch { st = null }
    if (!st?.isFile()) return fail('unsupported', 'night-board is not installed on this machine')
    const r = await nightRunner(script, { cwd: home, timeoutMs: NIGHT_CANCEL_TIMEOUT_MS, platform, execFileImpl })
    logger(`night: cancel by phone exit=${r.code}`)
    if (r.code === 0) {
      const cur = nightStatus()
      return { ok: true, result: { ...cur.result, cancelled: true } }
    }
    if (r.code === 3) return { ok: true, result: { active: false, cancelled: false } }
    const msg = cleanStr(r.stderr, 200)?.trim() || (r.error === 'timeout' ? 'night-board cancel timed out' : r.error === 'not_found' ? 'python3 was not found' : `night-board cancel failed (exit ${r.code})`)
    return fail('cancel_failed', msg)
  }

  // ---- same-machine delivery of a phone answer to an ask (hub/meshd.js deliverAnswer) ----
  // The only way this agentd reaches a session without the mesh is the one `send` already uses: a headless session it
  // started (claude -p --resume). So: the claude session id must belong to one of OUR sessions, no interactive claude
  // may hold it (the mesh message reaches that one better). While a run is going the session may read its answer itself
  // (ask_wait / ask_get) and consume the ask, so the answer waits for the run's end: it is kept (state file too) and when the run
  // ends settleAnswers asks the hub for the ask's status and resumes the session only if the ask is still `answered`. That needs
  // the ask id (the `ask_id` param, else the one in the hub's answer text) and an askStatus; without them a running session is
  // `session_running` and the hub queues the ordinary mesh message. Anything else that is an error does the same.
  // The claude session id comes from the hub registry, which the asking session itself supplied (session ids are public), so
  // it is not trusted alone: the local lineage record of the asking mesh session name (<mesh home>/sessions/<name>.json,
  // written by the MCP server that holds the name, on this machine) must name the SAME claude session. A session that
  // registered with somebody else's session id has no such record and gets not_ours.
  async function deliverAnswer({ claude_session: claudeSession, mesh_session: meshSession, text, ask_id: askParam } = {}, { deadline } = {}) {
    if (deadline !== undefined && now() > deadline) return fail('expired', 'the request was too old to run')
    if (typeof claudeSession !== 'string' || !CLAUDE_SESSION_RE.test(claudeSession)) return fail('bad_session', 'claude_session is not valid')
    if (typeof text !== 'string' || !text.trim() || text.length > MAX_PROMPT_CHARS) return fail('bad_prompt', 'text is not valid')
    if (typeof meshSession !== 'string' || !SESSION_RE.test(meshSession)) return fail('bad_session', 'mesh_session is not valid')
    const ours = sessions().find(s => s.claude_session === claudeSession)
    if (!ours) return fail('not_ours', 'this machine did not start that session')
    if (readLineage(meshDir, meshSession)?.session_id !== claudeSession) return fail('not_ours', 'that mesh session is not recorded on this machine as running that claude session')
    if (holder(claudeSession)) return fail('interactive', 'an interactive claude holds that session; the mesh reaches it')
    const running = live.get(ours.id)
    if (running?.running || running?.settling) {
      const askId = typeof askParam === 'string' ? askParam : ASK_IN_ANSWER_RE.exec(text)?.[1]
      if (!askId || !ASK_ID_RE.test(askId) || !askStatus) return fail('session_running', 'the session is running and reads the answer itself')
      if (running.answers.length >= MAX_QUEUE) return fail('queue_full', `${MAX_QUEUE} answers are already waiting for that session`)
      const queued = running.answers.find(a => a.askId === askId)
      if (queued) {
        // a changed answer (hub reanswer) for an ask still waiting: the run's end must resume with the latest text
        if (queued.text !== text) { queued.text = text; saveState(ours.id, { answers: answersState(running) }) }
      } else {
        running.answers.push({ askId, text, project: projectRoot(loadSpec(ours.id)?.dir ?? '.') })
        saveState(ours.id, { answers: answersState(running) })
      }
      return { ok: true, result: { delivered: true, via: 'queue', id: ours.id, status: 'queued', queued: running.answers.length } }
    }
    const r = await send({ id: ours.id, text }, { deadline })
    if (!r.ok) return r
    return { ok: true, result: { delivered: true, via: 'resume', id: ours.id, status: r.result.status } }
  }

  // The base of a read-only view: the same directory check as a start, everything else is relative to it.
  function viewBase(params) {
    const r = resolveAllowed(params?.dir, loadConfigImpl())
    return r.ok ? { base: r.real } : { err: deny(r.code, r.message) }
  }

  async function handle(action, params = {}, ctx = {}) {
    try {
      switch (action) {
        case 'list_dirs': return listDirs()
        case 'browse': { const r = browseDir(params.path, loadConfigImpl(), { home: homeDir() }); return r.ok ? r : deny(r.code, r.message) }
        case 'repo_status': { const b = viewBase(params); return b.err ?? await repoStatus(b.base, { execFile: execFileImpl }) }
        case 'repo_diff': { const b = viewBase(params); return b.err ?? await repoDiff(b.base, params.path, { execFile: execFileImpl }) }
        case 'fs_list': { const b = viewBase(params); return b.err ?? fsList(b.base, params.path, { execFile: execFileImpl }) }
        case 'fs_read': { const b = viewBase(params); return b.err ?? fsRead(b.base, params.path, { execFile: execFileImpl }) }
        case 'list_sessions': return { ok: true, result: { sessions: sessions() } }
        case 'start': return await start(params, ctx)
        case 'start_files': {
          const { files, ...rest } = params
          if (!fetchFile || !ctx.request || !Array.isArray(files) || !files.length || files.length > 10 ||
            !files.every(f => f && typeof f.name === 'string' && Number.isInteger(f.size))) return fail('bad_files', 'the attachments are not valid')
          return await start(rest, ctx, { files, request: ctx.request })
        }
        case 'send': return await send(params, ctx)
        case 'fork': return await fork(params, ctx)
        case 'queue_list': return queueList(params)
        case 'queue_drop': return queueDrop(params)
        case 'queue_now': return await queueNow(params, ctx)
        case 'rename': return await rename(params)
        case 'configure': return await configure(params)
        case 'stop': return await stop(params)
        case 'stop_terminal': return await stopTerminal(params, ctx)
        case 'interrupt': return await interrupt(params, ctx)
        case 'resume': return await resume(params, ctx)
        case 'away_set': return awaySet(params, ctx)
        case 'away_status': return awayStatus()
        case 'mode_set': return modeSet(params, ctx)
        case 'mode_status': return modeStatus()
        case 'night_status': return nightStatus()
        case 'night_cancel': return await nightCancel(ctx)
        case 'deliver_answer': return await deliverAnswer(params, ctx)
        case 'worker_submit': return await worker.submit(params, ctx)
        case 'worker_status': return worker.status(params, ctx)
        case 'worker_cancel': return await worker.cancel(params, ctx)
        default: return fail('bad_action', 'unknown action')
      }
    } catch (e) {
      logger(`${action} failed: ${e.stack ?? e}`)
      return fail('internal', 'the agentd could not do that')
    }
  }

  // runs still going when the agentd ends are stopped with it (their children would otherwise outlive the parent)
  async function shutdown() {
    closing = true
    for (const [id, l] of live) { if (l.running && l.pid) { l.stopping = false; await killTree(l.pid) } }
    await worker.shutdown()
  }

  // Sessions that were mid-run when a previous agentd process died are idle again (the run is gone).
  function recover() {
    for (const s of sessions()) {
      if (s.mode !== 'headless') continue
      const st = readJson(stateFile(home, s.id))
      if (st?.status === 'running' && !alive(st.run_pid)) saveState(s.id, { status: 'idle', run_pid: null, queued: 0 })
      // waiting for a usage reset when the previous agentd process ended: the waiting messages come back
      else if (st?.limit_resets_at && st.status === 'idle' && Array.isArray(st.pending) && st.pending.length && !fs.existsSync(stopFile(home, s.id))) {
        const l = { child: null, running: false, queue: st.pending.filter(t => typeof t === 'string').slice(0, MAX_QUEUE + 1), answers: [], stopping: false, pid: null, limited: true, timer: null }
        live.set(s.id, l)
        scheduleRetry(s.id, l, st.limit_resets_at)
      }
    }
  }
  recover()

  // Phone answers that were waiting for a run's end when the previous agentd process ended. Called by the daemon after its
  // first register(), not from createAgent: the status check needs the hub token. A session whose recorded run pid is still
  // alive (an orphan of the old agentd) is skipped, its answers stay in the state file: a resume would run a second claude
  // next to it.
  function recoverAnswers() {
    if (closing) return
    for (const s of sessions()) {
      if (s.mode !== 'headless') continue
      const st = readJson(stateFile(home, s.id))
      const waiting = Array.isArray(st?.answers) ? st.answers.filter(a => a && ASK_ID_RE.test(a.ask_id) && typeof a.text === 'string' && typeof a.project === 'string').slice(0, MAX_QUEUE).map(a => ({ askId: a.ask_id, text: a.text, project: a.project })) : []
      if (!waiting.length || st.status === 'stopped' || st.status === 'failed' || fs.existsSync(stopFile(home, s.id))) continue
      if (st.status === 'running' && alive(st.run_pid)) { logger(`session ${s.id}: its run (pid ${st.run_pid}) is still alive; the waiting phone answer(s) stay stored`); continue }
      let l = live.get(s.id)
      if (!l) { l = { child: null, running: false, queue: [], answers: [], stopping: false, pid: null }; live.set(s.id, l) }
      if (l.running || l.settling) { for (const a of waiting) if (!l.answers.some(x => x.askId === a.askId) && l.answers.length < MAX_QUEUE) l.answers.push(a); continue }
      settleAnswers(s.id, l, waiting)
    }
  }

  return { handle, listDirs, sessions, start, send, fork, rename, configure, stop, awaySet, awayStatus, modeSet, modeStatus, nightStatus, nightCancel, deliverAnswer, recoverAnswers, shutdown, home, worker }
}

// ---- running claude ---------------------------------------------------------------------------------------

// claude's own environment must not inherit another session's identity (the agentd may have been started
// from inside a Claude Code session).
const STRIP_ENV = new Set(['CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT', 'MESH_SESSION', 'MESH_AGENTD_RUN'])
export const childEnv = env => Object.fromEntries(Object.entries(env).filter(([k]) => !STRIP_ENV.has(k.toUpperCase())))

// Code Mode for the interactive claude of a window session, with the rule of the owner's `claude` shell function: a value
// already in the environment wins; else 0 when ~/.claude/state/codemode.off exists, else 1. Claude Code keeps the mode
// per session: a session started without Code Mode always resumes without it. Headless runs (-p) get no REPL either way.
const CODE_MODE_VAR = 'CLAUDE_CODE_EXPERIMENTAL_CODE_MODE'
export function codeModeEnv(env, { userHome = os.homedir(), exists = fs.existsSync } = {}) {
  if (Object.keys(env).some(k => k.toUpperCase() === CODE_MODE_VAR)) return env
  const off = exists(path.join(userHome, '.claude', 'state', 'codemode.off'))
  return { ...env, [CODE_MODE_VAR]: off ? '0' : '1' }
}

// The askStatus option of createAgent over the hub: GET /v1/asks/get as this agentd's own mesh session, naming the run's
// project (the hub shows an ask to its own session or to a session of the same node that names the ask's project).
// `call(method, path, body, opts)` is the hub client's; `headers()` the session's token headers. null = unknown.
export function hubAskStatus({ call, session, headers, signal }) {
  return async ({ askId, project }) => {
    try {
      const r = await call('GET', `/v1/asks/get?session=${encodeURIComponent(session)}&ask_id=${encodeURIComponent(askId)}&project=${encodeURIComponent(project)}`, undefined, { headers: headers(), signal })
      return typeof r?.status === 'string' ? r.status : null
    } catch { return null }
  }
}

function settingsArgs(spec) {
  const args = []
  if (spec.model) args.push('--model', spec.model)
  if (spec.effort) args.push('--effort', spec.effort)
  if (spec.permission_mode) args.push('--permission-mode', spec.permission_mode)
  if (spec.allowed_tools?.length) args.push('--allowedTools', spec.allowed_tools.join(','))
  if (spec.files_dir) args.push('--add-dir', spec.files_dir)      // the start's attachments are outside the session's directory
  return args
}

// One headless run: the prompt comes on stdin. The first run creates the conversation under the id the agentd
// chose (and names it), later runs continue it. A fork's first run branches the source conversation into the new
// id instead (`--fork-session` with `--session-id`; later runs are the normal resume of the new id).
export function claudeRunArgs(spec, first) {
  const args = ['-p', '--output-format', 'json']
  if (first) {
    if (spec.fork_from) args.push('--resume', spec.fork_from, '--fork-session', '--session-id', spec.claude_session)
    else args.push('--session-id', spec.claude_session)
  } else args.push('--resume', spec.claude_session)
  // the name is set on the first run, and again on the first run after a rename from the phone (the official way
  // to rename a conversation without a terminal: `claude --name` on a resumed run, stored as a new custom-title)
  if (spec.title && (first || spec.title_pending)) args.push('--name', spec.title)
  return [...args, ...settingsArgs(spec)]
}

// Arguments for the interactive claude in a window. The prompt is one argv element, first (a variadic option
// would otherwise swallow it); a leading '-' would be read as a flag, so it gets a space in front.
export function claudeArgs(spec) {
  const args = []
  if (spec.prompt) args.push(spec.prompt.startsWith('-') ? ` ${spec.prompt}` : spec.prompt)
  if (spec.claude_session) args.push('--session-id', spec.claude_session)
  args.push('--name', spec.title ?? (spec.name ? TITLE_PREFIX + spec.name : TITLE_PREFIX + path.basename(spec.dir ?? 'session')))
  return [...args, ...settingsArgs(spec)]
}

// `mesh-agentd run-session <id>`: what runs inside the terminal window.
export function runSession(id, { home = agentdHome(), env = process.env, spawnImpl = spawn, userHome = os.homedir(), exists = fs.existsSync } = {}) {
  if (!SESSION_ID_RE.test(String(id))) throw new Error('bad session id')
  const spec = readJson(specFile(home, id))
  if (!spec || spec.id !== id || spec.mode !== 'window') throw new Error(`no such window session record: ${id}`)
  const state = { runner_pid: process.pid, claude_pid: null, status: 'running', started_at: Date.now() }
  writeJson(stateFile(home, id), state)
  const cmd = resolveClaudeCommand(spec.claude_bin || 'claude', { env })
  const args = [...cmd.prefix, ...claudeArgs(spec)]
  const runEnv = codeModeEnv(childEnv(env), { userHome, exists })
  const child = cmd.shell
    ? spawnImpl(cmdShimLine(cmd.command, args), [], { cwd: spec.dir, env: runEnv, stdio: 'inherit', shell: true })
    : spawnImpl(cmd.command, args, { cwd: spec.dir, env: runEnv, stdio: 'inherit' })
  const finish = (code, signal) => writeJson(stateFile(home, id), { ...state, status: 'exited', ended_at: Date.now(), exit_code: code, ...(signal ? { signal } : {}) })
  return new Promise(resolve => {
    child.once('spawn', () => { state.claude_pid = child.pid; writeJson(stateFile(home, id), state) })
    child.once('error', e => { process.stderr.write(`could not start ${cmd.command}: ${e.message}\n`); finish(127); resolve(127) })
    child.once('exit', (code, signal) => { finish(code, signal); resolve(code ?? 1) })
    // Ctrl-C belongs to claude; the runner stays until claude is gone so the state file stays true
    for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { try { child.kill(sig) } catch { /* gone */ } })
  })
}
