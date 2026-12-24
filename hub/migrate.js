// Data migration of the hub's data dir: v1 (name-keyed sessions, no conversations) -> Identity B1 (conversations).
//
// migrateDataDir({ dir, now, logger }) runs once at hub start, BEFORE the stores read their files. The marker that says
// "this dir is migrated" is <dir>/conversations.json (schema 2); it is written LAST, so a dir that has it is complete.
//
//   marker present                      -> nothing to do (second start, rsync copy of a migrated dir, replica promotion)
//   no marker, no v1 data (fresh dir)   -> write an empty marker, no backup
//   no marker, v1 data (sessions.json / messages.jsonl / asks.jsonl / chat.jsonl non-empty):
//     1. migration.pending = name of the backup dir (written before any copy; a restart reuses that name)
//     2. byte copy of every entry of the dir into .migrating-<ts>, fsync, verify size + bytes, rename to hub.bak-<ts>
//        (a failure here throws and leaves the originals untouched: nothing is rewritten before the backup is complete)
//     3. rewrite sessions.json (+ conversation_id), messages.jsonl (+ to_conv), asks.jsonl (+ conv), chat.jsonl (+ peer_conv),
//        each as <file>.<pid>.tmp + rename; unreadable lines stay in the backup only
//     4. rename conversations.json into place (the marker), delete migration.pending, log one line
//
// Only fields are added, so the pre-B1 hub still reads the migrated files (rollback = restore the backup, see docs/DEPLOY.md).
// Every step is idempotent on its own input, so a crash at any point is repaired by the next start (reuse of the backup
// named in migration.pending; conversation ids are persisted in sessions.json BEFORE anything refers to them).
import fs from 'node:fs'
import path from 'node:path'
import { uuidv7 } from './conversations.js'

const MARKER = 'conversations.json'
const PENDING = 'migration.pending'
const BAK = 'hub.bak-'
const WIP = '.migrating-'
const V1_FILES = ['sessions.json', 'messages.jsonl', 'asks.jsonl', 'chat.jsonl']
const CHUNK = 1 << 20

// ---- small file helpers ------------------------------------------------------------------------------------------------

function fsyncPath(p, flags = 'r+') {
  let fd
  try { fd = fs.openSync(p, flags) } catch { return }       // a directory cannot be opened for sync on Windows: best effort
  try { fs.fsyncSync(fd) } catch { /* best effort */ } finally { fs.closeSync(fd) }
}

// tmp + fsync + rename: the file is either the old one or the new one, never half written
function writeAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`
  const fd = fs.openSync(tmp, 'w')
  try { fs.writeFileSync(fd, data); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  fs.renameSync(tmp, file)
}

function sameBytes(a, b) {
  const fa = fs.openSync(a, 'r'), fb = fs.openSync(b, 'r')
  const ba = Buffer.allocUnsafe(CHUNK), bb = Buffer.allocUnsafe(CHUNK)
  try {
    for (;;) {
      const na = fs.readSync(fa, ba, 0, CHUNK, null), nb = fs.readSync(fb, bb, 0, CHUNK, null)
      if (na !== nb) return false
      if (na === 0) return true
      if (!ba.subarray(0, na).equals(bb.subarray(0, nb))) return false
    }
  } finally { fs.closeSync(fa); fs.closeSync(fb) }
}

// Entries that are not part of the data: earlier backups, a backup in progress, the pending note, half-written tmp files.
const skipTop = n => n.startsWith(BAK) || n.startsWith(WIP) || n === PENDING || n.endsWith('.tmp')
const skipDeep = n => n.endsWith('.tmp')

function listing(dir, top = true) {
  return fs.readdirSync(dir).filter(n => !(top ? skipTop(n) : skipDeep(n))).sort()
}

// What an entry is for the backup: 'dir' | 'file' | 'link' | null (socket, fifo, ...). Symlinks are never followed (lstat), they
// are copied as symlinks: a dangling one must not stop the start and the backup stays faithful. The exception is a data file
// of the top level that is itself a link (sessions.json -> elsewhere): the rewrite replaces the link by a file, so the backup
// has to hold the content of that file, not a link to a file that is about to change.
function kindOf(p, top, name) {
  const st = fs.lstatSync(p)
  if (st.isSymbolicLink()) {
    if (top && V1_FILES.includes(name)) { try { const t = fs.statSync(p); if (t.isFile()) return { kind: 'file', st: t } } catch { /* dangling: copied as a link */ } }
    return { kind: 'link', st }
  }
  return { kind: st.isDirectory() ? 'dir' : st.isFile() ? 'file' : null, st }
}

// Byte copy of the tree, every file fsynced; symlinks are recreated with the same target string.
function copyTree(src, dst, top = true) {
  fs.mkdirSync(dst)
  for (const n of listing(src, top)) {
    const s = path.join(src, n), d = path.join(dst, n)
    const { kind, st } = kindOf(s, top, n)
    if (kind === 'dir') copyTree(s, d, false)
    else if (kind === 'file') {
      fs.copyFileSync(s, d, fs.constants.COPYFILE_EXCL)
      fsyncPath(d)
      fs.utimesSync(d, st.atime, st.mtime)
    } else if (kind === 'link') {
      let type
      try { type = fs.statSync(s).isDirectory() ? 'dir' : 'file' } catch { type = 'file' }   // the type only matters on Windows
      fs.symlinkSync(fs.readlinkSync(s), d, type)
    } else throw new Error(`migration: cannot back up ${s} (not a file, directory or symlink)`)
  }
  fsyncPath(dst, 'r')
}

// Same entries, same sizes, same bytes, same link targets. Throws on the first difference.
function verifyTree(src, dst, top = true) {
  const a = listing(src, top), b = fs.readdirSync(dst).sort()
  if (a.join('\n') !== b.join('\n')) throw new Error(`migration: backup verification failed in ${src}: entries differ`)
  for (const n of a) {
    const s = path.join(src, n), d = path.join(dst, n)
    const { kind, st: ss } = kindOf(s, top, n), ds = fs.lstatSync(d)
    if (kind === 'dir') { if (!ds.isDirectory()) throw new Error(`migration: backup verification failed: ${d} is not a directory`); verifyTree(s, d, false) }
    else if (kind === 'link') {
      if (!ds.isSymbolicLink() || fs.readlinkSync(s) !== fs.readlinkSync(d)) throw new Error(`migration: backup verification failed: link ${d}`)
    } else {
      if (!ds.isFile() || ss.size !== ds.size) throw new Error(`migration: backup verification failed: size of ${d}`)
      if (!sameBytes(s, d)) throw new Error(`migration: backup verification failed: bytes of ${d}`)
    }
  }
}

// ---- backup -------------------------------------------------------------------------------------------------------------

const stamp = ms => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')

function readPending(dir) {
  try { return fs.readFileSync(path.join(dir, PENDING), 'utf8').trim() || null } catch { return null }
}

// -> the name of the complete backup dir inside `dir`. Reuses the one named in migration.pending when it exists
// (the originals may be half migrated by then); otherwise copies the originals.
function ensureBackup(dir, t) {
  let name = readPending(dir)
  if (name && !/^hub\.bak-[\w.-]+$/.test(name)) name = null
  if (name && fs.existsSync(path.join(dir, name))) return name
  if (!name) {
    const base = `${BAK}${stamp(t)}`
    name = base
    for (let i = 1; fs.existsSync(path.join(dir, name)) || fs.existsSync(path.join(dir, WIP + name.slice(BAK.length))); i++) name = `${base}-${i}`
    fs.writeFileSync(path.join(dir, PENDING), name + '\n')
    fsyncPath(path.join(dir, PENDING))
  }
  // here the originals are untouched (no rewrite happens before hub.bak-* exists): an earlier incomplete copy is discarded
  const wip = path.join(dir, WIP + name.slice(BAK.length))
  try {
    fs.rmSync(wip, { recursive: true, force: true })
    copyTree(dir, wip)
    verifyTree(dir, wip)
    fs.renameSync(wip, path.join(dir, name))
    fsyncPath(dir, 'r')
  } catch (e) {
    try { fs.rmSync(wip, { recursive: true, force: true }) } catch { /* leave it */ }
    throw e
  }
  return name
}

// ---- rewriting ----------------------------------------------------------------------------------------------------------

const nonEmpty = file => { try { return fs.statSync(file).size > 0 } catch { return false } }

function readLines(file) {
  try { return fs.readFileSync(file, 'utf8').split('\n').filter(l => l.trim()) } catch { return [] }
}
const parseLine = line => { try { const o = JSON.parse(line); return o && typeof o === 'object' ? o : null } catch { return null } }

function isV1(dir) {
  for (const f of V1_FILES) {
    const p = path.join(dir, f)
    if (!nonEmpty(p)) continue
    if (f !== 'sessions.json') return true
    try { if (fs.readFileSync(p, 'utf8').trim().replace(/\s+/g, '') !== '{}') return true } catch { return true }
  }
  return false
}

function readSessions(dir) {
  const p = path.join(dir, 'sessions.json')
  if (!nonEmpty(p)) return {}
  let obj
  try { obj = JSON.parse(fs.readFileSync(p, 'utf8')) } catch (e) { throw new Error(`migration: ${p} is unreadable or not valid JSON (${e.message}). Nothing was migrated and the existing files are unchanged. Repair it, or move it away (keep it) so the hub can start without it, then start the hub again.`) }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error(`migration: ${p} is not a JSON object. Nothing was migrated and the existing files are unchanged. Repair it, or move it away (keep it) so the hub can start without it, then start the hub again.`)
  return obj
}

// Rewrites a JSONL file line by line: edit(rec, line) -> the new line, or null to keep the line as it is. Unreadable lines
// are dropped. Returns the parsed records (for the counts).
function rewriteLog(file, edit) {
  if (!nonEmpty(file)) return []
  const out = [], recs = []
  for (const line of readLines(file)) {
    const rec = parseLine(line)
    if (!rec) continue
    const next = edit(rec, line)
    if (next === false) continue                       // a record the hub could not use either
    recs.push(rec)
    out.push((next ?? line).replace(/\r$/, '') + '\n')
  }
  writeAtomic(file, out.join(''))
  return recs
}

function migrateFiles(dir, t) {
  const sessions = readSessions(dir)
  // 1. conversation ids: kept when a crashed run already wrote them, else new. sessions.json goes first so that the ids
  //    exist on disk before messages / asks / chat refer to them.
  const convOf = new Map()                // "node/session" -> conversation
  const taken = new Set(Object.values(sessions).map(s => s?.conversation_id).filter(x => typeof x === 'string'))
  for (const [key, s] of Object.entries(sessions)) {
    if (!s || typeof s !== 'object' || !s.session_id) continue
    let id = typeof s.conversation_id === 'string' ? s.conversation_id : null
    if (!id) { do id = uuidv7(s.registered_at ?? t); while (taken.has(id)); taken.add(id) }
    const node = s.node ?? key.split('/')[0], name = s.session ?? key.slice(key.indexOf('/') + 1)
    convOf.set(key, {
      id, node, name, created_at: s.registered_at ?? t,
      token_hash: null, token_issued: false, epoch: 1,
      lease: { session_id: s.session_id, local_address: s.local_address ?? null },
      lease_ended_at: s.offline ? (s.last_seen ?? t) : null,
    })
    s.conversation_id = id
  }
  writeAtomic(path.join(dir, 'sessions.json'), JSON.stringify(sessions, null, 2))

  const msgs = new Set(), asks = new Set()
  rewriteLog(path.join(dir, 'messages.jsonl'), rec => {
    if (rec.op !== 'msg') return null
    const m = rec.msg
    if (!m || typeof m !== 'object' || typeof m.id !== 'string') return false
    msgs.add(m.id)
    const c = convOf.get(`${m.to_node}/${m.to_session}`)
    if (!c || m.to_conv) return null
    return JSON.stringify({ ...rec, msg: { ...m, to_conv: c.id } })
  })
  rewriteLog(path.join(dir, 'asks.jsonl'), rec => {
    if (rec.op !== 'ask') return null
    const a = rec.ask
    if (!a || typeof a !== 'object' || typeof a.ask_id !== 'string') return false
    asks.add(a.ask_id)
    const c = convOf.get(`${a.from_node}/${a.from_session}`)
    // an ask follows the conversation of the lease it was asked under; one of an earlier run (other epoch) stays as it is
    if (!c || a.conv || a.session_epoch !== c.lease.session_id) return null
    return JSON.stringify({ ...rec, ask: { ...a, conv: c.id } })
  })
  const chat = rewriteLog(path.join(dir, 'chat.jsonl'), rec => {
    const c = convOf.get(rec.peer)
    if (!c || rec.peer_conv) return null
    return JSON.stringify({ ...rec, peer_conv: c.id })
  })

  // 2. the marker, last
  writeAtomic(path.join(dir, MARKER), JSON.stringify({ schema: 2, conversations: Object.fromEntries([...convOf.values()].map(c => [c.id, c])) }, null, 2))
  // the counts are what was migrated: sessions that got a conversation, chat lines the chat store keeps (string phone + id)
  return { sessions: convOf.size, messages: msgs.size, asks: asks.size, chat: chat.filter(c => typeof c.phone === 'string' && typeof c.id === 'string').length }
}

// ---- entry point --------------------------------------------------------------------------------------------------------

// -> { migrated: false } | { migrated: true, backup: <dir name>|null, counts }. Throws when the backup fails or the data
// cannot be read: the hub then does not start, and the data dir is as it was.
export function migrateDataDir({ dir, now = Date.now, logger = () => {} }) {
  fs.mkdirSync(dir, { recursive: true })
  const marker = path.join(dir, MARKER)
  if (fs.existsSync(marker)) {
    // a crash between the marker and the removal of the note: the migration is complete
    if (fs.existsSync(path.join(dir, PENDING))) fs.unlinkSync(path.join(dir, PENDING))
    return { migrated: false }
  }
  const pending = fs.existsSync(path.join(dir, PENDING))
  if (!pending && !isV1(dir)) {
    writeAtomic(marker, JSON.stringify({ schema: 2, conversations: {} }, null, 2))
    return { migrated: false }
  }
  const t = now()
  if (!pending) readSessions(dir)         // an unreadable sessions.json stops the migration before anything is copied or written
  const backup = ensureBackup(dir, t)
  const counts = migrateFiles(dir, t)
  fsyncPath(dir, 'r')
  fs.unlinkSync(path.join(dir, PENDING))
  logger('meshd', `migration: backup=${backup} sessions=${counts.sessions} messages=${counts.messages} asks=${counts.asks} chat=${counts.chat}`)
  return { migrated: true, backup, counts }
}
