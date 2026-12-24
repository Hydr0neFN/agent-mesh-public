// Why a Claude Code process got its session id: <MESH_HOME>/session-start/<session id>.json = { source, at }, written by the
// SessionStart hook (bin/mesh-session-hook.js) and read by the MCP server when the id changes under it.
import fs from 'node:fs'
import path from 'node:path'

const SOURCES = ['startup', 'resume', 'clear', 'compact', 'fork']
const KEEP_MS = 7 * 86_400_000
const SWITCH_HOLD_MS = 60_000    // a compact right after /clear or /resume must not hide the switch before the MCP server has read it
const fileFor = (home, sid) => (/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(sid) ? path.join(home, 'session-start', `${sid}.json`) : null)

export function writeStartMarker(home, sid, source, now = Date.now()) {
  const file = fileFor(home, String(sid))
  if (!file || !SOURCES.includes(source)) return
  if (source === 'compact' && ['clear', 'resume'].includes(readStartMarker(home, sid, now - SWITCH_HOLD_MS))) return
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  for (const f of fs.readdirSync(dir)) {
    try { if (now - fs.statSync(path.join(dir, f)).mtimeMs > KEEP_MS) fs.unlinkSync(path.join(dir, f)) } catch {}
  }
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify({ source, at: now }), { mode: 0o600 })
  fs.renameSync(tmp, file)
}

// -> the source written at or after `since` (an older one is about an earlier start of this id), else null.
export function readStartMarker(home, sid, since) {
  const file = fileFor(home, String(sid))
  if (!file) return null
  try { const m = JSON.parse(fs.readFileSync(file, 'utf8')); return m.at >= since && SOURCES.includes(m.source) ? m.source : null } catch { return null }
}
