// Subagents and background tasks in the activity feed: transcript -> agent events (privacy rules), the
// subagent transcript watcher (synthetic layout, same shape as Claude Code's), the hub's agents list and
// per-agent feeds, and the folding of lifecycle events into one status.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { tmpDir, startHub } from './helpers.js'
import { entryToEvents, sanitizeEvent, createSubagentWatcher, createTailer, MAX_SUB_TEXT } from '../lib/transcript.js'
import { foldAgents, countRunning, AGENT_STALE_MS, AGENT_UNKNOWN_MS } from '../hub/agents.js'

const T0 = Date.parse('2026-03-01T10:00:00Z')
const iso = ms => new Date(T0 + ms).toISOString()
const PROMPT = 'SECRET-PROMPT-DO-NOT-FORWARD review the auth module and password=hunter2hunter2'

const assistantTool = (uuid, id, name, input, ms = 0) => ({ type: 'assistant', uuid, timestamp: iso(ms), message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } })
const toolResult = (uuid, id, content, extra = {}, ms = 0) => ({ type: 'user', uuid, timestamp: iso(ms), toolUseResult: extra.tur, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, ...(extra.is_error ? { is_error: true } : {}) }] } })
const notification = (uuid, body, ms = 0) => ({ type: 'user', uuid, timestamp: iso(ms), origin: { kind: 'task-notification' }, message: { role: 'user', content: `<task-notification>\n${body}\n</task-notification>` } })
const agentEvents = evs => evs.filter(e => e.k === 'agent')

test('Agent tool call -> a start event with name, type and description only; the prompt never leaves', () => {
  const names = new Map()
  const evs = entryToEvents(assistantTool('u1', 'toolu_A', 'Agent', { subagent_type: 'builder', name: 'builder-x', description: 'Mobile remote phase 2', prompt: PROMPT, run_in_background: true }), names)
  const start = agentEvents(evs)
  assert.equal(start.length, 1)
  assert.deepEqual({ aid: start[0].aid, ph: start[0].ph, status: start[0].status, name: start[0].name, atype: start[0].atype, text: start[0].text, bg: start[0].bg }, { aid: 'toolu_A', ph: 'start', status: 'running', name: 'builder-x', atype: 'builder', text: 'Mobile remote phase 2', bg: true })
  assert.equal(JSON.stringify(evs).includes('SECRET-PROMPT'), false)
  assert.equal(JSON.stringify(evs).includes('hunter2'), false)
  // the ordinary tool event is still there (the feed shows "Agent <description>")
  assert.ok(evs.some(e => e.k === 'tool' && e.name === 'Agent'))
})

test('Task tool without a name: type falls back to the tool, a long description is cut and redacted', () => {
  const evs = entryToEvents(assistantTool('u2', 'toolu_B', 'Task', { description: 'x'.repeat(400) + ' token=abcdef123456789' }), new Map())
  const a = agentEvents(evs)[0]
  assert.equal(a.atype, 'Task')
  assert.ok(a.text.length <= 120)
  assert.equal(a.bg, undefined)
})

test('background Bash counts as a background task; its command is summarised, never its output', () => {
  const names = new Map()
  const evs = entryToEvents(assistantTool('u3', 'toolu_C', 'Bash', { command: 'npm run build -- --token=abcdef0123456789', description: 'Build in background', run_in_background: true }), names)
  const a = agentEvents(evs)[0]
  assert.equal(a.atype, 'Bash')
  assert.equal(a.text, 'Build in background')
  assert.equal(a.bg, true)
  const res = entryToEvents(toolResult('u4', 'toolu_C', 'Command running in background with ID: b123', { tur: { backgroundTaskId: 'b123', stdout: 'SECRET OUTPUT' } }), names)
  assert.deepEqual(agentEvents(res), [], 'launching is not finishing')
  assert.equal(JSON.stringify(res).includes('SECRET OUTPUT'), false)
})

test('results: teammate_spawned / async_launched link the subagent and do not end it; a foreground result ends it; an error fails it', () => {
  const names = new Map()
  entryToEvents(assistantTool('a1', 'toolu_bg', 'Agent', { description: 'bg', run_in_background: true }), names)
  entryToEvents(assistantTool('a2', 'toolu_fg', 'Agent', { description: 'fg' }), names)
  entryToEvents(assistantTool('a3', 'toolu_err', 'Agent', { description: 'boom' }), names)

  const launched = agentEvents(entryToEvents(toolResult('r1', 'toolu_bg', { status: 'async_launched' }, { tur: { status: 'async_launched', agentId: 'a0123456789abcdef', prompt: PROMPT, outputFile: '/tmp/x' } }), names))
  assert.deepEqual(launched.map(e => [e.ph, e.sub]), [['link', 'a0123456789abcdef']])

  const team = agentEvents(entryToEvents(toolResult('r1b', 'toolu_bg', { status: 'teammate_spawned' }, { tur: { status: 'teammate_spawned', agentId: 'abuilder-x-1234', prompt: PROMPT } }), names))
  assert.deepEqual(team.map(e => e.ph), ['link'])
  assert.equal(JSON.stringify(team).includes('SECRET-PROMPT'), false)

  const fg = agentEvents(entryToEvents(toolResult('r2', 'toolu_fg', 'final report with sk-abcdefghijklmnopqrstuvwx', { tur: { status: 'completed', agentId: 'afg1' } }), names))
  assert.deepEqual(fg.map(e => [e.ph, e.status]), [['link', undefined], ['end', 'done']])
  assert.equal(JSON.stringify(fg).includes('final report'), false, 'result bodies are never read')

  const err = entryToEvents(toolResult('r3', 'toolu_err', 'Error: agent crashed\nstack...', { is_error: true }), names)
  assert.deepEqual(agentEvents(err).map(e => [e.ph, e.status]), [['end', 'failed']])
  assert.ok(err.some(e => e.k === 'error' && e.text === 'Error: agent crashed'), 'the normal error line is kept too')
})

test('stopping: a successful TaskStop / KillShell result ends the agent it names (by agentId, backgroundTaskId or name); failures and unknown ids end nothing', () => {
  const names = new Map()
  entryToEvents(assistantTool('s1', 'toolu_ag', 'Agent', { description: 'bg agent', run_in_background: true }), names)
  entryToEvents(toolResult('s2', 'toolu_ag', { status: 'async_launched' }, { tur: { status: 'async_launched', agentId: 'a0123456789abcdef' } }), names)
  entryToEvents(assistantTool('s3', 'toolu_sh', 'Bash', { command: 'sleep 999', run_in_background: true }), names)
  entryToEvents(toolResult('s4', 'toolu_sh', 'running', { tur: { backgroundTaskId: 'bh6bpysc2', stdout: '' } }), names)
  entryToEvents(assistantTool('s5', 'toolu_tm', 'Agent', { name: 'builder-x', subagent_type: 'builder', description: 'teammate' }), names)

  const stop = (n, name, input, tur, extra = {}) => {
    entryToEvents(assistantTool(`k${n}`, `toolu_stop${n}`, name, input), names)
    return agentEvents(entryToEvents(toolResult(`kr${n}`, `toolu_stop${n}`, 'ok', { tur, ...extra }), names)).map(e => [e.aid, e.ph, e.status])
  }
  assert.deepEqual(stop(1, 'TaskStop', { task_id: 'a0123456789abcdef' }, { message: 'Stopped', task_id: 't1', task_type: 'local_agent' }), [['toolu_ag', 'end', 'stopped']], 'agent id')
  assert.deepEqual(stop(2, 'TaskStop', { task_id: 'bh6bpysc2' }, { message: 'Stopped', task_id: 'bh6bpysc2', task_type: 'local_bash' }), [['toolu_sh', 'end', 'stopped']], 'background Bash task id')
  assert.deepEqual(stop(3, 'TaskStop', { task_id: 'builder-x' }, { message: 'Stopped', task_type: 'in_process_teammate' }), [['toolu_tm', 'end', 'stopped']], 'teammate name')
  assert.deepEqual(stop(4, 'KillShell', { shell_id: 'bh6bpysc2' }, { message: 'Killed' }), [['toolu_sh', 'end', 'stopped']], 'legacy KillShell / shell_id')
  assert.deepEqual(stop(5, 'TaskStop', { task_id: 'a0123456789abcdef' }, undefined), [], 'no structured result: not reported as stopped')
  assert.deepEqual(stop(6, 'TaskStop', { task_id: 'a0123456789abcdef' }, { message: 'no such task' }, { is_error: true }).filter(e => e[1] === 'end'), [], 'an error result does not end it (the generic error event still shows)')
  assert.deepEqual(stop(7, 'TaskStop', { task_id: 'never-launched' }, { message: 'Stopped' }), [], 'an id nobody launched in this transcript is ignored')
  assert.deepEqual(stop(8, 'TaskStop', {}, { message: 'Stopped' }), [])
})

test('task-notification: becomes an agent end event, never a user message; summary redacted; unknown status ignored', () => {
  const ok = entryToEvents(notification('n1', '<task-id>b5e994era</task-id>\n<tool-use-id>toolu_bg</tool-use-id>\n<output-file>C:\\x\\y.txt</output-file>\n<status>completed</status>\n<summary>Agent "x" completed with sk-abcdefghijklmnopqrstuvwx</summary>'))
  assert.equal(ok.some(e => e.k === 'user'), false)
  assert.equal(ok.length, 1)
  assert.deepEqual([ok[0].aid, ok[0].ph, ok[0].status], ['toolu_bg', 'end', 'done'])
  assert.equal(ok[0].text.includes('sk-abcdef'), false)

  const failed = entryToEvents(notification('n2', '<task-id>t1</task-id>\n<status>failed</status>\n<summary>nope</summary>'))
  assert.deepEqual([failed[0].aid, failed[0].status], ['t1', 'failed'], 'falls back to the task id')
  const killed = entryToEvents(notification('n3', '<tool-use-id>toolu_k</tool-use-id>\n<status>killed</status>'))
  assert.equal(killed[0].status, 'stopped')
  assert.deepEqual(entryToEvents(notification('n4', '<tool-use-id>toolu_k</tool-use-id>\n<status>weird</status>')), [])
})

test('sidechain mode: the subagent\'s prompt is dropped, its text is capped, tool results are never read', () => {
  const side = o => ({ ...o, isSidechain: true })
  const opts = { sidechain: true }
  assert.deepEqual(entryToEvents(side({ type: 'user', uuid: 's1', timestamp: iso(0), message: { role: 'user', content: PROMPT } }), new Map(), opts), [])
  assert.deepEqual(entryToEvents(side({ type: 'user', uuid: 's2', timestamp: iso(0), message: { role: 'user', content: PROMPT } }), new Map()), [], 'main-mode ignores sidechain entries')
  const a = entryToEvents(side({ type: 'assistant', uuid: 's3', timestamp: iso(0), message: { role: 'assistant', content: [{ type: 'text', text: 'y'.repeat(2000) }, { type: 'tool_use', id: 't', name: 'Read', input: { file_path: '/a/b.js', content: 'FILE BODY' } }] } }), new Map(), opts)
  assert.equal(a[0].text.length, MAX_SUB_TEXT)
  assert.deepEqual([a[1].k, a[1].name, a[1].arg], ['tool', 'Read', '/a/b.js'])
  const r = entryToEvents(side({ type: 'user', uuid: 's4', timestamp: iso(0), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'FILE BODY' }] } }), new Map(), opts)
  assert.deepEqual(r, [])
  // nested Agent calls inside a subagent are not turned into agent rows of the main session
  assert.deepEqual(agentEvents(entryToEvents(side(assistantTool('s5', 'toolu_n', 'Agent', { description: 'nested' })), new Map(), opts)), [])
})

test('sanitizeEvent: agent events are rebuilt from known fields; bad phases and unknown statuses are refused; a subagent prompt is never stored', () => {
  const now = Date.now()
  const ok = sanitizeEvent({ k: 'agent', t: now, aid: 'toolu_A', ph: 'start', status: 'running', name: 'b<script>', atype: 'builder', text: 'desc token=abcdef123456789\nline2', sub: 'a1', bg: true, extra: 'x', prompt: PROMPT }, now)
  assert.deepEqual(Object.keys(ok).sort(), ['aid', 'atype', 'bg', 'k', 'name', 'ph', 'status', 'sub', 't', 'text'])
  assert.equal(ok.name, 'bscript')
  assert.equal(ok.text.includes('abcdef12345'), false)
  assert.equal(ok.text.includes('\n'), false)
  assert.equal(sanitizeEvent({ k: 'agent', aid: 'x', ph: 'bogus' }, now), null)
  assert.equal(sanitizeEvent({ k: 'agent', ph: 'start' }, now), null, 'needs an id')
  assert.equal(sanitizeEvent({ k: 'agent', aid: 'x', ph: 'end', status: 'exploded' }, now), null)
  assert.equal(sanitizeEvent({ k: 'agent', aid: 'x', ph: 'start', status: 'exploded', sub: '../x' }, now).sub, undefined)
  assert.equal(sanitizeEvent({ k: 'user', text: PROMPT, sub: 'a1' }, now), null)
  assert.equal(sanitizeEvent({ k: 'assistant', text: 'z'.repeat(1000), sub: 'a1' }, now).text.length, MAX_SUB_TEXT)
})

// ---- the watcher: synthetic copy of the layout Claude Code uses ----

function layout() {
  const root = tmpDir('mesh-sub-')
  const main = path.join(root, 'projects', 'C--proj', 'sess-1.jsonl')
  fs.mkdirSync(path.join(root, 'projects', 'C--proj', 'sess-1', 'subagents'), { recursive: true })
  fs.writeFileSync(main, '')
  const dir = path.join(root, 'projects', 'C--proj', 'sess-1', 'subagents')
  const writeAgent = (id, meta, lines) => {
    if (meta) fs.writeFileSync(path.join(dir, `agent-${id}.meta.json`), JSON.stringify(meta))
    fs.appendFileSync(path.join(dir, `agent-${id}.jsonl`), lines.map(l => JSON.stringify({ isSidechain: true, agentId: id, ...l }) + '\n').join(''))
  }
  return { root, main, dir, writeAgent }
}
const sideUser = (uuid, text, ms) => ({ type: 'user', uuid, timestamp: iso(ms), message: { role: 'user', content: text } })
const sideAssist = (uuid, content, ms, stop = null) => ({ type: 'assistant', uuid, timestamp: iso(ms), message: { role: 'assistant', stop_reason: stop, content } })

test('watcher: announces an agent from its meta file, tails its feed (tagged), tracks running -> done, never forwards the prompt', () => {
  const L = layout()
  L.writeAgent('a111', { agentType: 'builder', name: 'builder-x', description: 'Phase 2 work', toolUseId: 'toolu_A', spawnDepth: 1 }, [
    sideUser('x1', PROMPT, 0),
    sideAssist('x2', [{ type: 'text', text: 'Reading the code' }, { type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: 'lib/a.js' } }], 1000, 'tool_use'),
  ])
  let clock = T0 + 5000
  const w = createSubagentWatcher({ locate: () => L.main, now: () => clock })
  const first = w.poll()
  const start = first.find(e => e.k === 'agent' && e.ph === 'start')
  assert.deepEqual({ aid: start.aid, sub: start.sub, name: start.name, atype: start.atype, text: start.text, t: start.t }, { aid: 'toolu_A', sub: 'a111', name: 'builder-x', atype: 'builder', text: 'Phase 2 work', t: T0 })
  assert.deepEqual(first.filter(e => e.k !== 'agent').map(e => [e.k, e.sub, e.name || e.text]), [['assistant', 'a111', 'Reading the code'], ['tool', 'a111', 'Read']])
  assert.deepEqual(first.filter(e => e.ph === 'state').map(e => e.status), ['running'])
  assert.equal(JSON.stringify(first).includes('SECRET-PROMPT'), false)
  assert.equal(JSON.stringify(first).includes('hunter2'), false)

  assert.deepEqual(w.poll(), [], 'nothing new, nothing emitted')

  L.writeAgent('a111', null, [
    { type: 'user', uuid: 'x3', timestamp: iso(2000), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'FILE BODY SECRET' }] } },
    sideAssist('x4', [{ type: 'text', text: 'All done' }], 3000, 'end_turn'),
  ])
  const next = w.poll()
  assert.deepEqual(next.filter(e => e.ph === 'state').map(e => e.status), ['done'])
  assert.deepEqual(next.filter(e => e.k === 'assistant').map(e => e.text), ['All done'])
  assert.equal(JSON.stringify(next).includes('FILE BODY'), false)

  // the agent resumes (a teammate got a new message): running again, with a different event id
  L.writeAgent('a111', null, [sideAssist('x5', [{ type: 'tool_use', id: 'tu2', name: 'Bash', input: { command: 'ls' } }], 4000, 'tool_use')])
  const again = w.poll().filter(e => e.ph === 'state')
  assert.deepEqual(again.map(e => e.status), ['running'])
  assert.notEqual(again[0].id, first.find(e => e.ph === 'state').id)
})

test('watcher: files older than the age limit are ignored, only the newest maxAgents are followed, odd names are skipped, a missing dir is fine', () => {
  const L = layout()
  for (let i = 0; i < 5; i++) L.writeAgent(`ag${i}`, { agentType: 'x', description: `d${i}` }, [sideAssist(`u${i}`, [{ type: 'text', text: 'hi' }], i * 1000, 'end_turn')])
  fs.writeFileSync(path.join(L.dir, 'notes.txt'), 'x')
  fs.writeFileSync(path.join(L.dir, 'agent-../evil.jsonl'.replace('/', '_')), 'x')
  const old = new Date(T0 - 3 * 86_400_000)
  fs.utimesSync(path.join(L.dir, 'agent-ag0.jsonl'), old, old)
  const w = createSubagentWatcher({ locate: () => L.main, now: () => Date.now(), maxAgents: 3 })
  const starts = w.poll().filter(e => e.ph === 'start')
  assert.equal(starts.length, 3)
  assert.equal(starts.some(e => e.sub === 'ag0'), false, 'the stale one is not followed')
  assert.deepEqual(createSubagentWatcher({ locate: () => null }).poll(), [])
  assert.deepEqual(createSubagentWatcher({ locate: () => path.join(L.root, 'nowhere.jsonl') }).poll(), [])
})

test('main tailer: agent events from the transcript keep their order and ids (dedup on a restart)', () => {
  const L = layout()
  const lines = [
    assistantTool('m1', 'toolu_A', 'Agent', { description: 'Phase 2', name: 'b1', subagent_type: 'builder', run_in_background: true }, 0),
    toolResult('m2', 'toolu_A', { status: 'teammate_spawned' }, { tur: { status: 'teammate_spawned', agentId: 'a111' } }, 500),
    notification('m3', '<tool-use-id>toolu_A</tool-use-id>\n<status>completed</status>\n<summary>done</summary>', 9000),
  ]
  fs.writeFileSync(L.main, lines.map(l => JSON.stringify(l) + '\n').join(''))
  const t = createTailer({ locate: () => L.main })
  const evs = t.poll()
  assert.deepEqual(agentEvents(evs).map(e => e.ph), ['start', 'link', 'end'])
  const ids = agentEvents(evs).map(e => e.id)
  assert.equal(new Set(ids).size, 3)
  const t2 = createTailer({ locate: () => L.main })
  assert.deepEqual(agentEvents(t2.poll()).map(e => e.id), ids, 'ids are stable across tailers')
})

// ---- folding ----

test('watcher: the start and every state event of a subagent carry the same aid (the tool_use id, or the sub id without meta)', () => {
  const L = layout()
  L.writeAgent('a111', { agentType: 'builder', toolUseId: 'toolu_A' }, [sideUser('x1', 'go', 0), sideAssist('x2', [{ type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: 'a.js' } }], 1000, 'tool_use')])
  L.writeAgent('a222', null, [sideUser('y1', 'go', 0), sideAssist('y2', [{ type: 'text', text: 'hi' }], 1000, 'end_turn')])
  const w = createSubagentWatcher({ locate: () => L.main, now: () => T0 + 5000 })
  const first = agentEvents(w.poll())
  L.writeAgent('a111', null, [sideAssist('x3', [{ type: 'text', text: 'done' }], 3000, 'end_turn')])
  const all = [...first, ...agentEvents(w.poll())]
  for (const [sub, aid] of [['a111', 'toolu_A'], ['a222', 'a222']]) {
    const mine = all.filter(e => e.sub === sub)
    assert.ok(mine.some(e => e.ph === 'start') && mine.some(e => e.ph === 'state'))
    assert.deepEqual([...new Set(mine.map(e => e.aid))], [aid])
  }
  assert.equal(foldAgents(all.map((e, i) => ({ ...e, seq: i })), () => null, T0 + 6000).filter(a => a.sub === 'a111').length, 1)
})

const mk = (seq, t, extra) => ({ seq, t: T0 + t, k: 'agent', ...extra })

test('foldAgents: running until an end event; notification / state / link merge by aid; sorting; stale running becomes stopped', () => {
  const evs = [
    mk(1, 0, { aid: 'A', ph: 'start', status: 'running', name: 'one', atype: 'builder', text: 'first' }),
    mk(2, 100, { aid: 'A', ph: 'link', sub: 'a111' }),
    mk(3, 200, { aid: 'B', ph: 'start', status: 'running', atype: 'Bash', text: 'build' }),
    mk(4, 5000, { aid: 'B', ph: 'end', status: 'done' }),
    mk(5, 300, { aid: 'C', ph: 'start', status: 'running', atype: 'x', text: 'will fail' }),
    mk(6, 400, { aid: 'C', ph: 'end', status: 'failed' }),
    mk(7, 500, { aid: 'D', ph: 'end', status: 'stopped', text: 'summary only' }),
  ]
  const now = T0 + 60_000
  const subLast = sub => (sub === 'a111' ? { t: T0 + 59_000, k: 'tool', name: 'Edit', arg: 'lib/x.js' } : null)
  const list = foldAgents(evs, subLast, now)
  assert.deepEqual(list.map(a => [a.aid, a.status]), [['A', 'running'], ['B', 'done'], ['D', 'stopped'], ['C', 'failed']])
  const A = list[0]
  assert.deepEqual([A.name, A.atype, A.text, A.sub, A.t0, A.duration_ms, A.last_line], ['one', 'builder', 'first', 'a111', T0, 60_000, 'Edit lib/x.js'])
  const B = list[1]
  assert.deepEqual([B.t0, B.t1, B.duration_ms], [T0 + 200, T0 + 5000, 4800])
  assert.equal(list[2].text, 'summary only', 'a notification summary stands in for a missing description')

  // done -> running again (a resumed teammate) -> running
  const resumed = foldAgents([mk(1, 0, { aid: 'T', ph: 'start', status: 'running' }), mk(2, 1000, { aid: 'T', ph: 'state', status: 'done' }), mk(3, 2000, { aid: 'T', ph: 'state', status: 'running' })], () => null, T0 + 3000)
  assert.equal(resumed[0].status, 'running')
  assert.equal(resumed[0].t1, 0)
  // no sign of life for too long
  const stale = foldAgents([mk(1, 0, { aid: 'S', ph: 'start', status: 'running' })], () => null, T0 + AGENT_STALE_MS + 1000)
  assert.equal(stale[0].status, 'stopped')
  // events out of order still fold by time
  const shuffled = foldAgents([mk(9, 5000, { aid: 'Z', ph: 'end', status: 'done' }), mk(8, 0, { aid: 'Z', ph: 'start', status: 'running' })], () => null, T0 + 6000)
  assert.equal(shuffled[0].status, 'done')
})

// fixes-9: Claude Code reports an agent that stopped but has background work of its own as `completed` ("is waiting on its own
// background work"); it is alive and may resume, so it must stay in the running tree
const WAIT_NOTE = (tuid, task = 'a1339b6ac0d890858') => `<task-id>${task}</task-id>\n<tool-use-id>${tuid}</tool-use-id>\n<status>completed</status>\n<summary>Agent "Task 13" is waiting on its own background work</summary>\n<note>This agent stopped with background work of its own still running. It may resume on its own when that work completes or reports, and the same task-id notifies again if it does; the result below may be interim.</note>\n<result>Tests re-running</result>`

test('fixes-9: a "waiting on its own background work" notification is a running state with the sub id, not an end; a plain completed one is still an end', () => {
  const w = entryToEvents(notification('n9', WAIT_NOTE('toolu_resumed')))
  assert.equal(w.length, 1)
  assert.deepEqual([w[0].aid, w[0].ph, w[0].status, w[0].wait, w[0].sub], ['toolu_resumed', 'state', 'running', true, 'a1339b6ac0d890858'])
  assert.ok(w[0].id.endsWith(':w0') && !w[0].id.endsWith(':n0'), 'a new id: a hub that already holds the old :n0 event must still take it')
  assert.equal(w[0].text, undefined)
  const done = entryToEvents(notification('n10', '<task-id>a1339b6ac0d890858</task-id>\n<tool-use-id>toolu_x</tool-use-id>\n<status>completed</status>\n<summary>Agent "Task 13" completed</summary>'))
  assert.deepEqual([done[0].ph, done[0].status, done[0].wait], ['end', 'done', undefined])
  // the flag survives the sanitizer
  const s = sanitizeEvent(w[0])
  assert.equal(s.wait, true)
  assert.equal(sanitizeEvent({ ...w[0], wait: 'yes' }).wait, undefined)
})

test('fixes-9: foldAgents keeps a waiting sub-main running (also past the 30 min stale limit), merges the resumed call into the one agent, and a later end wins', () => {
  const mk = (seq, ms, o) => ({ seq, id: `e${seq}`, t: T0 + ms, k: 'agent', ...o })
  const base = [
    mk(1, 0, { aid: 'toolu_A', ph: 'start', status: 'running', atype: 'sub-main', text: 'Task 13', sub: 'S1', bg: true }),
    mk(2, 1000, { aid: 'toolu_A', ph: 'state', status: 'done', sub: 'S1' }),
    mk(3, 1500, { aid: 'toolu_B', ph: 'state', status: 'running', wait: true, sub: 'S1' }),      // the resumed call's tool-use id
  ]
  const at = (evs, ms) => foldAgents(evs, () => null, T0 + ms)
  let l = at(base, 2000)
  assert.equal(l.length, 1, 'no ghost row for the second tool-use id')
  assert.deepEqual([l[0].aid, l[0].status, l[0].text], ['toolu_A', 'running', 'Task 13'])
  assert.equal(at(base, AGENT_STALE_MS + 60_000)[0].status, 'running', 'waiting is not stale after 30 min')
  assert.equal(at(base, AGENT_UNKNOWN_MS + 60_000)[0].status, 'unknown')
  assert.equal(foldAgents(base, () => null, T0 + 2000, { online: false })[0].status, 'unknown')
  // it resumes (running without the flag), then finishes for good
  const resumed = [...base, mk(4, 5000, { aid: 'toolu_A', ph: 'state', status: 'running', sub: 'S1' })]
  assert.equal(at(resumed, AGENT_STALE_MS + 60_000)[0].status, 'stopped', 'a resumed agent is judged by the normal stale rule again')
  const ended = [...resumed, mk(5, 9000, { aid: 'toolu_B', ph: 'end', status: 'done', sub: 'S1' })]
  assert.equal(at(ended, 10_000)[0].status, 'done')
  // done state, then a waiting note, then a plain done state later: done
  const again = [...base, mk(6, 8000, { aid: 'toolu_A', ph: 'state', status: 'done', sub: 'S1' })]
  assert.equal(at(again, 9000)[0].status, 'done')
})

test('fixes-9: a MCP (re)start finds sub-mains that are still waiting on background work from further back than the tail window; ones notified again, or old, are not', async () => {
  const { startActivityFeed } = await import('../lib/transcript.js')
  const root = tmpDir('mesh-feedwait-')
  const env = { CLAUDE_CONFIG_DIR: root }
  const sid = 'sess-feed-w'
  const main = path.join(root, 'projects', '-work', `${sid}.jsonl`)
  fs.mkdirSync(path.dirname(main), { recursive: true })
  const now = T0 + 3 * 3600_000
  const at = ms => iso(ms)
  const lines = [
    notification('old1', WAIT_NOTE('toolu_o', 'aOLD'), -30 * 3600_000),              // older than a day
    notification('w1', WAIT_NOTE('toolu_w1', 'aWAIT1'), 1000),
    notification('w2', WAIT_NOTE('toolu_w2', 'aDONE'), 1100),
    notification('c2', '<task-id>aDONE</task-id>\n<tool-use-id>toolu_w3</tool-use-id>\n<status>completed</status>\n<summary>Agent "x" completed</summary>', 1200),    // finished for good later
    notification('w3', WAIT_NOTE('toolu_w4', 'aAGAIN'), 1300),
    notification('w4', WAIT_NOTE('toolu_w5', 'aAGAIN'), 1400),
  ]
  const pad = { type: 'assistant', uuid: 'pad', timestamp: at(2000), message: { role: 'assistant', content: [{ type: 'text', text: 'p'.repeat(1000) }] } }
  fs.writeFileSync(main, lines.map(l => JSON.stringify(l)).join('\n') + '\n' + Array.from({ length: 400 }, (_, i) => JSON.stringify({ ...pad, uuid: 'pad' + i })).join('\n') + '\n')
  assert.ok(fs.statSync(main).size > 300 * 1024, 'the notifications are outside the 256 KB backfill window')
  const sent = []
  const feed = startActivityFeed({ sessionId: sid, cwd: '/work', env, timers: false, now: () => now, send: async p => { sent.push(p) } })
  await feed.tick()
  const waits = sent.flatMap(p => p.events).filter(e => e.k === 'agent' && e.wait)
  assert.deepEqual(waits.map(e => [e.aid, e.sub]).sort(), [['toolu_w1', 'aWAIT1'], ['toolu_w5', 'aAGAIN']])
  await feed.tick()
  assert.equal(sent.flatMap(p => p.events).filter(e => e.k === 'agent' && e.wait).length, 2, 'only once per transcript')
})

test('fixes-9 review: a wait event stored first (hub or ring restarted) does not take the agent id from the original launch; a line quoting the tags does not cancel a wait', async () => {
  const mk = (seq, ms, o) => ({ seq, id: `e${seq}`, t: T0 + ms, k: 'agent', ...o })
  const evs = [
    mk(1, 1500, { aid: 'toolu_B', ph: 'state', status: 'running', wait: true, sub: 'S1' }),
    mk(2, 0, { aid: 'toolu_A', ph: 'start', status: 'running', atype: 'sub-main', text: 'Task 13', sub: 'S1' }),
    mk(3, 100, { aid: 'toolu_C', ph: 'start', status: 'running', text: 'child', parent: 'toolu_A', sub: 'S2' }),
    mk(4, 1000, { aid: 'toolu_A', ph: 'state', status: 'done', sub: 'S1' }),
  ]
  const l = foldAgents(evs, () => null, T0 + 2000)
  assert.deepEqual(l.map(a => [a.aid, a.status, a.parent || '']).sort(), [['toolu_A', 'running', ''], ['toolu_C', 'running', 'toolu_A']])
  const { scanWaitingAgents } = await import('../lib/transcript.js')
  const root = tmpDir('mesh-scanq-')
  const f = path.join(root, 'm.jsonl')
  const quote = { type: 'assistant', uuid: 'q1', timestamp: iso(2000), message: { role: 'assistant', content: [{ type: 'text', text: 'the <task-notification> <task-id>aX</task-id> tag' }] } }
  fs.writeFileSync(f, [notification('w1', WAIT_NOTE('toolu_1', 'aX'), 1000), quote].map(o => JSON.stringify(o)).join('\n') + '\n')
  assert.deepEqual(scanWaitingAgents(f, { now: () => T0 + 5000 }).map(e => e.aid), ['toolu_1'])
})

test('foldAgents: state events stored under the sub id fold into the agent announced under the tool_use id, in any stored order; others stay apart', () => {
  const start = mk(1, 0, { aid: 'toolu_A', ph: 'start', status: 'running', sub: 'a111', atype: 'builder', text: 'work' })
  const run = mk(2, 100, { aid: 'a111', ph: 'state', status: 'running', sub: 'a111' })
  const done = mk(3, 5000, { aid: 'a111', ph: 'state', status: 'done', sub: 'a111' })
  const other = [mk(4, 50, { aid: 'toolu_B', ph: 'start', status: 'running', sub: 'b222' }), mk(5, 60, { aid: 'c333', ph: 'state', status: 'running', sub: 'c333' })]
  for (const evs of [[start, run, done, ...other], [done, run, ...other, start], [...other, done, start, run]]) {
    const list = foldAgents(evs, () => null, T0 + 6000)
    assert.deepEqual(list.map(a => a.aid).sort(), ['c333', 'toolu_A', 'toolu_B'])
    const A = list.find(a => a.aid === 'toolu_A')
    assert.deepEqual([A.status, A.sub, A.atype, A.text, A.t0, A.t1], ['done', 'a111', 'builder', 'work', T0, T0 + 5000])
    assert.equal(countRunning(list), 2)
  }
  // a link event reveals the mapping the same way
  const linked = foldAgents([mk(1, 0, { aid: 'a111', ph: 'state', status: 'done', sub: 'a111' }), mk(2, 10, { aid: 'toolu_A', ph: 'link', sub: 'a111' }), mk(3, 0, { aid: 'toolu_A', ph: 'start', status: 'running' })], () => null, T0 + 1000)
  assert.deepEqual(linked.map(a => [a.aid, a.status]), [['toolu_A', 'done']])
})

test('foldAgents: an agent of an offline session or silent for 6 h is unknown, not running; an explicit end still wins', () => {
  const run = (aid, t = 0) => mk(1, t, { aid, ph: 'start', status: 'running' })
  const off = foldAgents([run('R'), mk(2, 10, { aid: 'D', ph: 'start', status: 'running' }), mk(3, 20, { aid: 'D', ph: 'end', status: 'stopped' })], () => null, T0 + 60_000, { online: false })
  assert.deepEqual(off.map(a => [a.aid, a.status]), [['D', 'stopped'], ['R', 'unknown']])
  assert.equal(foldAgents([run('R')], () => null, T0 + 60_000, { online: true })[0].status, 'running')
  assert.equal(foldAgents([run('R')], () => null, T0 + 60_000)[0].status, 'running', 'online by default')
  assert.equal(foldAgents([run('R')], () => null, T0 + AGENT_STALE_MS + 1000)[0].status, 'stopped', 'quiet for 30 min')
  assert.equal(foldAgents([run('R')], () => null, T0 + AGENT_UNKNOWN_MS - 1000)[0].status, 'stopped')
  assert.equal(foldAgents([run('R')], () => null, T0 + AGENT_UNKNOWN_MS + 1000)[0].status, 'unknown', 'quiet for more than 6 h')
  const live = sub => ({ t: T0 + AGENT_UNKNOWN_MS, k: 'tool', name: 'Read' })
  const withSub = foldAgents([run('R'), mk(2, 5, { aid: 'R', ph: 'link', sub: 'a1' })], live, T0 + AGENT_UNKNOWN_MS + 1000)
  assert.equal(withSub[0].status, 'running', 'its own transcript showed life a second ago')
  assert.equal(countRunning(off), 0)
})

// ---- the hub ----

const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'read-only' } }
const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })
async function reg(h, node, session, extra = {}) {
  const r = await h.call(node, 'POST', '/v1/register', { session, session_id: `sid-${node}-${session}`, ...extra })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return { ...r.body, headers: hdr(r.body) }
}
const nowMs = () => Date.now()

test('hub: agents list, per-agent feed, separate rings, running chip on the home list, privacy of what is stored', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const dev = await reg(h, 'pc', 'dev')
    const p = await reg(h, 'phone', 'mobile', { chat: true, poll_wait_s: 0 })
    const t = nowMs()
    const events = [
      { id: 'm1', t: t - 5000, k: 'assistant', text: 'main feed text' },
      { id: 'ag1', t: t - 4000, k: 'agent', aid: 'toolu_A', ph: 'start', status: 'running', name: 'builder-x', atype: 'builder', text: 'Phase 2 work', bg: true, prompt: PROMPT },
      { id: 'ag2', t: t - 3900, k: 'agent', aid: 'toolu_A', ph: 'link', sub: 'a111' },
      { id: 'sub1', t: t - 3000, k: 'tool', name: 'Read', arg: 'lib/a.js', sub: 'a111' },
      { id: 'sub2', t: t - 2000, k: 'assistant', text: 'working on it', sub: 'a111' },
      { id: 'sub3', t: t - 1500, k: 'user', text: PROMPT, sub: 'a111' },
      { id: 'ag3', t: t - 3500, k: 'agent', aid: 'toolu_B', ph: 'start', status: 'running', atype: 'Bash', text: 'build' },
      { id: 'ag4', t: t - 1000, k: 'agent', aid: 'toolu_B', ph: 'end', status: 'done' },
    ]
    const r = await h.call('pc', 'POST', '/v1/activity', { session: 'dev', events, status: 'busy' }, dev.headers)
    assert.equal(r.status, 200)
    assert.equal(r.body.accepted, 7, 'the subagent prompt was refused')

    const agents = await h.call('phone', 'GET', '/v1/chat/agents?session=mobile&peer=pc%2Fdev', undefined, p.headers)
    assert.equal(agents.status, 200)
    assert.equal(agents.body.running, 1)
    const [A, B] = agents.body.agents
    assert.deepEqual([A.aid, A.status, A.name, A.atype, A.text, A.sub, A.last_line], ['toolu_A', 'running', 'builder-x', 'builder', 'Phase 2 work', 'a111', 'working on it'])
    assert.deepEqual([B.aid, B.status], ['toolu_B', 'done'])
    assert.equal(B.sub, undefined)
    assert.equal(JSON.stringify(agents.body).includes('SECRET-PROMPT'), false)

    const main = await h.call('phone', 'GET', '/v1/chat/activity?session=mobile&peer=pc%2Fdev', undefined, p.headers)
    assert.deepEqual(main.body.events.map(e => e.text || e.name), ['main feed text'], 'agent and subagent events stay out of the main feed')

    // by aid or by subagent id
    for (const key of ['toolu_A', 'a111']) {
      const feed = await h.call('phone', 'GET', `/v1/chat/activity?session=mobile&peer=pc%2Fdev&agent=${key}`, undefined, p.headers)
      assert.equal(feed.status, 200)
      assert.deepEqual(feed.body.events.map(e => [e.k, e.name || e.text]), [['tool', 'Read'], ['assistant', 'working on it']])
      const more = await h.call('phone', 'GET', `/v1/chat/activity?session=mobile&peer=pc%2Fdev&agent=${key}&since=${feed.body.last_seq}`, undefined, p.headers)
      assert.deepEqual(more.body.events, [])
    }
    const none = await h.call('phone', 'GET', '/v1/chat/activity?session=mobile&peer=pc%2Fdev&agent=toolu_B', undefined, p.headers)
    assert.deepEqual(none.body.events, [], 'an agent without a transcript has an empty feed')
    assert.equal((await h.call('phone', 'GET', '/v1/chat/activity?session=mobile&peer=pc%2Fdev&agent=..%2F..', undefined, p.headers)).status, 400)

    const sessions = await h.call('phone', 'GET', '/v1/chat/sessions?session=mobile', undefined, p.headers)
    assert.equal(sessions.body.sessions['pc/dev'].agents_running, 1)

    // only the owner may read: an ordinary session cannot, a feed is per session
    assert.equal((await fetch(`${h.phoneUrl}/v1/chat/agents?session=dev&peer=pc%2Fdev`, { headers: dev.headers })).status, 404, 'an ordinary session is no chat session of the phone')
    const other = await reg(h, 'pc', 'other')
    assert.deepEqual((await h.call('phone', 'GET', '/v1/chat/agents?session=mobile&peer=pc%2Fother', undefined, p.headers)).body.agents, [])
    void other

    // the agent finishes: it is no longer counted as running
    await h.call('pc', 'POST', '/v1/activity', { session: 'dev', events: [{ id: 'ag5', t: nowMs(), k: 'agent', aid: 'toolu_A', ph: 'end', status: 'done' }] }, dev.headers)
    const after = await h.call('phone', 'GET', '/v1/chat/agents?session=mobile&peer=pc%2Fdev', undefined, p.headers)
    assert.equal(after.body.running, 0)
    assert.equal(after.body.agents.find(a => a.aid === 'toolu_A').status, 'done')
  } finally { await h.stop() }
})

test('hub: the agents list and the subagent feeds survive a restart; the stream pushes an agents event', async () => {
  const dataDir = tmpDir('mesh-agents-')
  let h = await startHub({ nodes: NODES, dataDir })
  let dev, p
  try {
    dev = await reg(h, 'pc', 'dev')
    p = await reg(h, 'phone', 'mobile', { chat: true, poll_wait_s: 0 })

    const ac = new AbortController()
    const res = await fetch(`${h.phoneUrl}/v1/chat/stream?session=mobile&peer=pc%2Fdev`, { headers: { ...p.headers }, signal: ac.signal })
    const frames = []
    ;(async () => {
      const dec = new TextDecoder(); let buf = ''
      try { for await (const c of res.body) { buf += dec.decode(c, { stream: true }); let i; while ((i = buf.indexOf('\n\n')) >= 0) { frames.push(buf.slice(0, i)); buf = buf.slice(i + 2) } } } catch { /* aborted */ }
    })()
    const until = async fn => { const end = Date.now() + 3000; while (!frames.some(fn)) { if (Date.now() > end) throw new Error(`no frame: ${JSON.stringify(frames)}`); await new Promise(r => setTimeout(r, 20)) } return frames.find(fn) }
    await until(f => /event: agents/.test(f))      // the initial (empty) list
    await h.call('pc', 'POST', '/v1/activity', { session: 'dev', events: [
      { id: 'a1', t: nowMs() - 100, k: 'agent', aid: 'toolu_A', ph: 'start', status: 'running', atype: 'builder', text: 'Phase 2', sub: 'a111' },
      { id: 's1', t: nowMs() - 50, k: 'tool', name: 'Edit', arg: 'x.js', sub: 'a111' },
    ] }, dev.headers)
    const live = await until(f => /event: agents/.test(f) && /toolu_A/.test(f))
    assert.equal(JSON.parse(/^data: (.*)$/m.exec(live)[1]).running, 1)
    ac.abort()
  } finally { await h.stop() }

  h = await startHub({ nodes: NODES, dataDir })      // the registry is persisted: the old tokens still work
  try {
    const agents = await h.call('phone', 'GET', '/v1/chat/agents?session=mobile&peer=pc%2Fdev', undefined, p.headers)
    assert.deepEqual(agents.body.agents.map(a => [a.aid, a.status, a.sub]), [['toolu_A', 'running', 'a111']])
    const feed = await h.call('phone', 'GET', '/v1/chat/activity?session=mobile&peer=pc%2Fdev&agent=a111', undefined, p.headers)
    assert.deepEqual(feed.body.events.map(e => e.name), ['Edit'])
  } finally { await h.stop() }
})

// ---- the push loop: subagent events ride along; "waiting" status carries its label ----

test('feed: subagent events and agent events are pushed with the main ones; waiting_for travels with a waiting status and is sanitized', async () => {
  const { startActivityFeed } = await import('../lib/transcript.js')
  const { readSessionStatus } = await import('../lib/claude-session.js')
  const root = tmpDir('mesh-feedsub-')
  const env = { CLAUDE_CONFIG_DIR: root }
  const sid = 'sess-feed-1'
  const main = path.join(root, 'projects', '-work', `${sid}.jsonl`)
  const dir = path.join(root, 'projects', '-work', sid, 'subagents')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(main, JSON.stringify(assistantTool('m1', 'toolu_A', 'Agent', { description: 'helper', run_in_background: true })) + '\n')
  fs.writeFileSync(path.join(dir, 'agent-a111.meta.json'), JSON.stringify({ agentType: 'builder', description: 'helper', toolUseId: 'toolu_A' }))
  fs.writeFileSync(path.join(dir, 'agent-a111.jsonl'), JSON.stringify({ isSidechain: true, type: 'assistant', uuid: 'z1', timestamp: iso(1), message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'q', name: 'Grep', input: { pattern: 'foo' } }] } }) + '\n')

  const sent = []
  let status = { status: 'waiting', waitingFor: 'input needed' }
  let t = 5_000_000
  const feed = startActivityFeed({ sessionId: sid, cwd: '/work', env, timers: false, now: () => t, readStatus: () => status, send: async p => { sent.push(p) } })
  await feed.tick()
  const evs = sent.flatMap(p => p.events)
  assert.deepEqual(evs.filter(e => e.k === 'agent').map(e => [e.ph, e.sub ?? null]), [['start', null], ['start', 'a111'], ['state', 'a111']])
  assert.ok(evs.some(e => e.k === 'tool' && e.name === 'Grep' && e.sub === 'a111'))
  assert.deepEqual([sent[0].status, sent[0].waiting_for], ['waiting', 'input needed'])

  status = { status: 'busy' }; t += 1500
  await feed.tick()
  assert.equal(sent.at(-1).status, 'busy')
  assert.equal('waiting_for' in sent.at(-1), false, 'the label only goes with a waiting status')

  // the registry reader only passes a short plain label, and only while waiting
  fs.mkdirSync(path.join(root, 'sessions'), { recursive: true })
  const rec = o => fs.writeFileSync(path.join(root, 'sessions', '1.json'), JSON.stringify({ pid: 1, sessionId: 'sid-w', ...o }))
  rec({ status: 'waiting', waitingFor: '<b>input</b> needed\n' + 'x'.repeat(100) })
  assert.equal(readSessionStatus('sid-w', { env }).waitingFor, 'binputb needed' + 'x'.repeat(26))
  rec({ status: 'busy', waitingFor: 'stale' })
  assert.equal('waitingFor' in readSessionStatus('sid-w', { env }), false)
})
