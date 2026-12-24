// Per-session queue of task updates written by hooks (hooks/task_sync.py) and applied by the session's own MCP process,
// which alone holds the session token: <meshHome>/task-queue/<session_id>.jsonl, one JSON object per line:
//   { ts, id: "t4", status?: todo|doing|blocked|done, suffix?: "<= 80 chars, '' strips the ` [..]` marker", tries?: int }
//   title?: "<= 200 chars" replaces the whole base title; add?: true creates the item (title required) when the id is not on
//   the list yet, else the row is an update (bin/auto-tasklist.py writes these rows for its a<N> items).
// Pure helpers plus a few small file operations; nothing here throws except through the caller's own fs errors.
import fs from 'node:fs'
import path from 'node:path'

export const QUEUE_STATUSES = ['todo', 'doing', 'blocked', 'done']
export const MAX_ROWS = 50
export const AUTO_ID = /^a[1-9]\d{0,2}$/
export const MAX_SUFFIX = 80
export const MAX_TITLE = 200
export const MAX_TRIES = 3

export const queuePath = (home, sid) => path.join(home, 'task-queue', `${sid}.jsonl`)

// Valid rows of a queue file's text, in order; bad lines are dropped, at most MAX_ROWS are kept. onDrop(id, why), when given,
// hears about a well-formed row with an unknown status (the other bad lines are dropped silently).
export function parseRows(text, onDrop) {
  const rows = []
  for (const line of String(text ?? '').split('\n')) {
    if (rows.length >= MAX_ROWS) break
    if (!line.trim()) continue
    let o
    try { o = JSON.parse(line) } catch { continue }
    if (!o || typeof o !== 'object' || Array.isArray(o)) continue
    if (typeof o.id !== 'string' || o.id.length < 1 || o.id.length > 60) continue
    const hasStatus = o.status !== undefined, hasSuffix = o.suffix !== undefined, hasTitle = o.title !== undefined, isAdd = o.add === true
    if (hasStatus && !QUEUE_STATUSES.includes(o.status)) { onDrop?.(o.id, 'unknown status'); continue }
    if (hasSuffix && (typeof o.suffix !== 'string' || o.suffix.length > MAX_SUFFIX)) continue
    if (hasTitle && (typeof o.title !== 'string' || !o.title.trim() || o.title.length > MAX_TITLE)) continue
    if (o.add !== undefined && typeof o.add !== 'boolean') continue
    if (isAdd && (!hasTitle || !AUTO_ID.test(o.id))) continue   // only bin/auto-tasklist.py adds items: ids a1..a999
    if (!hasStatus && !hasSuffix && !hasTitle) continue
    const tries = Number.isInteger(o.tries) && o.tries > 0 ? o.tries : 0
    rows.push({ id: o.id, ...(isAdd ? { add: true } : {}), ...(hasStatus ? { status: o.status } : {}), ...(hasTitle ? { title: o.title } : {}), ...(hasSuffix ? { suffix: o.suffix } : {}), tries })
  }
  return rows
}

// base without ONE trailing ` [..]` marker, plus ` [suffix]` when suffix is not empty; the whole title stays <= MAX_TITLE
// (the base gives way).
export function composeTitle(base, suffix) {
  // a base that is only a marker keeps it: the title never goes empty (the hub refuses an empty title)
  const stripped = String(base ?? '').replace(/\s\[[^\]]*\]\s*$/, '').trimEnd() || String(base ?? '').trim()
  if (!suffix) return stripped
  const tail = ` [${suffix}]`
  if (stripped.length + tail.length <= MAX_TITLE) return stripped + tail
  let cut = stripped.slice(0, MAX_TITLE - tail.length)
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1)   // never split a surrogate pair
  return cut.trimEnd() + tail
}

// Take the queue file for this process alone: atomic rename to <file>.<pid>.work (a hook appending meanwhile makes a new
// file), read, unlink. null when there is no file.
export function claim(file) {
  const work = `${file}.${process.pid}.work`
  try { fs.renameSync(file, work) } catch { return null }
  try { return fs.readFileSync(work, 'utf8') } finally { try { fs.unlinkSync(work) } catch {} }
}

// After a claimed batch is applied (or dropped): <sid>.drained next to the queue file holds the claim time, so a reader
// (bin/auto-tasklist.py) knows every row queued before that time is done. Never throws.
export const drainedPath = file => file.replace(/\.jsonl$/, '') + '.drained'
export function markDrained(file, claimedAt) {
  try { fs.writeFileSync(drainedPath(file), JSON.stringify({ claimed_at: claimedAt })) } catch {}
}

// Put rows back (a retry): appended, so rows a hook wrote since the claim keep their place before them.
export function appendRows(file, rows) {
  if (!rows.length) return
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.appendFileSync(file, rows.map(r => JSON.stringify({ ts: Math.floor(Date.now() / 1000), ...r }) + '\n').join(''))
}

// One line per drained row in <task-queue dir>/drain.log, kept across sessions: the MCP's own log goes to stderr, which
// Claude Code does not keep, so without this a dropped row leaves no trace. Written with fsync, so a line survives a crash
// of the PC. Line: <ISO time> <sid first 8> <id> <fields: add+status+title+suffix, or -> <outcome>. No titles (they can
// hold owner text). Past maxBytes the file moves to drain.log.1 (one old copy). Never throws.
export function logDrain(dir, sid, row, outcome, { maxBytes = 512 * 1024 } = {}) {
  try {
    const file = path.join(dir, 'drain.log')
    try { if (fs.statSync(file).size > maxBytes) fs.renameSync(file, file + '.1') } catch {}
    const fields = ['add', 'status', 'title', 'suffix'].filter(k => row?.[k] !== undefined && row?.[k] !== false).join('+') || '-'
    const id = typeof row?.id === 'string' && row.id ? row.id.slice(0, 60) : '-'
    const out = String(outcome ?? '').replace(/\s+/g, ' ').trim().slice(0, 300)
    const line = `${new Date().toISOString()} ${String(sid ?? '-').slice(0, 8)} ${id} ${fields} ${out}\n`
    fs.mkdirSync(dir, { recursive: true })
    const fd = fs.openSync(file, 'a')
    try { fs.writeSync(fd, line); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  } catch {}
}

// The row after a failed attempt, or null when it has used up its tries.
export const retryRow = row => ((row.tries ?? 0) + 1 >= MAX_TRIES ? null : { ...row, tries: (row.tries ?? 0) + 1 })
