// Local cache of a session's own open asks for hooks and status lines (no hub call needed):
// <meshHome>/asks/<session_id>.json = { session_id, at, items: [{ask_id, question, status, from_agent, blocking, expires_at}] }.
// Written atomically (tmp + rename) after every change. Never throws; errors go to onError.
import fs from 'node:fs'
import path from 'node:path'

const SAFE_ID = /^[A-Za-z0-9._:-]{1,128}$/
const QUESTION_MAX = 200
const STALE_MS = 7 * 24 * 3600 * 1000

export function askCachePath(home, sessionId) {
  return path.join(home, 'asks', `${sessionId}.json`)
}

export function writeAskCache(home, sessionId, items, { onError } = {}) {
  try {
    if (!Array.isArray(items) || typeof sessionId !== 'string' || !SAFE_ID.test(sessionId) || /^anon-/.test(sessionId)) return false
    const file = askCachePath(home, sessionId)
    const rec = {
      session_id: sessionId,
      at: new Date().toISOString(),
      items: items.filter(it => it && typeof it.ask_id === 'string' && (it.status === undefined || it.status === 'open')).map(it => ({
        ask_id: it.ask_id,
        question: String(it.question ?? '').replace(/\s+/g, ' ').trim().slice(0, QUESTION_MAX),
        status: 'open',
        from_agent: typeof it.from_agent === 'string' ? it.from_agent : null,
        blocking: it.blocking === true,
        expires_at: Number.isFinite(it.expires_at) ? it.expires_at : null,
      })),
    }
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(rec), { mode: 0o600 })
    fs.renameSync(tmp, file)
    return true
  } catch (e) {
    try { onError?.(e) } catch {}
    return false
  }
}

// Remove <id>.json files older than 7 days (a session that ended or was /cleared never removes its own). Never the current
// session's file, only *.json, errors ignored.
export function pruneAskCache(home, sessionId, now = Date.now()) {
  try {
    const dir = path.dirname(askCachePath(home, 'x'))
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json') || f === `${sessionId}.json`) continue
      try {
        const file = path.join(dir, f)
        if (now - fs.statSync(file).mtimeMs > STALE_MS) fs.unlinkSync(file)
      } catch {}
    }
  } catch {}
}
