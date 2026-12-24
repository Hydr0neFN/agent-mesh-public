// Session-name lineage: which session last held a name on this machine.
//
// $MESH_HOME/sessions/<name>.json = { name, session_id, pid, cwd, updated_at, claude_started_at?, predecessor?, chain?, conversation_id?, resume_token?, resume_tokens_prev? }, written by the MCP
// server that holds the name. A new MCP server in the same project that finds the recorded holder's
// process DEAD may take the name over (immediately with `supersede` when the pid is truly gone):
// for a derived project name it continues the holder's conversation and task list only with resume
// proof (transcript uuid overlap, or `--resume <holder id>` on the claude command line); without
// proof it starts a fresh conversation with an empty task list and leaves the old conversation
// dormant, or defers on its fallback name while resume CLI intent (`--resume`, `-r`, `--continue`,
// `-c`) awaits proof. Explicit `MESH_SESSION` names always continue without proof. If the recorded
// process is ALIVE, the new session is a sibling: it keeps its fallback name for good and never
// retries, so a live session cannot lose its name (and its messages) to another conversation after
// a network blip.
// "Alive" = the pid exists AND the holder refreshed the record recently (it re-writes it every
// HEARTBEAT_MS while it holds the name), so a recycled pid of a dead holder does not count.
// One exception: a newer Claude Code tab that RESUMED the holder's conversation (its transcript is a copy of the holder's history,
// see makeResumeChecker) takes the name over from the live holder; the hub then supersedes the old holder, which drops to its
// fallback name. The newer claude process wins, so the two tabs never swap the name back and forth.
import fs from 'node:fs'
import path from 'node:path'
import { SESSION_RE } from './util.js'
import { claudeConfigDir } from './claude-session.js'

export const HEARTBEAT_MS = 10_000
export const FRESH_MS = 45_000
// An ended agentd run keeps its name this long (= the default ask TTL: its kept asks cannot outlive it); updated_at is the last heartbeat, i.e. about when the run ended.
export const RUN_HOLD_MS = 24 * 3600_000
export const PRIMARY_RETRY_MS = 3000
export const PRIMARY_RETRY_SLOW_AFTER_MS = 120_000
export const PRIMARY_RETRY_SLOW_MS = 30_000
const MAX_CHAIN = 8
const HINT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const hasHintId = (hint, holderId) => !!hint && Array.isArray(hint.ids) && hint.ids.some((id) => (
  id === holderId || (HINT_UUID_RE.test(id) && HINT_UUID_RE.test(holderId) && id.toLowerCase() === holderId.toLowerCase())
))

/** Retry interval (ms) for reclaiming the primary name: stays fast while the holder PID is dead. */
export function primaryRetryMs(lineage, elapsedMs) {
  if (lineage?.holderDead) return PRIMARY_RETRY_MS
  return elapsedMs < PRIMARY_RETRY_SLOW_AFTER_MS ? PRIMARY_RETRY_MS : PRIMARY_RETRY_SLOW_MS
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
}

const fileFor = (home, name) => path.join(home, 'sessions', `${name}.json`)

export function readLineage(home, name) {
  if (!SESSION_RE.test(name)) return null
  try { return JSON.parse(fs.readFileSync(fileFor(home, name), 'utf8')) } catch { return null }
}

export function writeLineage(home, name, rec) {
  if (!SESSION_RE.test(name)) return
  const file = fileFor(home, name)
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.tmp`
  // The record may hold the conversation's resume_token: as private as the platform allows (owner only; a no-op on Windows).
  fs.writeFileSync(tmp, JSON.stringify({ name, ...rec, updated_at: Date.now() }, null, 2), { mode: 0o600 })
  fs.renameSync(tmp, file)
}

// Drop our own record of a name we no longer hold (renamed session), so a newer session in the
// project does not see a live sibling for the next FRESH_MS.
export function clearLineage(home, name, sessionId) {
  const rec = readLineage(home, name)
  if (rec?.session_id !== sessionId) return
  try { fs.unlinkSync(fileFor(home, name)) } catch {}
}

// The conversation of one session id, whatever name it is registered under: <MESH_HOME>/conversations/<session id>.json. A lineage
// record exists only for the name a session asks for first; this one lets a restart under another name keep its conversation.
const identityFile = (home, sid) => (/^(?!anon-)[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(sid) ? path.join(home, 'conversations', `${sid}.json`) : null)

export function readIdentity(home, sid) {
  const file = identityFile(home, sid)
  if (!file) return null
  try { const rec = JSON.parse(fs.readFileSync(file, 'utf8')); return rec?.session_id === sid ? rec : null } catch { return null }
}

export function writeIdentity(home, sid, rec) {
  const file = identityFile(home, sid)
  if (!file) return
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify({ ...rec, session_id: sid, updated_at: Date.now() }, null, 2), { mode: 0o600 })
  fs.renameSync(tmp, file)
}

// Pure decision. Returns { predecessor: session id or null, sibling: bool }, plus `chain` (the session ids whose conversation this one
// continues, nearest first) where known, and `supersede: true` when the predecessor is a LIVE holder whose conversation this session
// provably continues: the hub must be told to displace it.
// For derived-name (`sameProjectRequired`) dead/stale-holder successors, also returns `holderDead` (`!alive(rec.pid)`), `continues`
// (true only with resume proof from `resumeHint` ids or `resumeOf`), and `defer` (hold off on the primary name while resume intent awaits proof).
// `sameProjectRequired`: for derived (directory) names the recorded cwd must match ours.
// `startedAt`: when our claude process started (ms); `resumeOf(holderSessionId, holderCwd)`: does our transcript continue the
// holder's (makeResumeChecker). Both are needed for the live-holder takeover; missing data is no proof, so a sibling as before.
export function classify(rec, { sessionId, pid, cwd, sameProjectRequired, alive = pidAlive, now = Date.now(), startedAt, resumeOf, resumeHint, mcpStartedAt }) {
  if (!rec || typeof rec.session_id !== 'string') return { predecessor: null, sibling: false }
  // Our own record: keep offering the session we took the name over from, so a hub replica that
  // still lists it as holder (failover to an older copy) accepts the takeover again.
  // A proven takeover of a live holder (chain[0] is that holder) keeps its supersede flag, so a re-register on a hub that still lists the
  // old holder as online (failover to an older replica) displaces it again instead of waiting for name_taken to clear.
  if (rec.session_id === sessionId) {
    const predecessor = typeof rec.predecessor === 'string' ? rec.predecessor : null
    return { predecessor, sibling: false, ...(Array.isArray(rec.chain) ? { chain: rec.chain } : {}), ...(predecessor && Array.isArray(rec.chain) && rec.chain[0] === predecessor ? { supersede: true } : {}) }
  }
  if (rec.pid !== pid && alive(rec.pid) && now - (rec.updated_at ?? 0) < FRESH_MS) {
    // Only a strictly newer claude process takes a name from a live holder (the old tab never takes it back), never from an agentd
    // run's record, and for a derived name only within the same project.
    const newer = Number.isFinite(startedAt) && Number.isFinite(rec.claude_started_at) && startedAt > rec.claude_started_at
    if (newer && rec.agentd_run !== true && !(sameProjectRequired && rec.cwd !== cwd) && typeof resumeOf === 'function' && resumeOf(rec.session_id, rec.cwd)) {
      return { predecessor: rec.session_id, sibling: false, supersede: true, chain: [rec.session_id, ...(Array.isArray(rec.chain) ? rec.chain : [])].slice(0, MAX_CHAIN) }
    }
    return { predecessor: null, sibling: true }
  }
  // The record of a headless agentd run (it kept its asks at the end): no other session takes its name over while the run is alive or
  // for RUN_HOLD_MS after it ended, so the kept asks and the lineage the agentd checks survive. Only the run itself (same session id,
  // above) reclaims it; a newcomer keeps its fallback name, and after RUN_HOLD_MS the normal predecessor takeover applies.
  if (rec.agentd_run === true && now - (rec.updated_at ?? 0) < RUN_HOLD_MS) return { predecessor: null, sibling: false }
  if (sameProjectRequired && rec.cwd !== cwd) return { predecessor: null, sibling: false }
  if (!sameProjectRequired) return { predecessor: rec.session_id, sibling: false }
  // Same process under a new session id (e.g. /clear in the same claude): keep the existing conversation without resume proof.
  if (Number.isInteger(pid) && rec.pid === pid) return { predecessor: rec.session_id, sibling: false, holderDead: false, continues: true, defer: false }
  const holderDead = !alive(rec.pid)
  const hint = typeof resumeHint === 'function' ? resumeHint() : null
  const continues = hasHintId(hint, rec.session_id) || (typeof resumeOf === 'function' && !!resumeOf(rec.session_id, rec.cwd))
  const waitMs = hint?.known ? RESUME_GIVE_UP_MS : RESUME_UNKNOWN_WAIT_MS
  const defer = !continues && !!hint?.intent && Number.isFinite(mcpStartedAt) && now - mcpStartedAt < waitMs
  return { predecessor: rec.session_id, sibling: false, holderDead, continues, defer }
}

// May the session `sessionId` (claude process started at `startedAt`) write the record for a name it holds? Not over the record of
// another LIVE, fresh holder unless we are provably newer: a displaced old holder's heartbeat must not overwrite the record of the
// tab that took the name over. Our own record (same session id or same process), a missing, dead or stale one: always.
export function mayWriteLineage(rec, { sessionId, pid, startedAt, alive = pidAlive, now = Date.now() }) {
  if (!rec || typeof rec.session_id !== 'string' || rec.session_id === sessionId || rec.pid === pid) return true
  if (!alive(rec.pid) || now - (rec.updated_at ?? 0) >= FRESH_MS) return true
  return Number.isFinite(startedAt) && Number.isFinite(rec.claude_started_at) && rec.claude_started_at < startedAt
}

// ---- resume proof -------------------------------------------------------------------------------
// A resumed session (claude --resume, a background job taking over) gets a NEW session id and a transcript
// <config dir>/projects/<cwd, every non-alphanumeric as '-'>/<id>.jsonl that starts as a copy of the old conversation's history, so its
// records' `uuid`s are also in the old session's transcript. A brand-new session shares none. That is the proof; a display name or the
// cwd alone is not (names repeat). The new session's transcript does not exist yet when its MCP server starts, so the check is repeated.
const ID_OK = id => typeof id === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(id) && !id.startsWith('anon-')
const slug = cwd => String(cwd).replace(/[^A-Za-z0-9]/g, '-')
const UUID_RE = /"uuid"\s*:\s*"([0-9A-Fa-f-]{36})"/g
export const RESUME_LOOK_MS = 5000          // at most one look per (our session, holder) this often
export const RESUME_MAX_MISSES = 12         // give up after this many looks (about a minute) at a transcript that has records but no shared uuid
export const RESUME_GIVE_UP_MS = 10 * 60_000
export const RESUME_UNKNOWN_WAIT_MS = 60_000
const HEAD_BYTES = 512 * 1024
const UUIDS_USED = 8
const SCAN_CHUNK = 4 * 1024 * 1024
// our uuids are the oldest records of the conversation, so they sit in the first part of the holder's transcript
const SCAN_CAP = 32 * 1024 * 1024

// projects/<slug(cwd)>/<sid>.jsonl, else projects/*/<sid>.jsonl; null when there is none.
function transcriptPath(dir, sid, cwd) {
  const direct = path.join(dir, 'projects', slug(cwd), `${sid}.jsonl`)
  if (fs.existsSync(direct)) return direct
  try {
    for (const d of fs.readdirSync(path.join(dir, 'projects'))) {
      const f = path.join(dir, 'projects', d, `${sid}.jsonl`)
      if (fs.existsSync(f)) return f
    }
  } catch {}
  return null
}

// The first record uuids of a transcript (read from its first HEAD_BYTES).
function firstUuids(file) {
  let fd
  try {
    fd = fs.openSync(file, 'r')
    const buf = Buffer.alloc(HEAD_BYTES)
    const n = fs.readSync(fd, buf, 0, HEAD_BYTES, 0)
    const out = []
    for (const m of buf.toString('latin1', 0, n).matchAll(UUID_RE)) {
      if (!out.includes(m[1])) out.push(m[1])
      if (out.length >= UUIDS_USED) break
    }
    return out
  } catch { return [] } finally { if (fd !== undefined) try { fs.closeSync(fd) } catch {} }
}

// Does the file contain any of the uuids? Read in chunks, with an overlap so a uuid across a chunk border is found.
function fileHasAny(file, uuids) {
  const needles = uuids.map(u => Buffer.from(u, 'latin1'))
  const overlap = 36
  let fd
  try {
    fd = fs.openSync(file, 'r')
    const buf = Buffer.alloc(SCAN_CHUNK + overlap)
    let pos = 0, keep = 0
    while (pos < SCAN_CAP) {
      const n = fs.readSync(fd, buf, keep, SCAN_CHUNK, pos)
      if (n <= 0) break
      const view = buf.subarray(0, keep + n)
      if (needles.some(nd => view.indexOf(nd) !== -1)) return true
      pos += n
      keep = Math.min(overlap, view.length)
      buf.copyWithin(0, view.length - keep, view.length)
    }
  } catch {} finally { if (fd !== undefined) try { fs.closeSync(fd) } catch {} }
  return false
}

// -> resumeOf(holderSessionId, holderCwd): true when our session's transcript continues the holder's. A positive answer is kept for good
// per (our session id, holder); a negative one is looked up again at most every RESUME_LOOK_MS, until our transcript has had records for
// RESUME_MAX_MISSES looks without a shared uuid or RESUME_GIVE_UP_MS passed since our transcript first had records (a resumed tab that
// waits for its first prompt keeps its chance), so a sibling that is no resume does
// not read the holder's transcript for ever. No transcript yet, or an unreadable one, is "not proven".
// `sessionId` is a value or a function (our id changes with /clear and resume).
export function makeResumeChecker({ env = process.env, cwd = process.cwd(), sessionId, now = Date.now } = {}) {
  const dir = claudeConfigDir(env)
  const proven = new Set(), lastLook = new Map(), perSession = new Map()
  return function resumeOf(holderSid, holderCwd) {
    const sid = typeof sessionId === 'function' ? sessionId() : sessionId
    if (!ID_OK(sid) || !ID_OK(holderSid) || sid === holderSid) return false
    const key = `${sid}\n${holderSid}`
    if (proven.has(key)) return true
    const t = now()
    const st = perSession.get(sid) ?? { since: null, misses: 0 }
    perSession.set(sid, st)
    if (st.misses >= RESUME_MAX_MISSES || (st.since !== null && t - st.since > RESUME_GIVE_UP_MS)) return false
    if (lastLook.has(key) && t - lastLook.get(key) < RESUME_LOOK_MS) return false
    lastLook.set(key, t)
    const ours = transcriptPath(dir, sid, cwd)
    const uuids = ours ? firstUuids(ours) : []
    if (!uuids.length) return false
    if (st.since === null) st.since = t
    const theirs = transcriptPath(dir, holderSid, holderCwd ?? cwd)
    if (theirs && fileHasAny(theirs, uuids)) { proven.add(key); return true }
    st.misses++
    return false
  }
}
