// Direct send: put the pointer straight into a Claude Code session's local messaging pipe.
//
// Claude Code registers each session as <sessionsDir>/<pid>.json and keeps a peer token next to it
// in <pid>.<sha256>.key. A session's messaging socket speaks newline-delimited JSON: one auth frame
// carrying that token, then a user frame whose session_id must name the receiving session. A good
// frame is queued silently; anything else makes the server close at once. That is a fast, model-free
// wake-up path. The Haiku postman stays the fallback: it can address a session by name and survives
// Claude Code versions outside the range this code was verified against.
import fs from 'node:fs'
import os from 'node:os'
import net from 'node:net'
import path from 'node:path'
import { neutralizeWrapper } from './inline.js'

export const DIRECT_MIN_VERSION = '2.1.310'
export const DIRECT_MAX_VERSION_EXCLUSIVE = '2.2.0'
export const FROM_ADDRESS = 'uds:agent-mesh-postman'
export const MAX_LINE = 4000
export const INLINE_FRAME_MAX = 200000

const TOKEN_RE = /^[0-9a-f]{32}$/
const KEY_NAME_RE = /^\d+\.[0-9a-f]{64}\.key$/

const parseVersion = v => {
  if (typeof v !== 'string') return null
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v)
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}
const cmpVersion = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
const MIN_VERSION = parseVersion(DIRECT_MIN_VERSION)
const MAX_VERSION = parseVersion(DIRECT_MAX_VERSION_EXCLUSIVE)

// Only the versions this wire protocol was verified against (2.1.310 / Windows). Anything else
// falls back to the Haiku postman rather than guessing at a changed registry or handshake.
export function versionInRange(v) {
  const x = parseVersion(v)
  return !!x && cmpVersion(x, MIN_VERSION) >= 0 && cmpVersion(x, MAX_VERSION) < 0
}

export function sessionsDirOf(env = process.env, home = os.homedir()) {
  return path.join(env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), 'sessions')
}

// The registry may spell a Windows pipe `\\.\pipe\LOCAL\x` and a lease address `uds://./pipe/LOCAL/x`.
// Case and slash direction do not matter: both name the same pipe.
export const NO_PIPE_WHY = 'no registry entry for the pipe'
const normalizePipe = p => String(p ?? '')
  .replace(/^uds:/i, '')
  .replace(/[\\/]+/g, '/')
  .replace(/\/+$/, '')
  .toLowerCase()

function pidAlive(pid) {
  try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
}

// Find the session behind `pipe` and the token its server will accept. Never reports the token in
// `why`: the caller logs these strings.
export function findTarget(sessionsDir, { pipe, sessionId, expectSessionId, isAlive = pidAlive } = {}) {
  if (typeof pipe !== 'string' || !pipe) return { ok: false, permanent: true, why: 'no pipe' }
  const want = normalizePipe(pipe)
  let names = []
  try { names = fs.readdirSync(sessionsDir) } catch { /* no registry yet */ }
  const candidates = []
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue
    let rec
    try { rec = JSON.parse(fs.readFileSync(path.join(sessionsDir, name), 'utf8')) } catch { continue }
    if (!rec || typeof rec !== 'object') continue
    if (normalizePipe(rec.messagingSocketPath) !== want) continue
    candidates.push(rec)
  }
  if (!candidates.length) return { ok: false, why: NO_PIPE_WHY }
  if (candidates.length > 1) return { ok: false, why: 'ambiguous' }
  const reg = candidates[0]
  if (typeof reg.sessionId !== 'string' || !reg.sessionId || !Number.isInteger(reg.pid)) return { ok: false, why: 'bad registry entry' }
  let alive = false
  try { alive = isAlive(reg.pid) } catch { /* treat a throwing check as dead */ }
  if (!alive) return { ok: false, why: 'pid not alive' }
  const expected = expectSessionId !== undefined ? expectSessionId : sessionId
  if (expected !== undefined && expected !== null && expected !== '' && expected !== reg.sessionId) return { ok: false, why: 'session_id mismatch' }
  if (!versionInRange(reg.version)) return { ok: false, permanent: true, why: `claude ${typeof reg.version === 'string' ? reg.version : 'unknown'} outside tested range` }
  const keys = names.filter(n => KEY_NAME_RE.test(n) && n.startsWith(`${reg.pid}.`))
  if (!keys.length) return { ok: false, why: 'no key file' }
  if (keys.length > 1) return { ok: false, why: 'ambiguous key file' }
  let key
  try { key = JSON.parse(fs.readFileSync(path.join(sessionsDir, keys[0]), 'utf8')) } catch { return { ok: false, why: 'bad key file' } }
  if (!key || typeof key !== 'object' || typeof key.peerToken !== 'string' || !TOKEN_RE.test(key.peerToken)) return { ok: false, why: 'bad key schema' }
  if (key.procStartFt !== undefined || key.procStart !== undefined) {
    const start = key.procStartFt !== undefined ? key.procStartFt : key.procStart
    if (String(start) !== String(reg.procStart)) return { ok: false, why: 'stale key (procStart differs)' }
  }
  return { ok: true, target: { pid: reg.pid, pipe: reg.messagingSocketPath, sessionId: reg.sessionId, token: key.peerToken, version: reg.version } }
}

// The pointer must fit inside the wrapper's text and stay on one line: tags, quotes and newlines
// would let the content masquerade as framing. Inline mode carries the whole body instead, so those
// are neutralized rather than refused, and only the frame size is bounded.
export function buildFrames({ line, sessionId, token, auth = true, inline = false } = {}) {
  if (typeof line !== 'string' || !line.trim()) throw new Error('line is empty')
  if (inline) {
    if (line.length > INLINE_FRAME_MAX) throw new Error(`line is longer than ${INLINE_FRAME_MAX} characters`)
  } else {
    if (line.length > MAX_LINE) throw new Error(`line is longer than ${MAX_LINE} characters`)
    if (/[<>"]/.test(line)) throw new Error('line must not contain <, > or a double quote')
    if (/[\r\n]/.test(line)) throw new Error('line must be a single line')
  }
  if (typeof sessionId !== 'string' || !sessionId) throw new Error('sessionId is required')
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) throw new Error('bad token')
  const body = inline ? neutralizeWrapper(line) : line
  const content = `<cross-session-message from="${FROM_ADDRESS}" from-name="agent-mesh" from-mode="prompting">\n${body}\n</cross-session-message>`
  const frames = []
  if (auth) frames.push({ type: 'auth', token })
  frames.push({ type: 'user', message: { role: 'user', content }, priority: 'next', from: FROM_ADDRESS, session_id: sessionId })
  return frames.map(f => JSON.stringify(f) + '\n').join('')
}

// Write the frames and watch the server's reaction. A rejection (bad auth, wrong session_id) shows
// up as a close within a few milliseconds; an accepted frame is queued and the connection stays open
// until we end it. Never rejects; always destroys the socket and clears the timers.
export function sendDirect({ pipe, frames, connectTimeoutMs = 3000, graceMs = 300, totalTimeoutMs = 8000, connect = net.connect }) {
  return new Promise(resolve => {
    let socket = null
    let phase = 'connecting'
    let settled = false
    let connectTimer = null, graceTimer = null, totalTimer = null
    const finish = r => {
      if (settled) return
      settled = true
      clearTimeout(connectTimer); clearTimeout(graceTimer); clearTimeout(totalTimer)
      try { socket?.destroy() } catch { /* already gone */ }
      resolve(r)
    }
    const rejected = { ok: false, why: 'server closed the connection (message rejected)' }
    const connectCode = e => `connect ${e?.code ?? e?.message ?? 'error'}`
    try {
      totalTimer = setTimeout(() => finish({ ok: false, why: 'timeout', phase }), totalTimeoutMs)
      connectTimer = setTimeout(() => finish({ ok: false, why: 'connect timeout' }), connectTimeoutMs)
      socket = connect(pipe)
      socket.on('data', () => {})      // an accepted frame is answered with nothing; ignore anything
      socket.on('error', e => {
        if (phase === 'connecting') return finish({ ok: false, why: connectCode(e) })
        if (phase === 'grace') return finish(rejected)
        finish({ ok: true })           // after our end(): the frame was taken, the teardown is not a verdict
      })
      socket.on('end', () => { if (phase === 'grace') finish(rejected) })
      socket.on('close', () => {
        if (phase === 'grace') return finish(rejected)
        if (phase === 'closing') return finish({ ok: true })
        if (phase === 'connecting') finish(rejected)
      })
      socket.on('connect', () => {
        if (settled) return
        clearTimeout(connectTimer)
        phase = 'grace'
        try { socket.write(frames) } catch (e) { return finish({ ok: false, why: `write ${e?.message ?? 'failed'}` }) }
        graceTimer = setTimeout(() => {
          phase = 'closing'
          try { socket.end() } catch { finish({ ok: true }) }
        }, graceMs)
      })
    } catch (e) {
      finish({ ok: false, why: connectCode(e) })
    }
  })
}

// On by default on Windows (named-pipe registry) and macOS (unix-socket registry; verified on
// Claude Code 2.1.314); Linux is opt-in via MESH_DIRECT=1. MESH_DIRECT=0 is the kill switch everywhere.
export function directEnabled(env = process.env, platform = process.platform) {
  if (env?.MESH_DIRECT === '0') return false
  if (platform === 'win32' || platform === 'darwin') return true
  return env?.MESH_DIRECT === '1'
}

// How many direct attempts the postman makes before it gives up and runs Haiku: the `direct.attempts`
// option, else env MESH_DIRECT_TRIES, else 3; clamped to 1..6.
export const DIRECT_TRIES_DEFAULT = 3
export function directTries(env = process.env, opt) {
  const raw = opt ?? env?.MESH_DIRECT_TRIES
  const n = typeof raw === 'string' && !raw.trim() ? NaN : Math.floor(Number(raw))
  return Number.isFinite(n) ? Math.min(6, Math.max(1, n)) : DIRECT_TRIES_DEFAULT
}

// find + frame + send. `line` may be given by the caller (the postman already built it); otherwise
// it is derived from the pointer. Never rejects. `skipped` (direct is off) and `permanent` (a retry
// cannot change the answer: claude outside the tested range, a line that cannot be framed) tell the
// postman not to retry.
export async function deliverDirect({ pointer, pipe, expectSessionId, sessionsDir, line, inline = false, env = process.env, platform = process.platform, isAlive, connect, ...timeouts } = {}) {
  if (!directEnabled(env, platform)) return { ok: false, why: 'direct disabled', skipped: true }
  let text = line
  if (typeof text !== 'string') {
    if (!pointer) return { ok: false, permanent: true, why: 'no line' }
    try { text = (await import('./postman.js')).postmanLine(pointer) } catch (e) { return { ok: false, permanent: true, why: String(e?.message ?? e) } }
  }
  let found
  try { found = findTarget(sessionsDir ?? sessionsDirOf(env), { pipe, expectSessionId, isAlive }) } catch (e) { return { ok: false, why: String(e?.message ?? e) } }
  if (!found.ok) return found
  let frames
  try { frames = buildFrames({ line: text, sessionId: found.target.sessionId, token: found.target.token, inline }) } catch (e) { return { ok: false, permanent: true, why: String(e?.message ?? e) } }
  return sendDirect({ pipe: found.target.pipe, frames, connect, ...timeouts })
}
