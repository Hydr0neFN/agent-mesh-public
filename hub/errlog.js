// Every answer >= 400: one log line and one count in <dir>/<UTC day>.json, and the phone page's own JS errors.
// Nothing a caller wrote goes in: no query, body, name or address, only a route the hub itself names.
// An error answer needs no login, so the counts are kept in memory and written at most every 30 s (and on close).
import { readdirSync, readFileSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import { writeAtomic } from '../lib/atomic-write.js'
import { cleanText } from './taptrace.js'

export function createErrorLog({ dir, now = Date.now, logger }) {
  let day = '', counts = {}, dirty = false, pruned = ''
  const dayOf = t => new Date(t).toISOString().slice(0, 10)
  const failed = e => logger('meshd', `error counter failed: ${e.code ?? e.name}`)
  function flush() {
    if (!dirty) return
    try { writeAtomic(path.join(dir, `${day}.json`), JSON.stringify(counts)); dirty = false } catch (e) { failed(e) }
  }
  // day files older than 30 days go; looked at once per day
  function prune() {
    if (pruned === dayOf(now())) return
    pruned = dayOf(now())
    const oldest = dayOf(now() - 30 * 86400_000)
    try {
      for (const f of readdirSync(dir)) if (/^\d{4}-\d{2}-\d{2}\.json$/.test(f) && f.slice(0, 10) < oldest) unlinkSync(path.join(dir, f))
    } catch (e) { if (e.code !== 'ENOENT') failed(e) }
  }
  prune()
  const timer = setInterval(() => { flush(); prune() }, 30_000)
  timer.unref()
  function record(route, status, code, ms) {
    const c = /^[a-z0-9_]{1,40}$/i.test(code) ? code : '-'
    logger('meshd', `http ${status} ${c} ${route} ${ms}ms`)
    const d = dayOf(now())
    if (d !== day) {
      flush()
      try { counts = JSON.parse(readFileSync(path.join(dir, `${d}.json`), 'utf8')) } catch { counts = {} }
      day = d
    }
    const key = `${route} ${status} ${c}`
    counts[key] = (counts[key] ?? 0) + 1
    dirty = true
  }
  record.close = () => { clearInterval(timer); flush() }
  return record
}

// What the page sends is cut down before it is logged. A quoted run can be the owner's text (JSON.parse repeats it), so
// everything from the first quote to the last goes. `names`: the session names the hub knows.
const QUOTE = `["'\`\u2018-\u201f\u00ab\u00bb\u2039\u203a\u300c-\u300f\uff02\uff07\uff62\uff63]`
const QUOTED = new RegExp(`${QUOTE}.*${QUOTE}|${QUOTE}.*$`)
const IP = /\b\d{1,3}(\.\d{1,3}){3}\b|(?<![\w:])([0-9a-f]{0,4}:){2,7}(\d{1,3}(\.\d{1,3}){3}(?!\w)|[0-9a-f]{0,4}(?![\w:]))/gi      // v4, v6 ("::1" too), v4 in v6
const ADDRESS = /\S*[\/@#]\S*/g                                              // node/session, mail, paths, hashes
const TOKEN = /(?=[\w+=-]*\d)(?=[\w+=-]*[a-z])[\w+=-]{16,}/gi             // letters and digits mixed
export function pageErrorLine(b, names = []) {
  const at = typeof b.at === 'string' && /^[\w.-]{0,80}(:\d{1,7}){1,2}$/.test(b.at) ? b.at : '-'
  const version = typeof b.version === 'string' && /^[\w.-]{1,30}$/.test(b.version) ? b.version : '-'
  let message = cleanText(b.message, 1000).replace(QUOTED, '?').replace(IP, '[ip]').replace(ADDRESS, '[name]').replace(TOKEN, '[redacted]')
  const known = names.filter(n => typeof n === 'string' && n.length >= 3).sort((x, y) => y.length - x.length)
    .map(n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  if (known.length) message = message.replace(new RegExp(`(?<![\\w-])(${known.join('|')})(?![\\w-])`, 'gi'), '[name]')
  return `${at} v${version} ${message.replace(/[^\x20-\x7e]+/g, '?').slice(0, 200)}`
}
