// What a session still has running after its turn ended: background shells, subagents, monitors and detached Code Mode scripts.
// Claude Code's registry says "idle" as soon as the turn ends, so the hub needs this number to tell "finished" from
// "waiting for its own background work" (hub/meshd.js holds the "finished" push while it is > 0).
//
// Fed with the MAIN transcript's entries, in order. Sources (Claude Code 2.1.346 .. 2.1.354):
//   launch  toolUseResult.backgroundTaskId (a shell, also one moved to the background by its timeout), status "async_launched"
//           (a subagent), taskId of a Monitor call, and "(dispatched #N)" of a REPL call
//   end     a delivered <task-notification> with a <status> (a user turn, or a queued_command attachment when it arrived in the
//           middle of a turn), a successful TaskStop, and the repl-eval event of a script
//   count   system/turn_duration.pendingBackgroundAgentCount, written when a turn ends (absent = 0). It counts subagents only, but
//           also those resumed with SendMessage, which have no launch of their own: at that point it outranks what was counted.
// A notification that is only queued does not end anything: its delivery starts a turn, so there is no idle gap in between.
// Only ids, statuses and counts are read, never a command, a prompt or a result.
const ID_RE = /^[A-Za-z0-9_@.-]{1,128}$/
const STOP_TOOLS = new Set(['TaskStop', 'KillShell', 'KillBash'])
const MAX_TRACKED = 500
export const MAX_BACKGROUND = 99

const idOf = v => (typeof v === 'string' && ID_RE.test(v) ? v : '')
const trim = m => { while (m.size > MAX_TRACKED) m.delete(m.keys().next().value) }
const textOf = c => (typeof c === 'string' ? c : Array.isArray(c) ? c.map(b => (b?.type === 'text' && typeof b.text === 'string' ? b.text : '')).join('\n') : '')

// The task-notification text an entry delivers to the model ('' = none): a user turn, or a queued_command attachment.
export function notificationText(entry) {
  let t = ''
  if (entry?.type === 'user' && !entry.isMeta) t = textOf(entry.message?.content)
  else if (entry?.type === 'attachment' && entry.attachment?.type === 'queued_command') t = textOf(entry.attachment.prompt)
  return /^\s*<task-notification>/.test(t) ? t : ''
}

export function createBackgroundTracker() {
  const tasks = new Map()       // shell / monitor id -> launch time
  const agents = new Map()      // subagent id -> launch time
  const scripts = new Map()     // REPL eval number -> dispatch time
  const ended = new Set()       // ids that ended: a Code Mode script's tool results are written when the script ends, so an end can come first
  const early = new Set()       // evals whose end was logged before their "(dispatched #N)" result
  const calls = new Map()       // tool_use id -> { name, task } of the tools whose result matters
  let reported = 0, reportedAt = 0, exact = false      // the last pendingBackgroundAgentCount; exact: no turn started since

  const reset = () => { for (const m of [tasks, agents, scripts, ended, early, calls]) m.clear(); reported = 0; reportedAt = 0; exact = false }
  const remember = (set, v) => { set.add(v); if (set.size > MAX_TRACKED) set.delete(set.values().next().value) }
  const end = id => {
    remember(ended, id)
    if (tasks.delete(id)) return
    agents.delete(id)
    if (reported > 0) reported--
  }

  function observe(e) {
    if (!e || typeof e !== 'object' || e.isSidechain) return
    const parsed = Date.parse(e.timestamp)
    const t = Number.isFinite(parsed) ? parsed : Date.now()
    if (e.type === 'system') {
      if (e.subtype !== 'turn_duration') return
      const n = e.pendingBackgroundAgentCount
      reported = Number.isInteger(n) && n > 0 ? n : 0
      reportedAt = t; exact = true
      if (!reported) agents.clear()
      return
    }
    if (e.type === 'queue-operation') {
      if (e.operation !== 'enqueue' || typeof e.content !== 'string') return
      for (const m of e.content.matchAll(/<event\b([^>]*\bkind="repl-eval"[^>]*)>/g)) {
        const n = /\beval="(\d{1,9})"/.exec(m[1])?.[1]
        if (!n || /\bstatus="(?:detached|late)"/.test(m[1])) continue      // still running / output of a script that ended before
        if (!scripts.delete(n)) remember(early, n)
      }
      return
    }
    const note = notificationText(e)
    if (note) {
      exact = false
      const id = idOf(/<task-id>([^<]{1,128})<\/task-id>/.exec(note)?.[1]?.trim())
      if (id && /<status>[^<]+<\/status>/.test(note)) end(id)      // no status = a monitor's event, it goes on
      return
    }
    if (e.type !== 'user' && e.type !== 'assistant') return
    const content = Array.isArray(e.message?.content) ? e.message.content : []
    if (e.type === 'assistant') exact = false
    for (const b of content) {
      if (b?.type === 'tool_use' && typeof b.id === 'string') {
        if (STOP_TOOLS.has(b.name)) calls.set(b.id, { name: 'stop', task: idOf(b.input?.task_id ?? b.input?.shell_id) })
        else if (b.name === 'Monitor' || b.name === 'REPL') calls.set(b.id, { name: b.name })
        trim(calls)
      } else if (b?.type === 'tool_result') {
        const call = calls.get(b.tool_use_id)
        calls.delete(b.tool_use_id)
        const r = e.toolUseResult && typeof e.toolUseResult === 'object' ? e.toolUseResult : {}
        if (call?.name === 'REPL') {
          const n = /^\s*\(dispatched #(\d{1,9})\)/.exec(textOf(b.content))?.[1]
          if (n && !early.delete(n)) { scripts.set(n, t); trim(scripts) }
        }
        if (b.is_error === true) continue
        if (call?.name === 'stop' && call.task) end(call.task)
        const task = idOf(r.backgroundTaskId) || (call?.name === 'Monitor' ? idOf(r.taskId) : '')
        if (task && !ended.has(task)) { tasks.set(task, t); trim(tasks) }
        if (r.status === 'async_launched' && idOf(r.agentId) && !ended.has(r.agentId)) { agents.set(r.agentId, t); trim(agents) }
      }
    }
  }

  // since (ms): when this claude process started; what an earlier process launched died with it
  function count(since = 0) {
    const live = m => { let n = 0; for (const t of m.values()) if (t >= since) n++; return n }
    const rep = reportedAt >= since ? reported : 0
    const subs = exact && reportedAt >= since ? rep : Math.max(rep, live(agents))
    return Math.min(MAX_BACKGROUND, live(tasks) + live(scripts) + subs)
  }

  return { observe, reset, count }
}
