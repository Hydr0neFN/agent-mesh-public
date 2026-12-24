// "Finished" must wait for a session's own background work: the transcript tracker (lib/background.js), the parser events of the
// same records, the feed's `background` field, and the hold on a real hub.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { startHub, tmpDir } from './helpers.js'
import { createBackgroundTracker } from '../lib/background.js'
import { entryToEvents, startActivityFeed, transcriptPath } from '../lib/transcript.js'
import { decryptPayload } from '../hub/push.js'

const T0 = Date.parse('2026-12-20T10:00:00Z')
let clock = 0
const at = e => ({ timestamp: new Date(T0 + 1000 * ++clock).toISOString(), uuid: `u${clock}`, ...e })
const use = (id, name, input = {}) => at({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } })
const res = (id, toolUseResult, content = 'ok', is_error = false) => at({ type: 'user', toolUseResult, message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error }] } })
const noteText = (task, status = 'completed', tuid = 'x') => `<task-notification>\n<task-id>${task}</task-id>\n<tool-use-id>${tuid}</tool-use-id>\n${status ? `<status>${status}</status>\n` : ''}<summary>s</summary>\n</task-notification>`
const note = (...a) => at({ type: 'user', message: { content: noteText(...a) } })
const queued = (...a) => at({ type: 'attachment', attachment: { type: 'queued_command', prompt: noteText(...a), commandMode: 'task-notification' } })
const turnEnd = n => at({ type: 'system', subtype: 'turn_duration', durationMs: 1, ...(n ? { pendingBackgroundAgentCount: n } : {}) })
const evalEnd = (n, status = 'settled') => at({ type: 'queue-operation', operation: 'enqueue', content: `<event nonce="a" kind="repl-eval" at="x" eval="${n}" ms="3" status="${status}"></event>` })
const track = (...es) => { const b = createBackgroundTracker(); for (const e of es) b.observe(e); return b }

test('tracker: a shell runs until its notification, delivered as a user turn or in the middle of a turn', () => {
  const start = [use('b1', 'Bash', { run_in_background: true }), res('b1', { backgroundTaskId: 'sh1' }), turnEnd()]
  assert.equal(track(...start).count(), 1, 'turn_duration counts agents only, it does not clear a shell')
  assert.equal(track(...start, note('sh1')).count(), 0)
  assert.equal(track(...start, queued('sh1', 'failed')).count(), 0)
  assert.equal(track(...start, note('other')).count(), 1)
  assert.equal(track(...start, note('sh1', '')).count(), 1, 'a notification without a status is an event, not the end')
  assert.equal(track(use('b2', 'Bash'), res('b2', { backgroundTaskId: 'sh2', timedOutAfterMs: 1000 })).count(), 1, 'moved to the background by its timeout')
  assert.equal(track(use('b2', 'Bash'), queued('sh2'), res('b2', { backgroundTaskId: 'sh2' })).count(), 0, 'Code Mode writes the launch after the end')
  assert.equal(track(use('b3', 'Bash'), res('b3', { stdout: 'x' })).count(), 0)
})

test('tracker: subagents follow the launches inside a turn and pendingBackgroundAgentCount at its end', () => {
  const start = [use('a1', 'Agent'), res('a1', { status: 'async_launched', agentId: 'ag1' })]
  assert.equal(track(...start).count(), 1)
  assert.equal(track(...start, turnEnd(1)).count(), 1, 'the same agent is not counted twice')
  assert.equal(track(...start, turnEnd(1), note('ag1')).count(), 0, 'the last turn: nothing left before its turn_duration is written')
  assert.equal(track(...start, turnEnd()).count(), 0, 'Claude Code says none is pending')
  assert.equal(track(turnEnd(1)).count(), 1, 'an agent resumed with SendMessage has no launch')
  assert.equal(track(use('a2', 'Agent'), res('a2', { status: 'completed', agentId: 'ag2' })).count(), 0, 'a foreground agent')
})

test('tracker: TaskStop, Monitor, Code Mode scripts, an earlier process, sidechain entries', () => {
  const sh = [use('b1', 'Bash'), res('b1', { backgroundTaskId: 'sh1' })]
  assert.equal(track(...sh, use('k', 'TaskStop', { task_id: 'sh1' }), res('k', {})).count(), 0)
  assert.equal(track(...sh, use('k', 'TaskStop', { task_id: 'sh1' }), res('k', 'no such task', 'no', true)).count(), 1)
  assert.equal(track(use('m', 'Monitor'), res('m', { taskId: 'mo1' })).count(), 1)
  const repl = [use('r', 'REPL'), res('r', {}, '(dispatched #7)')]
  assert.equal(track(...repl).count(), 1)
  assert.equal(track(...repl, evalEnd(7, 'detached')).count(), 1)
  assert.equal(track(...repl, evalEnd(7)).count(), 0)
  assert.equal(track(use('r', 'REPL'), evalEnd(7), res('r', {}, '(dispatched #7)')).count(), 0, 'a fast script ends before its receipt is written')
  const b = track(...sh)
  assert.equal(b.count(T0 + 1000 * (clock + 5)), 0, 'launched by a claude process that is gone')
  assert.equal(track(...sh.map(e => ({ ...e, isSidechain: true }))).count(), 0)
  b.reset(); assert.equal(b.count(), 0)
})

test('parser: a shell moved to the background becomes a task, and a mid-turn notification ends it', () => {
  const names = new Map()
  const evs = [use('b1', 'Bash', { command: 'make' }), res('b1', { backgroundTaskId: 'sh1' }), queued('sh1', 'completed', 'b1')].flatMap(e => entryToEvents(e, names)).filter(e => e.k === 'agent')
  assert.deepEqual(evs.map(e => [e.aid, e.ph, e.status]), [['b1', 'start', 'running'], ['b1', 'end', 'done']])
  assert.deepEqual(entryToEvents(at({ type: 'attachment', attachment: { type: 'queued_command', prompt: 'typed by the owner' } })), [])
})

test('parser: a message the owner typed while the session was working is a user event', () => {
  const typed = (prompt, a = {}, e = {}) => entryToEvents(at({ type: 'attachment', attachment: { type: 'queued_command', prompt, commandMode: 'prompt', origin: { kind: 'human' }, humanTurn: true, ...a }, ...e }))
  const [ev] = typed('why is it slow?')
  assert.equal(ev.k, 'user'); assert.equal(ev.text, 'why is it slow?'); assert.ok(ev.id)
  assert.deepEqual(typed([{ type: 'text', text: 'look at this' }, { type: 'image', source: {} }]).map(x => [x.k, x.text]), [['user', 'look at this']])
  assert.ok(!typed('token ghp_abcdefghijklmnopqrstuvwxyz0123456789')[0].text.includes('ghp_abcdef'), 'redacted like any other input')
  assert.deepEqual(typed('from a peer', { origin: { kind: 'peer' }, isMeta: true }), [], 'a mesh message has its own bubble')
  assert.deepEqual(typed('meta', { isMeta: true }), [])
  assert.deepEqual(typed('side', {}, { isSidechain: true }), [])
  assert.deepEqual(entryToEvents(at({ type: 'attachment', attachment: { type: 'queued_command', prompt: 'p', commandMode: 'prompt', origin: { kind: 'human' } } }), new Map(), { sidechain: true }), [])
})

test('feed: every post carries `background`; a change alone is posted', async () => {
  const dir = tmpDir(), env = { CLAUDE_CONFIG_DIR: dir }, sent = []
  const file = transcriptPath('sid-1', '/w', env)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const add = (...es) => fs.appendFileSync(file, es.map(e => JSON.stringify(e) + '\n').join(''))
  let t = T0
  const feed = startActivityFeed({ sessionId: 'sid-1', cwd: '/w', env, send: async p => { sent.push(p) }, readStatus: () => ({ status: 'idle' }), now: () => t, timers: false, accountId: () => null })
  add(use('b1', 'Bash'), res('b1', { backgroundTaskId: 'sh1' }))
  await feed.tick()
  assert.equal(sent.at(-1).background, 1)
  const n = sent.length
  add(turnEnd()); t += 2000; await feed.tick()
  assert.equal(sent.length, n, 'nothing new to say')
  add(queued('sh1')); t += 2000; await feed.tick()
  assert.equal(sent.at(-1).background, 0)
  feed.stop()
})

// ---- the hold on a real hub ----

const sleep = ms => new Promise(r => setTimeout(r, ms))
async function hub(config = {}) {
  const reqs = []
  const svc = http.createServer((q, r) => { const c = []; q.on('data', d => c.push(d)); q.on('end', () => { reqs.push(Buffer.concat(c)); r.statusCode = 201; r.end() }) })
  await new Promise(r => svc.listen(0, '127.0.0.1', r))
  const h = await startHub({ nodes: { phone: { trust: 'auto' }, pc: { trust: 'ask-human' } }, config: { push_min_busy_s: 0, push_finished_gap_s: 0, push_background_grace_s: 0.05, ...config }, hubOptions: { pushOptions: { allowInsecure: true }, notifyOptions: { windowMs: 20 } } })
  const reg = async (node, session, extra = {}) => { const r = await h.call(node, 'POST', '/v1/register', { session, session_id: `sid-${session}`, ...extra }); assert.equal(r.status, 200); return { 'x-mesh-token': r.body.token, 'x-mesh-session-id': r.body.session_id } }
  let dev = await reg('pc', 'dev'); const p = await reg('phone', 'mobile', { chat: true, poll_wait_s: 0 })
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys()
  const pub = ecdh.getPublicKey().toString('base64url'), auth = crypto.randomBytes(16).toString('base64url')
  const s = await h.call('phone', 'POST', '/v1/chat/push/subscribe', { session: 'mobile', subscription: { endpoint: `http://127.0.0.1:${svc.address().port}/push/one`, keys: { p256dh: pub, auth } } }, p)
  assert.equal(s.status, 200)
  return {
    send: async () => { const r = await h.call('phone', 'POST', '/v1/send', { to: 'pc/dev', text: 'do B', from_session: 'mobile' }, p); assert.equal(r.status, 200) },
    mine: async () => { const r = await h.call('phone', 'POST', '/v1/chat/push/prefs', { session: 'mobile', scope: 'mine' }, p); assert.equal(r.status, 200) },
    restart: async () => { assert.equal((await h.call('pc', 'POST', '/v1/unregister', { session: 'dev' }, dev)).status, 200); dev = await reg('pc', 'dev', { session_id: 'sid-new' }) },
    stop: () => h.stop(),
    post: async (status, extra = {}) => { const r = await h.call('pc', 'POST', '/v1/activity', { session: 'dev', events: [], status, ...extra }, dev); assert.equal(r.status, 200) },
    titles: async () => { await sleep(150); return reqs.map(b => JSON.parse(decryptPayload(b, ecdh.getPrivateKey(), pub, auth).toString()).title) },
    close: async stopped => { if (!stopped) await h.stop(); svc.closeAllConnections(); await new Promise(r => svc.close(r)) },
  }
}

test('hub: a turn that ends with background work is silent; the turn that ends without any is "finished", once', async () => {
  const x = await hub()
  try {
    await x.post('busy', { background: 1 }); await x.post('idle', { background: 1 })
    assert.deepEqual(await x.titles(), [])
    await x.post('busy', { background: 1, housekeeping: true }); await x.post('idle', { background: 1, housekeeping: true })
    assert.deepEqual(await x.titles(), [], 'a [keep-warm] turn in between changes nothing')
    await x.post('busy', { background: 0 }); await x.post('idle', { background: 0 })
    assert.deepEqual(await x.titles(), ['Finished'])
    await x.post('idle', { background: 0 })
    assert.deepEqual(await x.titles(), ['Finished'])
  } finally { await x.close() }
})

test('hub: work that ends without starting a turn is "finished" after the grace; a turn within it cancels that', async () => {
  const x = await hub()
  try {
    await x.post('busy', { background: 1 }); await x.post('idle', { background: 1 }); await x.post('idle', { background: 0 })
    await x.post('busy', { background: 0 })
    assert.deepEqual(await x.titles(), [], 'the end of the work started a turn')
    await x.post('idle', { background: 2 }); await x.post('idle', { background: 0 })
    assert.deepEqual(await x.titles(), ['Finished'])
  } finally { await x.close() }
})

test('hub: the short idle between the end of a subagent and the turn that takes its result is not "finished"', async () => {
  const x = await hub({ push_background_grace_s: 0.2 })
  try {
    // Claude Code stays busy while the subagent runs, shows idle for a second when it ends, then runs one more turn
    await x.post('busy', { background: 1 }); await x.post('busy', { background: 0 }); await x.post('idle', { background: 0 })
    await sleep(50); await x.post('busy', { background: 0 })
    await sleep(200)
    assert.deepEqual(await x.titles(), [])
    await x.post('idle', { background: 0 })
    await sleep(150)
    assert.deepEqual(await x.titles(), ['Finished'])
    await x.post('busy', { background: 0 }); await x.post('idle', { background: 0 })
    await sleep(20)
    assert.equal((await x.titles()).length, 2, 'the next stretch, without background work, does not wait')
  } finally { await x.close() }
})

test('hub: a long hold earns one "still running" push, and "finished" still follows', async () => {
  const x = await hub({ push_background_notice_s: 0.05 })
  try {
    await x.post('busy', { background: 1 }); await x.post('idle', { background: 1 })
    await sleep(80)
    await x.post('idle', { background: 1 }); await x.post('idle', { background: 1 })
    assert.deepEqual(await x.titles(), ['Still running in background'])
    await x.post('busy', { background: 0 }); await x.post('idle', { background: 0 })
    assert.deepEqual(await x.titles(), ['Still running in background', 'Finished'])
  } finally { await x.close() }
})

test('hub: an older client without `background` is judged by its agents list', async () => {
  const x = await hub()
  const ev = (ph, status) => ({ id: `e-${ph}`, t: Date.now(), k: 'agent', aid: 'a1', ph, status })
  try {
    await x.post('busy', { events: [ev('start', 'running')] }); await x.post('idle')
    assert.deepEqual(await x.titles(), [])
    await x.post('busy', { events: [ev('end', 'done')] }); await x.post('idle')
    assert.deepEqual(await x.titles(), ['Finished'])
  } finally { await x.close() }
})

test('hub: a new turn or new background work cancels the wait; it starts again from the last end', async () => {
  const x = await hub({ push_background_grace_s: 0.4 })
  try {
    await x.post('busy', { background: 1 }); await x.post('idle', { background: 0 })      // short idle: the wait starts
    await x.post('busy', { background: 0 }); await sleep(100)
    await x.post('idle', { background: 1 }); await sleep(150)
    await x.post('idle', { background: 0 })
    assert.deepEqual(await x.titles(), [], 'the first wait would have ended here')
    await sleep(400)
    assert.deepEqual(await x.titles(), ['Finished'])
  } finally { await x.close() }
})

test('hub: a phone request that arrives during the wait gets its own "finished"', async () => {
  const x = await hub({ push_background_grace_s: 0.2 })
  try {
    await x.mine(); await x.send()
    await x.post('busy', { background: 1 }); await x.post('idle', { background: 0 }); await sleep(50)
    await x.send(); await sleep(200)
    await x.post('busy', { background: 0 }); await x.post('idle', { background: 0 })
    assert.deepEqual(await x.titles(), ['Finished', 'Finished'])
  } finally { await x.close() }
})

test('hub: a hub stop during the wait still tells the phone; a session restart drops the hold of its dead work', async () => {
  const x = await hub({ push_background_grace_s: 5 })
  let stopped = false
  try {
    await x.post('busy', { background: 1 }); await x.post('idle', { background: 0 })
    await x.stop(); stopped = true
    assert.deepEqual(await x.titles(), ['Finished'])
  } finally { await x.close(stopped) }
  const y = await hub()
  try {
    await y.post('busy', { background: 1 }); await y.post('idle', { background: 1 })
    await y.restart(); await y.post('idle', { background: 0 })
    assert.deepEqual(await y.titles(), [])
  } finally { await y.close() }
})

test('hub: the wait is not busy time; endless background work gives one notice per phone request', async () => {
  const x = await hub({ push_min_busy_s: 0.3, push_background_grace_s: 0.35 })
  try {
    await x.post('busy', { background: 1 }); await x.post('idle', { background: 0 }); await sleep(450)
    assert.deepEqual(await x.titles(), [])
  } finally { await x.close() }
  const y = await hub({ push_background_notice_s: 0.05 })
  try {
    for (let i = 0; i < 2; i++) { await y.send(); await y.post('busy', { background: 1 }); await y.post('idle', { background: 1 }); await sleep(80); await y.post('idle', { background: 1 }); await y.post('idle', { background: 1 }) }
    assert.deepEqual(await y.titles(), ['Still running in background', 'Still running in background'])
  } finally { await y.close() }
})
