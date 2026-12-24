// The consult panel run a Claude session has going (claude-bridges consult-cli writes one JSON file per run), as
// { done, total } engines. Only these two numbers leave the machine (docs/MOBILE.md). Anything unreadable = no panel.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pidAlive } from './lineage.js'

const MAX_AGE_MS = 30 * 60_000
const MAX_ENGINES = 20        // the hub takes no more
const FINAL = new Set(['ok', 'failed', 'skipped'])
const STARTED = new Set(['running', 'ok', 'failed'])

export function readPanel(sessionId, { env = process.env, now = Date.now(), alive = pidAlive } = {}) {
  if (!sessionId) return null
  const dir = env.CONSULT_RUNS_DIR || path.join(os.homedir(), '.claude', 'state', 'consult-runs')
  let names
  try { names = fs.readdirSync(dir) } catch { return null }
  // <startedAt>-<pid>.json: old runs are skipped by name, without reading them; the newest first
  const recent = names.map(n => ({ n, at: Number(/^(\d+)-\d+\.json$/.exec(n)?.[1]) }))
    .filter(f => now - f.at < MAX_AGE_MS).sort((a, b) => b.at - a.at)
  for (const { n } of recent) {
    try {
      const r = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'))
      if (r.session !== sessionId || r.endedAt !== null || !(now - r.startedAt < MAX_AGE_MS)) continue
      if (!(Number.isInteger(r.pid) && r.pid > 0 && alive(r.pid))) continue
      // --mode first lists the whole failover chain but asks one engine at a time: only those that really ran count
      const engines = r.kind === 'first' ? r.engines.filter(e => STARTED.has(e?.state)) : r.engines
      if (!engines.length) continue
      const total = Math.min(engines.length, MAX_ENGINES)
      return { done: Math.min(engines.filter(e => FINAL.has(e?.state)).length, total), total }
    } catch { /* half-written or bad file */ }
  }
  return null
}
