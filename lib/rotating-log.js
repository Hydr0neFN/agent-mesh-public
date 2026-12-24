// Append-only line log with size rotation by rename, safe for several writers on one file (one MCP server per
// session shares ~/.agent-mesh/postman.log). Never rewrites a file in place, so a concurrent writer cannot lose a line:
// above `maxBytes` the file is renamed to <file>.1 (an older .1 is replaced) and appends go on in a fresh file.
// Only the holder of <file>.lock renames, after a second look at the size: without the lock two writers can both see
// a full file, and the second rename puts the almost empty new file over the full .1.
// A rename that fails (Windows sharing violation: EPERM / EBUSY / EACCES; .1 is in the way) is ignored; the next
// append tries again. Never throws.
import fs from 'node:fs'

export const MAX_LOG_LINE = 500
const LOCK_STALE_MS = 10_000     // a rename takes milliseconds; an older lock is from a writer that died

// Make `text` one line of at most MAX_LOG_LINE characters.
export const oneLine = text => String(text).replace(/\s+/g, ' ').slice(0, MAX_LOG_LINE)

function rotate(file, maxBytes) {
  const lock = `${file}.lock`
  try { fs.closeSync(fs.openSync(lock, 'wx')) } catch {
    if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) fs.unlinkSync(lock)
    return                       // another writer rotates now, or the next append tries again
  }
  try { if (fs.statSync(file).size > maxBytes) fs.renameSync(file, `${file}.1`) } finally { fs.unlinkSync(lock) }
}

export function appendRotating({ file, maxBytes }, line) {
  try {
    fs.appendFileSync(file, `${line}\n`)
  } catch { return false }       // diagnostics only
  try {
    if (fs.statSync(file).size > maxBytes) rotate(file, maxBytes)
  } catch { /* file or lock just gone, sharing violation, .1 in the way: keep appending */ }
  return true
}
