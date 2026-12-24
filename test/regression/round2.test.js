// Regression tests for critic round 2 / builder round 3 (items R5.1 .. R5.5). The critic's
// the captured claude output used here is in
// test/regression/fixtures/ (claude 2.1.307, stream-json, trimmed to the SendMessage lines).
//
//   R5.1  a live session never loses its name to another session (network blip)
//   R5.2  messages addressed to a fallback name are not stranded when the primary name is taken back
//   R5.3  postman success = SendMessage tool_result JSON `success === true`, never the exit code
//   R5.4  a failing postman is retried 3 times with backoff, then the message is undelivered
//   R5.5  Windows named pipes: addressed as uds:// + forward slashes (never a backslash form), then the name
import { test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { startMesh, startSession, peerList, makeFakeClaude, until, sleep, tmpDir } from '../acceptance/helpers.js'
import { parsePostmanOutput, createPostman, addressPlan, udsAddress } from '../../lib/postman.js'
import { classify, FRESH_MS } from '../../lib/lineage.js'
import * as D from '../../hub/delivery.js'

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures')
const fixture = name => fs.readFileSync(path.join(FIX, `${name}.jsonl`), 'utf8')

// A TCP forwarder in front of the hub that can be blacked out (the "holder's network blip").
function forwarder(target) {
  const t = new URL(target)
  let black = false
  const socks = new Set()
  const srv = net.createServer(c => {
    if (black) return c.destroy()
    const u = net.connect(+t.port, t.hostname)
    socks.add(c); socks.add(u)
    c.pipe(u); u.pipe(c)
    const k = () => { c.destroy(); u.destroy(); socks.delete(c); socks.delete(u) }
    c.on('error', k); u.on('error', k); c.on('close', k); u.on('close', k)
  })
  return {
    listen: () => new Promise(r => srv.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${srv.address().port}`))),
    blackout(on) { black = on; if (on) for (const s of socks) s.destroy() },
    close() { srv.close(); for (const s of socks) s.destroy() },
  }
}

const you = async s => (await s.ok('mesh_peers', {})).you.session
const haikuRuns = claude => claude.calls().filter(c => c.argv.includes('haiku'))

// ---------------------------------------------------------------------------------------------
// R5.1 name stealing
// ---------------------------------------------------------------------------------------------
test('R5.1a pure: a live holder (pid alive, record fresh) makes a newcomer a sibling, a dead or stale one a predecessor', () => {
  const rec = { session_id: 'old', pid: 4242, cwd: '/p', updated_at: 1_000_000 }
  const base = { sessionId: 'new', pid: 1, cwd: '/p', sameProjectRequired: true }
  assert.deepEqual(classify(rec, { ...base, alive: () => true, now: 1_000_000 + 1000 }), { predecessor: null, sibling: true })
  assert.deepEqual(classify(rec, { ...base, alive: () => false, now: 1_000_000 + 1000 }), { predecessor: 'old', sibling: false })
  assert.deepEqual(classify(rec, { ...base, alive: () => true, now: 1_000_000 + FRESH_MS + 1 }), { predecessor: 'old', sibling: false }, 'recycled pid of a long-dead holder')
  assert.deepEqual(classify(rec, { ...base, cwd: '/other', alive: () => false, now: 1_000_000 }), { predecessor: null, sibling: false }, 'derived name from another project')
  assert.deepEqual(classify(rec, { ...base, sameProjectRequired: false, cwd: '/other', alive: () => false, now: 1_000_000 }), { predecessor: 'old', sibling: false }, 'explicit name: any directory')
  assert.deepEqual(classify({ ...rec, session_id: 'new' }, { ...base, alive: () => true, now: 1_000_000 }), { predecessor: null, sibling: false }, 'same session id: our own record')
  assert.deepEqual(classify(null, base), { predecessor: null, sibling: false })
})

test('R5.1b hub: only the same logical session (its session id as previous_session_id) takes a derived name from an offline holder; nobody takes it from a live one', async () => {
  const m = await startMesh({ pages: false })
  try {
    const A = 'aaaaaaaa-0000-4000-8000-000000000001', B = 'bbbbbbbb-0000-4000-8000-000000000002'
    const reg = (session, sid, extra = {}) => m.call('pc', 'POST', '/v1/register', { session, session_id: sid, derived: true, ...extra })
    const hdr = (sid, token) => ({ 'x-mesh-token': token, 'x-mesh-session-id': sid })

    // derived name, holder live
    const a = await reg('proj', A)
    assert.equal(a.status, 200)
    assert.equal((await reg('proj', B)).status, 409)
    const live = await reg('proj', B, { previous_session_id: A })
    assert.equal(live.status, 409, 'a claim of lineage does not beat a live holder')
    assert.equal(live.body.error, 'name_taken')

    // holder closes (offline): still not for whoever registers next
    assert.equal((await m.call('pc', 'POST', '/v1/unregister', { session: 'proj' }, hdr(A, a.body.token))).status, 200)
    const next = await reg('proj', B)
    assert.equal(next.status, 409)
    assert.equal(next.body.error, 'name_held')
    assert.equal((await reg('proj', B, { derived: false })).status, 409, 'the newcomer cannot dodge the rule by claiming an explicit name')
    assert.equal((await reg('proj', B, { previous_session_id: 'cccccccc-0000-4000-8000-000000000003' })).status, 409, 'wrong predecessor')
    const ok = await reg('proj', B, { previous_session_id: A })
    assert.equal(ok.status, 200, JSON.stringify(ok.body))

    // explicit name (MESH_SESSION): a cleanly closed holder frees it for the next session (S1.10) ...
    const e = await reg('expl', A, { derived: false })
    await m.call('pc', 'POST', '/v1/unregister', { session: 'expl' }, hdr(A, e.body.token))
    assert.equal((await reg('expl', B, { derived: false })).status, 200)
    // ... but a holder that only vanished keeps it for a while (no unregister: network blip)
    const v = await reg('vanish', A, { derived: false })
    assert.equal(v.status, 200)
    const steal = await reg('vanish', B, { derived: false })
    assert.equal(steal.status, 409, 'a name whose holder was last seen a moment ago is not up for grabs')
  } finally { await m.stop() }
})

test('R5.1c a live session keeps its project name through a network blip; the second session stays on its fallback name', { timeout: 120000 }, async () => {
  const m = await startMesh({ pages: false })
  const fw = forwarder(m.nodeUrl('pc'))
  const url = await fw.listen()
  const s1 = await startSession({ hubUrls: url })
  await sleep(2500)
  const s2 = await startSession({ hubUrls: m.nodeUrl('pc') })
  const alice = await startSession({ hubUrls: m.nodeUrl('mac'), session: 'alice' })
  try {
    const n1 = await you(s1), n2 = await you(s2)
    assert.notEqual(n1, n2)
    assert.equal(n2.startsWith(n1), true, `${n2} is the fallback of ${n1}`)
    fw.blackout(true); await sleep(8000); fw.blackout(false)
    await until(async () => (await s1.call('mesh_peers', {})).isError === false, 's1 reachable again', 60000, 500)
    await sleep(5000)
    assert.equal(await you(s1), n1)
    assert.equal(await you(s2), n2, 's2 must not have taken the name of a live session')
    await until(async () => (await peerList(alice)).find(p => p.address === `pc/${n1}` && p.online && p.session_id === s1.sessionId), 's1 online under its name', 30000)
    const { msg_id } = await alice.ok('mesh_send', { to: `pc/${n1}`, text: 'meant for s1' })
    await until(() => s1.claude.callsFor(msg_id).length, 'postman at s1', 30000)
    assert.equal(s2.claude.callsFor(msg_id).length, 0)
    assert.equal((await s1.ok('mesh_read', { msg_id })).text, 'meant for s1')
  } finally { fw.close(); await alice.close(); await s1.close(); await s2.close(); await m.stop() }
})

test('R5.1d same for an explicit MESH_SESSION name', { timeout: 120000 }, async () => {
  const m = await startMesh({ pages: false })
  const fw = forwarder(m.nodeUrl('pc'))
  const url = await fw.listen()
  const s1 = await startSession({ hubUrls: url, session: 'dup' })
  await sleep(2500)
  const s2 = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'dup' })
  const alice = await startSession({ hubUrls: m.nodeUrl('mac'), session: 'alice' })
  try {
    assert.equal(await you(s1), 'dup')
    const n2 = await you(s2)
    assert.notEqual(n2, 'dup')
    fw.blackout(true); await sleep(8000); fw.blackout(false)
    await until(async () => (await s1.call('mesh_peers', {})).isError === false, 's1 reachable again', 60000, 500)
    await sleep(5000)
    assert.equal(await you(s1), 'dup')
    assert.equal(await you(s2), n2)
    const { msg_id } = await alice.ok('mesh_send', { to: 'pc/dup', text: 'meant for dup' })
    await until(() => s1.claude.callsFor(msg_id).length, 'postman at s1', 30000)
    assert.equal(s2.claude.callsFor(msg_id).length, 0)
  } finally { fw.close(); await alice.close(); await s1.close(); await s2.close(); await m.stop() }
})

// ---------------------------------------------------------------------------------------------
// R5.2 messages on a fallback name
// ---------------------------------------------------------------------------------------------
test('R5.2a successor on a fallback name: a message sent to the fallback AND one sent to the project name both reach it once it holds the project name', { timeout: 120000 }, async () => {
  const m = await startMesh({ pages: false })
  const s1 = await startSession({ hubUrls: m.nodeUrl('pc') })
  const alice = await startSession({ hubUrls: m.nodeUrl('mac'), session: 'alice' })
  let s2
  try {
    await sleep(2500)
    const primary = await you(s1)
    s1.kill()
    s2 = await startSession({ hubUrls: m.nodeUrl('pc'), home: s1.home })
    await sleep(1000)
    const fallback = await you(s2)
    assert.notEqual(fallback, primary, 'the dead holder still looks live for a few seconds: s2 starts on its fallback name')
    const toFallback = await alice.ok('mesh_send', { to: `pc/${fallback}`, text: 'for-the-fallback-name' })
    const toPrimary = await alice.ok('mesh_send', { to: `pc/${primary}`, text: 'for-the-project-name' })
    await until(async () => (await you(s2)) === primary, 's2 holds the project name', 60000, 500)
    for (const id of [toFallback.msg_id, toPrimary.msg_id]) {
      await until(() => s2.claude.callsFor(id).length, `postman for ${id}`, 30000)
    }
    assert.equal((await s2.ok('mesh_read', { msg_id: toFallback.msg_id })).text, 'for-the-fallback-name')
    assert.equal((await s2.ok('mesh_read', { msg_id: toPrimary.msg_id })).text, 'for-the-project-name')
    const st = await alice.ok('mesh_status', { msg_id: toFallback.msg_id })
    assert.equal(st.state, 'read')
    assert.equal(st.read_by_session_id, s2.sessionId)
    // a reply to a message that was merged still finds its way back
    const rep = await s2.ok('mesh_reply', { msg_id: toFallback.msg_id, text: 'got it' })
    assert.ok(rep.msg_id)
  } finally { await alice.close(); await s2?.close(); await m.stop() }
})

test('R5.2b hub: a takeover with previous_session_id carries the predecessor\'s other names along; /v1/merge works in both directions and needs both tokens', async () => {
  const m = await startMesh({ pages: false })
  try {
    const A = 'aaaaaaaa-0000-4000-8000-000000000001', B = 'bbbbbbbb-0000-4000-8000-000000000002'
    const hdr = (sid, token) => ({ 'x-mesh-token': token, 'x-mesh-session-id': sid })
    const reg = (session, sid, extra = {}) => m.call('pc', 'POST', '/v1/register', { session, session_id: sid, derived: true, ...extra })
    const send = async (to, text) => (await m.call('mac', 'POST', '/v1/send', { to, text })).body.msg_id

    const prim = await reg('proj', A)
    const fall = await reg('proj-aaaaaaaa', A)
    const id1 = await send('pc/proj-aaaaaaaa', 'on the fallback')
    const id2 = await send('pc/proj', 'on the primary')
    assert.ok(id1 && id2)

    // merge needs the tokens of both names, and the same session id behind both
    const other = await reg('other', B, { derived: false })
    const bad = await m.call('pc', 'POST', '/v1/merge', { session: 'proj', from: 'proj-aaaaaaaa', from_token: 'wrong' }, hdr(A, prim.body.token))
    assert.equal(bad.status, 403)
    const foreign = await m.call('pc', 'POST', '/v1/merge', { session: 'other', from: 'proj-aaaaaaaa', from_token: fall.body.token }, hdr(B, other.body.token))
    assert.equal(foreign.status, 403, 'another session id cannot pull in a name it does not hold')

    // either direction: primary -> fallback here
    const back = await m.call('pc', 'POST', '/v1/merge', { session: 'proj-aaaaaaaa', from: 'proj', from_token: prim.body.token }, hdr(A, fall.body.token))
    assert.equal(back.status, 200, JSON.stringify(back.body))
    assert.equal(back.body.moved, 1)
    const r2 = await m.call('pc', 'POST', '/v1/read', { session: 'proj-aaaaaaaa', msg_id: id2 }, hdr(A, fall.body.token))
    assert.equal(r2.body.message.text, 'on the primary')

    // crash between takeover and merge: A's names are left behind, B takes over with previous_session_id
    const prim2 = await reg('proj', A)
    const id3 = await send('pc/proj', 'third')
    await m.call('pc', 'POST', '/v1/unregister', { session: 'proj' }, hdr(A, prim2.body.token))
    await m.call('pc', 'POST', '/v1/unregister', { session: 'proj-aaaaaaaa' }, hdr(A, fall.body.token))
    const b = await reg('proj', B, { previous_session_id: A })
    assert.equal(b.status, 200)
    const peers = (await m.call('mac', 'GET', '/v1/peers')).body.peers.map(p => p.address)
    assert.ok(!peers.includes('pc/proj-aaaaaaaa'), `fallback name is gone: ${peers}`)
    for (const [id, text] of [[id1, 'on the fallback'], [id3, 'third']]) {
      const r = await m.call('pc', 'POST', '/v1/read', { session: 'proj', msg_id: id }, hdr(B, b.body.token))
      assert.equal(r.status, 200, `${id}: ${JSON.stringify(r.body)}`)
      assert.equal(r.body.message.text, text)
    }
  } finally { await m.stop() }
})

test('R5.2c explicit name: a successor that starts while the dead holder still looks live gets the name and the queued message (same home and different home)', { timeout: 120000 }, async () => {
  for (const sameHome of [true, false]) {
    const m = await startMesh({ pages: false })
    const alice = await startSession({ hubUrls: m.nodeUrl('mac'), session: 'alice' })
    const c1 = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'crit' })
    let c2
    try {
      await until(async () => (await peerList(alice)).find(p => p.address === 'pc/crit' && p.online), 'crit online', 20000)
      c1.kill()
      c2 = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'crit', ...(sameHome ? { home: c1.home } : {}) })
      const { msg_id } = await alice.ok('mesh_send', { to: 'pc/crit', text: 'for crit' })
      await until(() => c2.claude.callsFor(msg_id).length, `postman at the restarted crit (sameHome=${sameHome})`, 75000, 250)
      assert.equal((await c2.ok('mesh_read', { msg_id })).text, 'for crit')
      assert.equal(await you(c2), 'crit')
    } finally { await alice.close(); await c2?.close(); await m.stop() }
  }
})

// ---------------------------------------------------------------------------------------------
// R5.3 postman success detection
// ---------------------------------------------------------------------------------------------
test('R5.3a pure: captured claude 2.1.307 output - only JSON success:true is a delivery', () => {
  const ok = parsePostmanOutput(fixture('postman-ok'), { expectTo: 'AgentMeshMain' })
  assert.deepEqual(ok, { parsed: true, sent: true, failure: '' })
  assert.equal(parsePostmanOutput(fixture('postman-ok'), { expectTo: 'SomeoneElse' }).sent, false, 'success for another recipient is no delivery')

  const unknown = parsePostmanOutput(fixture('postman-fail-unknown-name'))
  assert.equal(unknown.sent, false)
  assert.match(unknown.failure, /No agent named/)

  const mangled = parsePostmanOutput(fixture('postman-fail-mangled-uds'))
  assert.equal(mangled.sent, false)
  assert.match(mangled.failure, /not a local socket address/)

  for (const text of ['', 'sent', 'all good\n', '{"type":"result","result":"sent"}']) {
    assert.equal(parsePostmanOutput(text).sent, false, `no SendMessage verdict in ${JSON.stringify(text)}`)
  }
  // is_error beats a success-looking payload; text beats nothing
  const line = (content, isError, tur) => [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name: 'SendMessage', input: { to: 'x' } }] } }),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't', content, is_error: isError }] }, tool_use_result: tur }),
  ].join('\n')
  assert.equal(parsePostmanOutput(line([{ type: 'text', text: '{"success":true}' }], true)).sent, false)
  assert.equal(parsePostmanOutput(line('Message sent', false, { sent: true })).sent, false)
  assert.equal(parsePostmanOutput(line([{ type: 'text', text: '{"success":true,"message":"ok"}' }], false)).sent, true)
  assert.equal(parsePostmanOutput(line([{ type: 'text', text: '{"success":"yes"}' }], false)).sent, false, 'only boolean true')
})

// A stand-in for child_process.spawn: `script(args, input)` -> { code, stdout }.
function fakeSpawn(script) {
  const calls = []
  const impl = (cmd, args) => {
    const child = new EventEmitter()
    child.stdout = new PassThrough(); child.stdin = new PassThrough(); child.kill = () => {}
    let input = ''
    child.stdin.on('data', d => { input += d })
    child.stdin.on('finish', () => setImmediate(() => {
      const r = script(args, input)
      calls.push({ args, input, ...r })
      child.stdout.end(r.stdout ?? '')
      setImmediate(() => child.emit('close', r.code ?? 0))
    }))
    return child
  }
  return { impl, calls }
}

test('R5.3b createPostman: exit 0 is not success - no stream-json, a failed SendMessage or a wrong recipient all report failure', async () => {
  const bin = path.join(os.tmpdir(), 'no-such-claude-bin')    // not a script: the real-CLI rules apply
  const sid = randomUUID()
  const socket = '/tmp/claude-1000/cc-msg-test.sock'
  const agents = JSON.stringify([{ sessionId: sid, name: 'AgentMeshMain' }])
  const pointer = { kind: 'message', msg_id: 'mvr3b0001', from: 'mac/critic', trust: 'auto' }
  const run = async (postmanStdout, code = 0, logs = []) => {
    const sp = fakeSpawn(args => (args[0] === 'agents' ? { code: 0, stdout: agents } : { code, stdout: postmanStdout }))
    const pm = createPostman({ direct: false, haikuFallback: true, bin, socket, sessionId: sid, dir: tmpDir('mesh-r2-pm-'), logger: l => logs.push(l), spawnImpl: sp.impl })
    return { result: await pm.notify(pointer), calls: sp.calls, logs }
  }

  // exit 0 and nothing parseable: the old "delivered via uds (exit 0 (no stream-json))"
  let r = await run('')
  assert.equal(r.result, false)
  assert.ok(!r.logs.some(l => /^postman: \S+ \S+ delivered via/.test(l)), r.logs.join('\n'))
  assert.ok(r.logs.some(l => /no stream-json/.test(l)), r.logs.join('\n'))
  r = await run('FAKE OUTPUT, exit 0')
  assert.equal(r.result, false)

  // the captured failures (exit code 0 in the real runs): unknown name, mangled uds address
  r = await run(fixture('postman-fail-unknown-name'))
  assert.equal(r.result, false)
  r = await run(fixture('postman-fail-mangled-uds'))
  assert.equal(r.result, false)
  assert.equal(r.calls.filter(c => c.args.includes('haiku')).length, 2, 'uds first, then the name - both failed')

  // success only when the verdict says so, and for the address that was asked for
  // (the fixture's SendMessage went to AgentMeshMain: for the socket address that is the wrong
  // recipient, for the name it is the right one)
  r = await run(fixture('postman-ok'), 0)
  assert.equal(r.result, true)
  assert.equal(r.calls.filter(c => c.args.includes('haiku')).length, 2, 'uds: wrong recipient -> not delivered, then the name -> delivered')
  assert.ok(r.logs.some(l => /not delivered via uds/.test(l)) && r.logs.some(l => /delivered via name/.test(l)), r.logs.join('\n'))
})

test('R5.3c createPostman: a verdict of success:true for the asked address is delivered (pipe: uds fails on the wrong recipient, then the name form), whatever the exit code', async () => {
  const bin = path.join(os.tmpdir(), 'no-such-claude-bin')
  const sid = randomUUID()
  const pipe = '\\\\.\\pipe\\LOCAL\\cc-msg-r3c'
  const agents = JSON.stringify([{ sessionId: sid, name: 'AgentMeshMain' }])
  const pointer = { kind: 'message', msg_id: 'mvr3c0001', from: 'mac/critic', trust: 'auto' }
  for (const code of [0, 1]) {
    const sp = fakeSpawn(args => (args[0] === 'agents' ? { code: 0, stdout: agents } : { code, stdout: fixture('postman-ok') }))
    const logs = []
    const pm = createPostman({ direct: false, haikuFallback: true, bin, socket: pipe, sessionId: sid, dir: tmpDir('mesh-r2-pm-'), logger: l => logs.push(l), spawnImpl: sp.impl })
    assert.equal(await pm.notify(pointer), true, `exit ${code}: ${logs.join('\n')}`)
    assert.ok(logs.some(l => /not delivered via uds/.test(l)), 'the pipe address went first (the fixture answered another recipient)')
    assert.ok(logs.some(l => /delivered via name/.test(l)))
    assert.deepEqual(sp.calls.filter(c => c.args.includes('haiku')).map(c => /is exactly: (.*)$/m.exec(c.input)?.[1]), ['"uds://./pipe/LOCAL/cc-msg-r3c"', '"AgentMeshMain"'])
  }
})

// ---------------------------------------------------------------------------------------------
// R5.4 retry cap
// ---------------------------------------------------------------------------------------------
test('R5.4a pure: a failed run counts; 4 runs in total, then undelivered; backoff 30 s, 60 s, 120 s', () => {
  assert.equal(D.MAX_NOTIFY_RUNS, 4)
  assert.deepEqual([1, 2, 3].map(D.failBackoff), [30_000, 60_000, 120_000])
  const m = { state: 'queued', notify_count: 1, expires_at: 1e15, retry_at: 100_000 }
  assert.equal(D.messageDue(m, 99_999, undefined, 'h'), false, 'not before the backoff is over')
  assert.equal(D.messageDue(m, 100_000, undefined, 'h'), true)
  assert.equal(D.advance({ ...m, notify_count: 3 }, 1e6), null)
  assert.equal(D.advance({ ...m, notify_count: 4 }, 1e6).state, 'undelivered')
  assert.equal(D.messageDue({ ...m, notify_count: 4, retry_at: 0 }, 1e9, undefined, 'h'), false, 'no fifth run')
  assert.equal(D.messageDue({ state: 'notified', notify_count: 4, notified_at: 0, renotify_ms: 1000, expires_at: 1e15 }, 1e9, undefined, 'h'), false)
})

test('R5.4b a postman that always fails runs 4 times (1 + 3 retries, backoff), then the message is undelivered and the sender is told; afterwards at most 3 re-offers of 4 runs each, then it stays undelivered', { timeout: 180000 }, async () => {
  let offset = 0
  const m = await startMesh({ pages: false, now: () => Date.now() + offset })
  const claude = makeFakeClaude()
  claude.setExitCode(1)
  const bob = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'bob', claude, socket: '/tmp/claude-1000/cc-msg-r54.sock', env: { MESH_DIRECT: '0' } })
  const alice = await startSession({ hubUrls: m.nodeUrl('mac'), session: 'alice', env: { MESH_DIRECT: '0' } })
  try {
    await until(async () => (await peerList(alice)).find(p => p.address === 'pc/bob' && p.online), 'bob online', 20000)
    const { msg_id } = await alice.ok('mesh_send', { to: 'pc/bob', text: 'x' })
    const failedRuns = async n => until(async () => (await alice.ok('mesh_status', { msg_id })).notify_count >= n, `run ${n} reported`, 30000, 200)
    await failedRuns(1)
    assert.equal(haikuRuns(claude).length, 1)
    assert.equal(await alice.status(msg_id), 'queued')

    // not before the backoff is over
    offset += 10_000
    await sleep(3500)
    assert.equal(haikuRuns(claude).length, 1, 'no retry 10 s after the failure')

    for (const [n, step] of [[2, 21_000], [3, 61_000], [4, 121_000]]) {
      offset += step
      await failedRuns(n)
      assert.equal(haikuRuns(claude).length, n)
      if (n < 4) { offset += 5000; await sleep(3500); assert.equal(haikuRuns(claude).length, n, `no run ${n + 1} before its backoff`) }
    }
    await until(async () => (await alice.status(msg_id)) === 'undelivered', 'undelivered after 4 failed runs', 30000, 200)
    await until(() => alice.claude.callsFor(msg_id).some(c => /undelivered/.test(c.stdin + c.argv.join(' '))), 'sender woken', 30000)

    // The live session polls again, so the hub offers the message again (hub/delivery.js reoffer: at most 3 times, 30 s
    // apart, 4 runs each). Total runs are bounded by 4 * (1 + 3) and the message ends undelivered, not stormed.
    const MAX_TOTAL = 4 * (1 + 3)
    await until(async () => { offset += 35_000; return haikuRuns(claude).length >= MAX_TOTAL && (await alice.status(msg_id)) === 'undelivered' }, 'all re-offers used', 120000, 300)
    offset += 35_000
    await sleep(4000)
    assert.equal(haikuRuns(claude).length, MAX_TOTAL, 'no run beyond 4 * (1 + 3)')
    assert.equal(await alice.status(msg_id), 'undelivered')
    assert.equal(alice.claude.callsFor(msg_id).filter(c => /undelivered/.test(c.stdin + c.argv.join(' '))).length, 1, 'the sender is told once')
  } finally { await alice.close(); await bob.close(); await m.stop() }
})

// ---------------------------------------------------------------------------------------------
// R5.5 Windows: forward-slash pipe address
// ---------------------------------------------------------------------------------------------
test('R5.5a pure: every non-empty socket -> uds, then name; no socket -> name', () => {
  for (const pipe of ['\\\\.\\pipe\\LOCAL\\cc-msg-1', '//./pipe/LOCAL/cc-msg-1', '\\\\?\\pipe\\x']) assert.deepEqual(addressPlan(pipe), ['uds', 'name'], pipe)
  assert.deepEqual(addressPlan('/tmp/claude-501/cc.sock'), ['uds', 'name'])
  assert.deepEqual(addressPlan('C:\\Users\\x\\cc.sock'), ['uds', 'name'])
  assert.deepEqual(addressPlan(''), ['name'])
  assert.deepEqual(addressPlan(undefined), ['name'])
})

test('R5.5c pure: udsAddress turns every backslash of a pipe into /; unix paths stay as they are; the pipe fixture is a delivery only for the forward-slash address', () => {
  assert.equal(udsAddress('\\\\.\\pipe\\LOCAL\\a'), 'uds://./pipe/LOCAL/a')
  assert.equal(udsAddress('\\\\?\\pipe\\x'), 'uds://?/pipe/x')
  assert.equal(udsAddress('//./pipe/x'), 'uds://./pipe/x')
  assert.equal(udsAddress('/tmp/claude-501/cc.sock'), 'uds:/tmp/claude-501/cc.sock')
  assert.equal(udsAddress('C:\\Users\\x\\cc.sock'), 'uds:C:\\Users\\x\\cc.sock', 'only named pipes are rewritten')
  // postman-ok-pipe.jsonl: postman-ok.jsonl with to/recipient = uds://./pipe/LOCAL/cc-msg-1
  assert.deepEqual(parsePostmanOutput(fixture('postman-ok-pipe'), { expectTo: 'uds://./pipe/LOCAL/cc-msg-1' }), { parsed: true, sent: true, failure: '' })
  assert.equal(parsePostmanOutput(fixture('postman-ok-pipe'), { expectTo: 'uds:\\\\.\\pipe\\LOCAL\\cc-msg-1' }).sent, false, 'the backslash form is not what was sent')
  assert.equal(parsePostmanOutput(fixture('postman-ok-pipe'), { expectTo: 'AgentMeshMain' }).sent, false)
})

test('R5.5b a session on a Windows pipe whose name cannot be resolved gets one uds postman with the forward-slash pipe (never a backslash form); the message stays queued and the failed run is counted', { timeout: 90000 }, async () => {
  const m = await startMesh({ pages: false })
  const claude = makeFakeClaude()
  claude.setExitCode(1)           // every claude call fails: the name cannot be resolved, the uds run reports nothing
  const id = randomUUID().replace(/-/g, '')
  const pipe = `\\\\.\\pipe\\LOCAL\\cc-msg-${id}`
  const bob = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'bob', claude, socket: pipe })
  const alice = await startSession({ hubUrls: m.nodeUrl('mac'), session: 'alice' })
  try {
    await until(async () => (await peerList(alice)).find(p => p.address === 'pc/bob' && p.online), 'bob online', 20000)
    const { msg_id } = await alice.ok('mesh_send', { to: 'pc/bob', text: 'x' })
    await until(() => /not delivered via uds/.test(bob.stderr()), 'uds attempt failed', 30000)
    const calls = claude.calls()
    const runs = haikuRuns(claude)
    assert.equal(runs.length, 1, `exactly the uds run (no name to fall back to): ${JSON.stringify(calls.map(c => c.argv.slice(0, 2)))}`)
    assert.ok(runs[0].stdin.includes(`uds://./pipe/LOCAL/cc-msg-${id}`), 'the forward-slash pipe address was asked for')
    assert.ok(calls.every(c => !c.stdin.includes('uds:\\') && !c.argv.join(' ').includes('uds:\\')), 'no uds:\\ backslash form was ever put in front of a model')
    assert.equal(await alice.status(msg_id), 'queued')
    // the failed run counts and is retried with backoff (R5.4); the `pending` note is only for "nothing could run" (no socket and no name)
    await until(async () => (await alice.ok('mesh_status', { msg_id })).notify_count >= 1, 'failed run counted', 30000, 200)
  } finally { await alice.close(); await bob.close(); await m.stop() }
})
