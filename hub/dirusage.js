// How often each directory was used to start a phone session: the "Frequent" group of the new-session picker.
// <state dir>/dir-usage.json = { v: 1, counts: { "node\u0000dir": n }, last: { "node\u0000dir": ms } } (mode 0o600, written
// atomically). Nothing but a counter and a time per key: no prompt, no session id. Bounded to MAX_KEYS keys; the lowest counts
// (oldest first among equals) are dropped. The directory recorded is the one the agentd resolved and started in, never the
// phone's text. The audit log is not used for this: it holds 2000 entries of every action, so its start history is short.
import fs from 'node:fs'
import path from 'node:path'

export const MAX_KEYS = 500
export const TOP = 3
const MAX_DIR = 1024
const MAX_COUNT = 1e9
const SEP = '\u0000'
const NODE_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/

const validNode = n => typeof n === 'string' && NODE_RE.test(n)
const validDir = d => typeof d === 'string' && d.length > 0 && d.length <= MAX_DIR && !d.includes(SEP)

export function createDirUsage({ file = null, now = Date.now, logger = () => {}, maxKeys = MAX_KEYS } = {}) {
  const counts = new Map()     // key -> n
  const last = new Map()       // key -> time of the latest use

  if (file) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (raw && raw.v === 1 && raw.counts && typeof raw.counts === 'object') {
        for (const [key, n] of Object.entries(raw.counts)) {
          const at = key.indexOf(SEP)
          if (at < 1 || !validNode(key.slice(0, at)) || !validDir(key.slice(at + 1))) continue
          if (!Number.isInteger(n) || n < 1 || n > MAX_COUNT) continue
          counts.set(key, n)
          const t = raw.last?.[key]
          last.set(key, Number.isFinite(t) && t >= 0 ? t : 0)
        }
        prune()
      }
    } catch { /* no file yet, or unreadable: start empty */ }
  }

  function prune() {
    if (counts.size <= maxKeys) return
    const keys = [...counts.keys()].sort((a, b) => counts.get(b) - counts.get(a) || last.get(b) - last.get(a))
    for (const k of keys.slice(maxKeys)) { counts.delete(k); last.delete(k) }
  }

  function save() {
    if (!file) return
    const tmp = `${file}.tmp`
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(tmp, JSON.stringify({ v: 1, counts: Object.fromEntries(counts), last: Object.fromEntries(last) }), { mode: 0o600 })
      fs.renameSync(tmp, file)
    } catch (e) { logger('meshd', `dir usage not saved: ${e.message}`) }
  }

  return {
    // one more session started in `dir` on `node`; false when node or dir is not usable
    record(node, dir) {
      if (!validNode(node) || !validDir(dir)) return false
      const key = node + SEP + dir
      counts.set(key, Math.min(MAX_COUNT, (counts.get(key) ?? 0) + 1))
      last.set(key, now())
      prune()
      save()
      return true
    },
    // the most used directories of `node`, most used first; equal counts: the more recently used first
    top(node, n = TOP) {
      if (!validNode(node)) return []
      const out = []
      for (const [key, count] of counts) {
        if (!key.startsWith(node + SEP)) continue
        out.push({ dir: key.slice(node.length + 1), count, at: last.get(key) ?? 0 })
      }
      out.sort((a, b) => b.count - a.count || b.at - a.at)
      return out.slice(0, n).map(({ dir, count }) => ({ dir, count }))
    },
    size: () => counts.size,
  }
}
