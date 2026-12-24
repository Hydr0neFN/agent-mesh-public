// Fresh dead-holder successor (identity fix A) and faster dead-pid handoff (B):
//   - lib/lineage.js: classify dead/stale holder continuation proof + defer + primaryRetryMs
//   - lib/claude-session.js: readClaudeArgs + resumeHintFromArgs
//   - hub/meshd.js: new_conversation + same-node dead-pid supersede on accepted claims
//   - mcp/mesh-mcp.js: fresh successor keeps empty task list / dormant holder, resume proof continues, same-session restart continues, fast dead-pid reclaim
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  classify,
  pidAlive,
  primaryRetryMs,
  FRESH_MS,
  PRIMARY_RETRY_MS,
  PRIMARY_RETRY_SLOW_AFTER_MS,
  PRIMARY_RETRY_SLOW_MS,
  RESUME_GIVE_UP_MS,
  RESUME_UNKNOWN_WAIT_MS,
} from '../lib/lineage.js'
import { readClaudeArgs, resumeHintFromArgs } from '../lib/claude-session.js'

const tmpDirs = []
const makeTmp = (prefix) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tmpDirs.push(d)
  return d
}
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }) })

const UUID7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const T0 = Date.parse('2026-10-25T12:00:00Z')
const cwd = process.cwd()

const tab = (cfg, key, sid, startedAt) => {
  fs.mkdirSync(path.join(cfg, 'sessions'), { recursive: true })
  fs.writeFileSync(path.join(cfg, 'sessions', `${key}.json`), JSON.stringify({
    pid: 90_000 + (startedAt % 1000),
    sessionId: sid,
    name: 'x',
    nameSource: 'derived',
    startedAt,
  }))
}

const transcript = (cfg, sid, uuids) => {
  const dir = path.join(cfg, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'))
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, `${sid}.jsonl`), uuids.map(u => JSON.stringify({ uuid: u, type: 'user' })).join('\n') + '\n')
}

const lineageOf = (home, name) => {
  try { return JSON.parse(fs.readFileSync(path.join(home, 'sessions', `${name}.json`), 'utf8')) } catch { return null }
}

const readJsonFile = (file) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

// ---- (a) classify unit cases ---------------------------------------------------------------------

test('a) classify: dead/stale derived holder without proof vs with proof, intent defer window, explicit name, and chain non-proof', () => {
  const NOW = 2_000_000
  const HOLDER_UUID = '11111111-1111-4111-8111-111111111111'
  const holder = { session_id: HOLDER_UUID, pid: 100, cwd: '/p', updated_at: NOW - 1000, claude_started_at: 5000, chain: ['chain-anc'] }
  const me = { sessionId: '22222222-2222-4222-8222-222222222222', pid: 200, cwd: '/p', sameProjectRequired: true, now: NOW, alive: () => false, mcpStartedAt: NOW - 5000 }
  const never = () => { throw new Error('must not be called') }

  // dead holder, no proof, no intent -> continues false, holderDead true, defer false
  assert.deepEqual(
    classify(holder, { ...me, resumeOf: () => false, resumeHint: () => ({ intent: false, ids: [], known: true }) }),
    { predecessor: HOLDER_UUID, sibling: false, holderDead: true, continues: false, defer: false },
  )
  // chain ancestry in rec.chain is NOT proof
  assert.deepEqual(
    classify({ ...holder, chain: [me.sessionId] }, { ...me, resumeOf: () => false }),
    { predecessor: HOLDER_UUID, sibling: false, holderDead: true, continues: false, defer: false },
  )

  // dead holder + resumeOf true -> continues true, receives holder session id + cwd
  const seen = []
  assert.deepEqual(
    classify(holder, { ...me, resumeOf: (sid, c) => { seen.push([sid, c]); return true }, resumeHint: () => ({ intent: true, ids: [], known: true }) }),
    { predecessor: HOLDER_UUID, sibling: false, holderDead: true, continues: true, defer: false },
  )
  assert.deepEqual(seen, [[HOLDER_UUID, '/p']])

  // dead holder + hint ids containing holder id (case-insensitive UUID match) -> continues true even without transcript
  assert.deepEqual(
    classify(holder, { ...me, resumeOf: never, resumeHint: () => ({ intent: true, ids: [HOLDER_UUID.toUpperCase()], known: true }) }),
    { predecessor: HOLDER_UUID, sibling: false, holderDead: true, continues: true, defer: false },
  )

  // intent + no proof inside known window -> defer true; at/past window -> defer false
  assert.deepEqual(
    classify(holder, { ...me, now: NOW, mcpStartedAt: NOW - RESUME_GIVE_UP_MS + 1, resumeOf: () => false, resumeHint: () => ({ intent: true, ids: [], known: true }) }),
    { predecessor: HOLDER_UUID, sibling: false, holderDead: true, continues: false, defer: true },
  )
  assert.deepEqual(
    classify(holder, { ...me, now: NOW, mcpStartedAt: NOW - RESUME_GIVE_UP_MS, resumeOf: () => false, resumeHint: () => ({ intent: true, ids: [], known: true }) }),
    { predecessor: HOLDER_UUID, sibling: false, holderDead: true, continues: false, defer: false },
  )

  // intent + no proof with unknown args uses RESUME_UNKNOWN_WAIT_MS
  assert.deepEqual(
    classify(holder, { ...me, now: NOW, mcpStartedAt: NOW - RESUME_UNKNOWN_WAIT_MS + 1, resumeOf: () => false, resumeHint: () => ({ intent: true, ids: [], known: false }) }),
    { predecessor: HOLDER_UUID, sibling: false, holderDead: true, continues: false, defer: true },
  )
  assert.deepEqual(
    classify(holder, { ...me, now: NOW, mcpStartedAt: NOW - RESUME_UNKNOWN_WAIT_MS, resumeOf: () => false, resumeHint: () => ({ intent: true, ids: [], known: false }) }),
    { predecessor: HOLDER_UUID, sibling: false, holderDead: true, continues: false, defer: false },
  )

  // explicit name (sameProjectRequired false): keeps legacy result (continues not false) and does not call resumeHint/resumeOf
  const expl = classify(holder, { ...me, sameProjectRequired: false, resumeOf: never, resumeHint: never })
  assert.deepEqual(expl, { predecessor: HOLDER_UUID, sibling: false })
  assert.notEqual(expl.continues, false)

  // live pid + stale heartbeat -> holderDead false
  assert.deepEqual(
    classify(holder, { ...me, alive: () => true, now: NOW + FRESH_MS + 1000, resumeOf: () => false }),
    { predecessor: HOLDER_UUID, sibling: false, holderDead: false, continues: false, defer: false },
  )

  // own record stays unchanged (no continues: false) and does not call resumeHint
  const own = classify({ session_id: me.sessionId, pid: 100, cwd: '/p', predecessor: HOLDER_UUID, updated_at: NOW }, { ...me, resumeHint: never })
  assert.deepEqual(own, { predecessor: HOLDER_UUID, sibling: false })
  assert.notEqual(own.continues, false)

  // live sibling stays unchanged and does not call resumeHint lazily
  assert.deepEqual(
    classify(holder, { ...me, alive: () => true, resumeHint: never }),
    { predecessor: null, sibling: true },
  )

  // same pid + new sid (e.g. /clear in the same claude process) continues without deferring, before hint/resumeOf lookup
  let hintCalled = false
  assert.deepEqual(
    classify(
      { ...holder, pid: me.pid },
      { ...me, alive: () => true, resumeHint: () => { hintCalled = true; return { intent: true, ids: [], known: true } }, resumeOf: never },
    ),
    { predecessor: HOLDER_UUID, sibling: false, holderDead: false, continues: true, defer: false },
  )
  assert.equal(hintCalled, false)
  assert.deepEqual(
    classify({ ...holder, pid: me.pid }, { ...me, sameProjectRequired: false, alive: () => true, resumeHint: never, resumeOf: never }),
    { predecessor: HOLDER_UUID, sibling: false },
  )
})

// ---- (b) resumeHintFromArgs and readClaudeArgs ---------------------------------------------------

test('b) resumeHintFromArgs: flags, ids, plain claude, and null', () => {
  const u1 = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  const u2 = '11111111-2222-4333-8444-555555555555'

  assert.deepEqual(resumeHintFromArgs(null), { intent: false, ids: [], known: false })
  assert.deepEqual(resumeHintFromArgs(undefined), { intent: false, ids: [], known: false })
  assert.deepEqual(resumeHintFromArgs('claude'), { intent: false, ids: [], known: true })
  assert.deepEqual(resumeHintFromArgs('claude --model opus -p "hello world"'), { intent: false, ids: [], known: true })
  assert.deepEqual(resumeHintFromArgs('claude --resume'), { intent: true, ids: [], known: true })
  assert.deepEqual(resumeHintFromArgs('claude -r'), { intent: true, ids: [], known: true })
  assert.deepEqual(resumeHintFromArgs('claude -c'), { intent: true, ids: [], known: true })
  assert.deepEqual(resumeHintFromArgs('claude --continue'), { intent: true, ids: [], known: true })
  assert.deepEqual(resumeHintFromArgs(`claude --resume=${u1}`), { intent: true, ids: [u1], known: true })
  assert.deepEqual(resumeHintFromArgs(`claude --resume ${u1}`), { intent: true, ids: [u1], known: true })
  assert.deepEqual(resumeHintFromArgs(`"C:\\Program Files\\claude.exe" -r "${u1}" ${u2}`), { intent: true, ids: [u1, u2], known: true })
  assert.deepEqual(resumeHintFromArgs('claude --resume=named-session'), { intent: true, ids: ['named-session'], known: true })
})

test('b) readClaudeArgs: platform commands, options, error handling, invalid pid', () => {
  const calls = []
  const winOut = readClaudeArgs(4242, {
    platform: 'win32',
    run: (cmd, args, opts) => {
      calls.push({ cmd, args, opts })
      return '  claude.exe --continue  \r\n'
    },
  })
  assert.equal(winOut, 'claude.exe --continue')
  assert.equal(calls[0].cmd, 'powershell.exe')
  assert.deepEqual(calls[0].args, ['-NoProfile', '-NonInteractive', '-Command', "(Get-CimInstance Win32_Process -Filter 'ProcessId=4242').CommandLine"])
  assert.equal(calls[0].opts.timeout, 10_000)
  assert.equal(calls[0].opts.windowsHide, true)

  const posixOut = readClaudeArgs(777, {
    platform: 'linux',
    run: (cmd, args, opts) => {
      calls.push({ cmd, args, opts })
      return 'claude -r 11111111-1111-4111-8111-111111111111\n'
    },
  })
  assert.equal(posixOut, 'claude -r 11111111-1111-4111-8111-111111111111')
  assert.equal(calls[1].cmd, 'ps')
  assert.deepEqual(calls[1].args, ['-o', 'args=', '-p', '777'])
  assert.equal(calls[1].opts.timeout, 10_000)

  assert.equal(readClaudeArgs(4242, { platform: 'win32', run: () => '   \n' }), null)
  assert.equal(readClaudeArgs(4242, { platform: 'win32', run: () => { throw new Error('boom') } }), null)
  assert.equal(readClaudeArgs(0, { run: () => { throw new Error('should not run') } }), null)
  assert.equal(readClaudeArgs(null, { run: () => { throw new Error('should not run') } }), null)
})

// ---- (h unit) primaryRetryMs ---------------------------------------------------------------------

test('h unit) primaryRetryMs: stays 3 s past slow threshold while holderDead is true; slows to 30 s otherwise', () => {
  assert.equal(primaryRetryMs({ predecessor: 'old', sibling: false, holderDead: true }, PRIMARY_RETRY_SLOW_AFTER_MS + 60_000), PRIMARY_RETRY_MS)
  assert.equal(primaryRetryMs({ predecessor: 'old', sibling: false, holderDead: false }, PRIMARY_RETRY_SLOW_AFTER_MS + 60_000), PRIMARY_RETRY_SLOW_MS)
  assert.equal(primaryRetryMs({ predecessor: 'old', sibling: false, holderDead: false }, PRIMARY_RETRY_SLOW_AFTER_MS - 1), PRIMARY_RETRY_MS)
})

// ---- (f) hub: new_conversation + derived predecessor guard --------------------------------------

test('f) hub: new_conversation validation, offline derived takeover fresh conv, missing predecessor stays 409 name_held', async () => {
  const { startHub } = await import('./helpers.js')
  const h = await startHub()
  try {
    const a = (await h.call('pc', 'POST', '/v1/register', { session: 'proj', session_id: 'sid-A', derived: true, conversation_id: null })).body
    assert.match(String(a.conversation_id), UUID7)
    const addA = await h.call('pc', 'POST', '/v1/tasks/add', { session: 'proj', title: 'Old task' }, { 'x-mesh-token': a.token, 'x-mesh-session-id': 'sid-A' })
    assert.equal(addA.status, 200)

    const bad = await h.call('pc', 'POST', '/v1/register', { session: 'proj', session_id: 'sid-B', derived: true, conversation_id: null, new_conversation: 'yes' })
    assert.equal(bad.status, 400)
    assert.equal(bad.body.error, 'bad_request')

    assert.equal((await h.call('pc', 'POST', '/v1/unregister', { session: 'proj' }, { 'x-mesh-token': a.token, 'x-mesh-session-id': 'sid-A' })).status, 200)

    const noPred = await h.call('pc', 'POST', '/v1/register', { session: 'proj', session_id: 'sid-B', derived: true, conversation_id: null, new_conversation: true })
    assert.equal(noPred.status, 409)
    assert.equal(noPred.body.error, 'name_held')

    const b = await h.call('pc', 'POST', '/v1/register', { session: 'proj', session_id: 'sid-B', derived: true, conversation_id: null, new_conversation: true, previous_session_id: 'sid-A' })
    assert.equal(b.status, 200, JSON.stringify(b.body))
    assert.match(String(b.body.conversation_id), UUID7)
    assert.notEqual(b.body.conversation_id, a.conversation_id)
    assert.ok(b.body.resume_token && b.body.resume_token !== a.resume_token)

    const bList = await h.call('pc', 'GET', '/v1/tasks?session=proj', undefined, { 'x-mesh-token': b.body.token, 'x-mesh-session-id': 'sid-B' })
    assert.equal(bList.status, 200)
    assert.ok(bList.body.own === null || bList.body.own.items.length === 0)

    const convs = readJsonFile(path.join(h.dataDir, 'conversations.json'))
    assert.ok(convs?.conversations?.[a.conversation_id], 'A conversation stays dormant on the hub')
    assert.notEqual(convs.conversations[a.conversation_id].lease_ended_at, null)
    const tasks = readJsonFile(path.join(h.dataDir, 'tasks.json'))
    assert.equal(tasks?.lists?.[a.conversation_id]?.items?.[0]?.title, 'Old task')
  } finally {
    await h.stop()
  }
})

// ---- (g) hub: dead-pid supersede within online window -------------------------------------------

test('g) hub: holder in online window: supersede+previous_session_id succeeds immediately (new_conversation & own-conv rename); without supersede -> 409 name_taken', async () => {
  const { startHub } = await import('./helpers.js')

  // new_conversation path while holder A is still within its online window
  const h1 = await startHub()
  try {
    const a = (await h1.call('pc', 'POST', '/v1/register', { session: 'proj', session_id: 'sid-A', derived: true, conversation_id: null, poll_wait_s: 25 })).body
    const blocked = await h1.call('pc', 'POST', '/v1/register', { session: 'proj', session_id: 'sid-B', derived: true, conversation_id: null, new_conversation: true, previous_session_id: 'sid-A' })
    assert.equal(blocked.status, 409)
    assert.equal(blocked.body.error, 'name_taken')

    const mac = await h1.call('mac', 'POST', '/v1/register', { session: 'proj', session_id: 'sid-M', derived: true, conversation_id: null, new_conversation: true, previous_session_id: 'sid-A', supersede: true })
    assert.equal(mac.status, 200, 'different node holds its own namespace pc/proj vs mac/proj')

    const ok = await h1.call('pc', 'POST', '/v1/register', { session: 'proj', session_id: 'sid-B', derived: true, conversation_id: null, new_conversation: true, previous_session_id: 'sid-A', supersede: true })
    assert.equal(ok.status, 200, JSON.stringify(ok.body))
    assert.notEqual(ok.body.conversation_id, a.conversation_id)
  } finally {
    await h1.stop()
  }

  // own-conversation rename claim path (accepted.sameLease) while holder A is still within its online window
  const h2 = await startHub()
  try {
    const a = (await h2.call('pc', 'POST', '/v1/register', { session: 'proj', session_id: 'sid-A', derived: true, conversation_id: null, poll_wait_s: 25 })).body
    assert.equal((await h2.call('pc', 'POST', '/v1/tasks/add', { session: 'proj', title: 'A item' }, { 'x-mesh-token': a.token, 'x-mesh-session-id': 'sid-A' })).status, 200)

    const bSub = (await h2.call('pc', 'POST', '/v1/register', { session: 'proj-sidb0001', session_id: 'sid-B', derived: true, conversation_id: null })).body
    assert.equal((await h2.call('pc', 'POST', '/v1/tasks/add', { session: 'proj-sidb0001', title: 'B item' }, { 'x-mesh-token': bSub.token, 'x-mesh-session-id': 'sid-B' })).status, 200)

    const withoutSupersede = await h2.call('pc', 'POST', '/v1/register', {
      session: 'proj', session_id: 'sid-B', derived: true,
      conversation_id: bSub.conversation_id, resume_token: bSub.resume_token, previous_session_id: 'sid-A',
    })
    assert.equal(withoutSupersede.status, 409)
    assert.equal(withoutSupersede.body.error, 'name_taken')

    const wrongPred = await h2.call('pc', 'POST', '/v1/register', {
      session: 'proj', session_id: 'sid-B', derived: true,
      conversation_id: bSub.conversation_id, resume_token: bSub.resume_token, previous_session_id: 'sid-wrong', supersede: true,
    })
    assert.equal(wrongPred.status, 409)
    assert.equal(wrongPred.body.error, 'name_taken')

    const renamed = await h2.call('pc', 'POST', '/v1/register', {
      session: 'proj', session_id: 'sid-B', derived: true,
      conversation_id: bSub.conversation_id, resume_token: bSub.resume_token, previous_session_id: 'sid-A', supersede: true,
    })
    assert.equal(renamed.status, 200, JSON.stringify(renamed.body))
    assert.equal(renamed.body.conversation_id, bSub.conversation_id)

    const bList = await h2.call('pc', 'GET', '/v1/tasks?session=proj', undefined, { 'x-mesh-token': renamed.body.token, 'x-mesh-session-id': 'sid-B' })
    assert.deepEqual(bList.body.own.items.map(i => i.title), ['B item'])
    const tasks = readJsonFile(path.join(h2.dataDir, 'tasks.json'))
    assert.deepEqual(tasks?.lists?.[a.conversation_id]?.items?.map(i => i.title), ['A item'])
  } finally {
    await h2.stop()
  }
})

// ---- (c) (d) (e) (h) hub + real MCP flows --------------------------------------------------------

async function setupFlow(tag) {
  const { startMesh, startSession } = await import('./acceptance/helpers.js')
  const m = await startMesh({ pages: false })
  const home = makeTmp(`${tag}-home-`)
  const cfg = makeTmp(`${tag}-cfg-`)
  fs.mkdirSync(path.join(home, 'sessions'), { recursive: true })
  fs.mkdirSync(path.join(cfg, 'sessions'), { recursive: true })
  const watcher = await startSession({ hubUrls: m.nodeUrl('mac'), session: `watch-${tag}` })
  const procs = [watcher]
  return {
    m, home, cfg, watcher,
    peers: async () => (await m.call('mac', 'GET', '/v1/peers')).body.peers,
    start: async ({ sessionId, pollWaitS = 2, env = {} }) => {
      const s = await startSession({ hubUrls: m.nodeUrl('pc'), home, sessionId, pollWaitS, env: { CLAUDE_CONFIG_DIR: cfg, ...env } })
      procs.push(s)
      return s
    },
    cleanup: async () => {
      for (const p of procs) await p.close().catch(() => {})
      await m.stop().catch(() => {})
    },
  }
}

const waitPidDead = async (pid, until) => until(() => !pidAlive(pid), `pid ${pid} dead`, 10_000, 100)

test('c) MCP flow: dead holder, no transcript -> fresh conversation, empty task list, old conv and tasks untouched', { timeout: 120000 }, async () => {
  const { until } = await import('./acceptance/helpers.js')
  const x = await setupFlow('fresh-c')
  try {
    const sidA = randomUUID(), sidB = randomUUID()
    tab(x.cfg, 'tabA', sidA, T0)
    const a = await x.start({ sessionId: sidA })
    const rowA = await until(async () => (await x.peers()).find(p => p.session_id === sidA && p.online), 'A registered', 30000)
    const name = rowA.address.slice('pc/'.length)
    await a.ok('task_add', { title: 'A secret task' })
    const recA = await until(() => lineageOf(x.home, name)?.session_id === sidA && lineageOf(x.home, name), 'A lineage', 20000)

    await a.kill()
    await waitPidDead(recA.pid, until)

    tab(x.cfg, 'tabB', sidB, T0 + 10_000)
    const b = await x.start({ sessionId: sidB })
    const rowB = await until(async () => (await x.peers()).find(p => p.address === `pc/${name}` && p.session_id === sidB && p.online), 'B took plain name', 20000, 200)
    assert.notEqual(rowB.conversation_id, recA.conversation_id)
    const recB = await until(() => lineageOf(x.home, name)?.session_id === sidB && lineageOf(x.home, name), 'B lineage', 20000)
    assert.equal(recB.conversation_id, rowB.conversation_id)
    assert.notEqual(recB.resume_token, recA.resume_token)

    const bTasks = await b.ok('task_list', {})
    assert.ok(bTasks.own === null || bTasks.own.items.length === 0)

    const convs = readJsonFile(path.join(x.m.dataDir, 'conversations.json'))
    assert.ok(convs?.conversations?.[recA.conversation_id], 'A conversation kept on hub')
    const tasks = readJsonFile(path.join(x.m.dataDir, 'tasks.json'))
    assert.deepEqual(tasks?.lists?.[recA.conversation_id]?.items?.map(i => i.title), ['A secret task'])
  } finally {
    await x.cleanup()
  }
})

test('d) MCP flow: dead holder + shared-uuid transcript -> continues A conversation and task list', { timeout: 120000 }, async () => {
  const { until } = await import('./acceptance/helpers.js')
  const x = await setupFlow('fresh-d')
  try {
    const sidA = randomUUID(), sidB = randomUUID()
    const history = [randomUUID(), randomUUID()]
    tab(x.cfg, 'tabA', sidA, T0)
    transcript(x.cfg, sidA, history)
    const a = await x.start({ sessionId: sidA })
    const rowA = await until(async () => (await x.peers()).find(p => p.session_id === sidA && p.online), 'A registered', 30000)
    const name = rowA.address.slice('pc/'.length)
    await a.ok('task_add', { title: 'Continue this task' })
    const recA = await until(() => lineageOf(x.home, name)?.session_id === sidA && lineageOf(x.home, name), 'A lineage', 20000)

    await a.kill()
    await waitPidDead(recA.pid, until)

    tab(x.cfg, 'tabB', sidB, T0 + 10_000)
    transcript(x.cfg, sidB, [...history, randomUUID()])
    const b = await x.start({ sessionId: sidB })
    const rowB = await until(async () => (await x.peers()).find(p => p.address === `pc/${name}` && p.session_id === sidB && p.online), 'B took plain name', 20000, 200)
    assert.equal(rowB.conversation_id, recA.conversation_id)
    const recB = await until(() => lineageOf(x.home, name)?.session_id === sidB && lineageOf(x.home, name), 'B lineage', 20000)
    assert.equal(recB.conversation_id, recA.conversation_id)
    assert.notEqual(recB.resume_token, recA.resume_token)

    const bTasks = await b.ok('task_list', {})
    assert.deepEqual(bTasks.own.items.map(i => i.title), ['Continue this task'])
  } finally {
    await x.cleanup()
  }
})

test('e) MCP flow: restart in the same session id (new pid, no transcript) keeps conversation and task list', { timeout: 120000 }, async () => {
  const { until } = await import('./acceptance/helpers.js')
  const x = await setupFlow('fresh-e')
  try {
    const sidA = randomUUID()
    tab(x.cfg, 'tabA', sidA, T0)
    const a1 = await x.start({ sessionId: sidA })
    const row1 = await until(async () => (await x.peers()).find(p => p.session_id === sidA && p.online), 'A1 registered', 30000)
    const name = row1.address.slice('pc/'.length)
    await a1.ok('task_add', { title: 'Survive MCP restart' })
    const rec1 = await until(() => lineageOf(x.home, name)?.session_id === sidA && lineageOf(x.home, name), 'A1 lineage', 20000)

    await a1.kill()
    await waitPidDead(rec1.pid, until)

    const a2 = await x.start({ sessionId: sidA })
    const row2 = await until(async () => (await x.peers()).find(p => p.address === `pc/${name}` && p.session_id === sidA && p.online), 'A2 registered', 20000, 200)
    assert.equal(row2.conversation_id, rec1.conversation_id)
    const a2Tasks = await a2.ok('task_list', {})
    assert.deepEqual(a2Tasks.own.items.map(i => i.title), ['Survive MCP restart'])
  } finally {
    await x.cleanup()
  }
})

test('h) MCP flow: sibling on suffix whose holder pid dies reclaims plain name quickly and keeps its own task list', { timeout: 120000 }, async () => {
  const { until } = await import('./acceptance/helpers.js')
  const x = await setupFlow('fresh-h')
  try {
    const sidA = randomUUID(), sidB = randomUUID()
    tab(x.cfg, 'tabA', sidA, T0)
    const a = await x.start({ sessionId: sidA })
    const rowA = await until(async () => (await x.peers()).find(p => p.session_id === sidA && p.online), 'A registered', 30000)
    const name = rowA.address.slice('pc/'.length)
    await a.ok('task_add', { title: 'A list item' })
    const recA = await until(() => lineageOf(x.home, name)?.session_id === sidA && lineageOf(x.home, name), 'A lineage', 20000)

    tab(x.cfg, 'tabB', sidB, T0 + 10_000)
    const b = await x.start({ sessionId: sidB, pollWaitS: 20 })
    const subB = await until(async () => (await x.peers()).find(p => p.session_id === sidB && p.online), 'B on suffix', 30000)
    assert.notEqual(subB.address, `pc/${name}`)
    await b.ok('task_add', { title: 'B own task' })

    const killedAt = Date.now()
    await a.kill()
    await waitPidDead(recA.pid, until)

    const took = await until(async () => (await x.peers()).find(p => p.address === `pc/${name}` && p.session_id === sidB && p.online), 'B takes plain name after holder death', 20_000, 250)
    const elapsedMs = Date.now() - killedAt
    assert.ok(elapsedMs < 20_000, `expected handoff under 20s, took ${elapsedMs}ms`)
    assert.equal(took.conversation_id, subB.conversation_id)
    assert.notEqual(took.conversation_id, recA.conversation_id)
    const bTasks = await b.ok('task_list', {})
    assert.deepEqual(bTasks.own.items.map(i => i.title), ['B own task'])
    const tasks = readJsonFile(path.join(x.m.dataDir, 'tasks.json'))
    assert.deepEqual(tasks?.lists?.[recA.conversation_id]?.items?.map(i => i.title), ['A list item'])
  } finally {
    await x.cleanup()
  }
})
