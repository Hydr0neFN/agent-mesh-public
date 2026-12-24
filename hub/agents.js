// The agents list of a session (subagents and background tasks), folded from the lifecycle events
// (k: 'agent') the session's MCP server pushed. Pure functions, no state.
//
// Event phases: start (name / atype / text = description, sub = id of the subagent's own transcript,
// parent = aid of the agent that launched it, absent for top level),
// link (adds `sub` and / or `parent`), state (running | done, from the subagent transcript), end (done | failed | stopped,
// from the tool result or the task notification). A state event with wait: true is an agent that stopped but has background work of its
// own (Claude Code reports it as completed): it stays running, and a `sub` on any event folds a resumed call (new tool_use id) into the agent.

export const AGENT_STALE_MS = 30 * 60_000     // "running" with no sign of life for this long is shown as stopped
export const AGENT_UNKNOWN_MS = 6 * 3600_000  // ... and after this long as unknown (it may well still run, nobody can tell)
export const MAX_AGENTS_SHOWN = 30

const oneLine = s => String(s ?? '').replace(/\s+/g, ' ').trim()

// events: ring events of "<key>#a" (any order); subLast: (sub) -> newest event of that subagent's feed | null
// opts.online false: the session itself is gone or silent, so a "running" agent is unknown (its end may have been missed)
export function foldAgents(events, subLast = () => null, now = Date.now(), { online = true } = {}) {
  const byAid = new Map()
  // older feeds announced a subagent under its tool_use id but sent its state events under the sub id:
  // learn sub -> aid first (whatever the order), so those fold into the one agent
  const aidOfSub = new Map()
  // a wait event carries the tool_use id of a resumed call, not of the original launch: it only names a sub nobody else does
  for (const w of [false, true]) for (const ev of events) if (ev.k === 'agent' && ev.aid && ev.sub && ev.sub !== ev.aid && (ev.wait === true) === w && !aidOfSub.has(ev.sub)) aidOfSub.set(ev.sub, ev.aid)
  const ordered = [...events].sort((a, b) => a.t - b.t || a.seq - b.seq)
  for (const ev of ordered) {
    if (ev.k !== 'agent' || !ev.aid) continue
    const aid = aidOfSub.get(ev.aid) || (ev.sub && aidOfSub.get(ev.sub)) || ev.aid
    let a = byAid.get(aid)
    if (!a) { a = { aid, name: '', atype: '', text: '', sub: '', parent: '', status: '', t0: ev.t, t1: 0, last_t: ev.t }; byAid.set(aid, a) }
    if (ev.name && !a.name) a.name = ev.name
    if (ev.atype && !a.atype) a.atype = ev.atype
    if (ev.text && ev.ph !== 'end' && !a.text) a.text = ev.text
    if (ev.sub) a.sub = ev.sub
    if (ev.parent && !a.parent) a.parent = aidOfSub.get(ev.parent) || ev.parent      // first seen wins
    a.last_t = Math.max(a.last_t, ev.t)
    if (ev.ph === 'start') {
      a.t0 = Math.min(a.t0, ev.t)
      if (!a.status) a.status = 'running'
    } else if (ev.ph === 'state') {
      a.status = ev.status
      a.t1 = ev.status === 'running' ? 0 : ev.t
      a.wait = ev.wait === true      // stopped with background work of its own (alive, may resume): not judged stale after 30 min
    } else if (ev.ph === 'end') {
      a.status = ev.status
      a.t1 = ev.t
      a.wait = false
      if (ev.text && !a.text) a.text = ev.text      // no start seen (backfill): the notification summary will do
    }
  }
  // the tree: a parent that is unknown, the agent itself, or would close a cycle is dropped (the agent is top level)
  for (const a of byAid.values()) {
    if (!a.parent) continue
    let p = byAid.get(a.parent)
    for (let i = 0; p && p !== a && i <= byAid.size; i++) p = p.parent ? byAid.get(p.parent) : null
    if (!byAid.has(a.parent) || p === a || a.parent === a.aid) a.parent = ''
  }
  const out = []
  for (const a of byAid.values()) {
    const last = a.sub ? subLast(a.sub) : null
    if (last) a.last_t = Math.max(a.last_t, last.t)
    let status = a.status || 'running'
    // nothing heard for a long time: do not claim it is still running
    if (status === 'running') {
      if (!online || now - a.last_t > AGENT_UNKNOWN_MS) status = 'unknown'
      else if (!a.wait && now - a.last_t > AGENT_STALE_MS) status = 'stopped'
    }
    const end = status === 'running' ? now : (a.t1 || a.last_t)
    out.push({
      aid: a.aid, ...(a.sub ? { sub: a.sub } : {}), ...(a.parent ? { parent: a.parent } : {}), name: a.name, atype: a.atype, text: a.text, status,
      t0: a.t0, t1: status === 'running' ? 0 : end, duration_ms: Math.max(0, end - a.t0), last_t: a.last_t,
      last_line: last ? lineOf(last) : '',
    })
  }
  const rank = s => (s === 'running' ? 0 : 1)
  out.sort((x, y) => rank(x.status) - rank(y.status) || y.last_t - x.last_t)
  return out.slice(0, MAX_AGENTS_SHOWN)
}

// one short line for an activity event of a subagent
export function lineOf(ev) {
  if (ev.k === 'tool') return oneLine(`${ev.name}${ev.arg ? ' ' + ev.arg : ''}`).slice(0, 120)
  if (ev.k === 'error') return oneLine(`${ev.name || 'tool'} failed: ${ev.text || ''}`).slice(0, 120)
  return oneLine(ev.text).slice(0, 120)
}

export const countRunning = agents => agents.filter(a => a.status === 'running').length
