// Local cache of a session's own task list for the Claude Code status line and hooks (no hub call needed):
// <meshHome>/tasks/<session_id>.json = { session_id, revision, scope, items: [{id, title, status, owner}], archived, at }.
// Written atomically (tmp + rename) after every successful task tool call. Never throws; errors go to onError.
import fs from 'node:fs'
import path from 'node:path'

const SAFE_ID = /^[A-Za-z0-9._:-]{1,128}$/

export function taskCachePath(home, sessionId) {
  return path.join(home, 'tasks', `${sessionId}.json`)
}

export function writeTaskCache(home, sessionId, list, { archived = false, onError } = {}) {
  try {
    if (!list || typeof sessionId !== 'string' || !SAFE_ID.test(sessionId) || /^anon-/.test(sessionId)) return false
    const file = taskCachePath(home, sessionId)
    const rec = {
      session_id: sessionId,
      revision: Number.isInteger(list.revision) ? list.revision : 0,
      scope: typeof list.scope === 'string' ? list.scope : '',
      items: (Array.isArray(list.items) ? list.items : []).map(it => ({
        id: it.id, title: it.title, status: it.status, owner: it.owner ?? null,
      })),
      archived: !!archived,
      at: new Date().toISOString(),
    }
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(rec))
    fs.renameSync(tmp, file)
    return true
  } catch (e) {
    try { onError?.(e) } catch {}
    return false
  }
}
