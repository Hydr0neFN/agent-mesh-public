// Append-only audit log of control actions (approvals, ...): one JSON object per line in
// <state dir>/audit.jsonl, bounded to the newest MAX_AUDIT_ENTRIES (the file is rewritten when it grows
// to twice that). `audit.record({ who, action, target, result })` never throws; the phone reads it
// through GET /v1/audit.
import fs from 'node:fs'
import path from 'node:path'

export const MAX_AUDIT_ENTRIES = 2000
const FIELD_MAX = 200

const clean = v => String(v ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, FIELD_MAX)

export function createAudit({ file = null, now = Date.now, max = MAX_AUDIT_ENTRIES, logger = () => {} } = {}) {
  let entries = []
  let onDisk = 0       // lines in the file
  if (file) {
    try {
      const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
      for (const line of lines) { try { const e = JSON.parse(line); if (e && typeof e.t === 'number' && typeof e.action === 'string') entries.push(e) } catch { /* torn line */ } }
      onDisk = lines.length
      if (entries.length > max) entries = entries.slice(-max)
    } catch { /* no file yet */ }
  }

  function rewrite() {
    const tmp = `${file}.tmp`
    fs.writeFileSync(tmp, entries.map(e => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : ''), { mode: 0o600 })
    fs.renameSync(tmp, file)
    onDisk = entries.length
  }

  return {
    record({ who, action, target = '', result = '' }) {
      const e = { t: now(), who: clean(who), action: clean(action), target: clean(target), result: clean(result) }
      entries.push(e)
      if (entries.length > max) entries = entries.slice(-max)
      if (file) {
        try {
          fs.mkdirSync(path.dirname(file), { recursive: true })
          if (onDisk >= max * 2) rewrite()
          else { fs.appendFileSync(file, JSON.stringify(e) + '\n', { mode: 0o600 }); onDisk++ }
        } catch (err) { logger('meshd', `audit not written: ${err.message}`) }
      }
      return e
    },
    // newest first
    list(limit = 100) {
      const n = Math.max(1, Math.min(max, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : 100))
      return entries.slice(-n).reverse()
    },
    size: () => entries.length,
  }
}

// In-memory instance for code that has no hub (the hub makes its own, backed by <state dir>/audit.jsonl).
export const audit = createAudit()
