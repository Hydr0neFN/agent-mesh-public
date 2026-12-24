// Identity Phase B, sub-phase B2 (hub): name resolution (rows 7.x except 7.9) and idempotent delivery across a takeover
// (rows 8.x except 8.9), written from the test plan before the implementation.
// Titles are the plan's test names; B1 wire names as built (previous_session_id, lease.epoch, unknown_recipient), the
// two-live-sessions signal is the register field `share_name: true` (design-b23.md section 2).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startHub } from './helpers.js'

const H = 3600_000, MIN = 60_000, STEP = 10_000   // STEP stays inside the 60 s online window
const T0 = Date.parse('2026-10-23T10:00:00Z')
const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'auto' } }
const SID_A = '11111111-1111-4111-8111-111111111111'   // old tab
const SID_B = '22222222-2222-4222-8222-222222222222'   // resumed tab (same conversation as A)
const SID_U = '33333333-3333-4333-8333-333333333333'   // unrelated tab, same display name
const SID_V = '44444444-4444-4444-8444-444444444444'   // third unrelated tab, same display name
const PIPE_A = '\\\\.\\pipe\\LOCAL\\cc-msg-a', PIPE_B = '\\\\.\\pipe\\LOCAL\\cc-msg-b', PIPE_U = '\\\\.\\pipe\\LOCAL\\cc-msg-u'
const UUID7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const UNKNOWN_CID = '0199f000-0000-7000-8000-000000000000'   // well-formed UUIDv7 nobody registered

const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })
async function reg(h, node, session, session_id, extra = {}) {
  const r = await h.call(node, 'POST', '/v1/register', { session, session_id, conversation_id: null, ...extra })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return { ...r.body, name: session, epoch: r.body.lease?.epoch, headers: hdr(r.body) }
}
const tabA = h => reg(h, 'pc', 'AgentMesh6', SID_A, { local_address: PIPE_A, cwd: '/work/proj', started_at: T0 - 2 * H })
const tabU = h => reg(h, 'pc', 'AgentMesh6', SID_U, { local_address: PIPE_U, cwd: '/work/other', started_at: T0 - 1 * H, share_name: true })
async function resume(h, A, sid = SID_B, extra = {}) {
  const B = await reg(h, 'pc', A.name, sid, { conversation_id: A.conversation_id, resume_token: A.resume_token, previous_session_id: A.session_id, supersede: true, local_address: PIPE_B, cwd: '/work/proj', started_at: T0 - 10 * MIN, ...extra })
  assert.equal(B.conversation_id, A.conversation_id); assert.equal(B.epoch, A.epoch + 1)
  return B
}
const src = h => reg(h, 'mac', 'src', 'sid-mac-src')
const send = (h, s, to, text) => h.call('mac', 'POST', '/v1/send', { to, text, from_session: 'src' }, s.headers)
const poll = (h, s) => h.call('pc', 'GET', `/v1/pointers?session=${encodeURIComponent(s.name)}&wait=0`, undefined, s.headers)
const ack = (h, s, msg_id, ok = true) => h.call('pc', 'POST', '/v1/pointers/ack', { session: s.name, msg_id, kind: 'message', ok }, s.headers)
const read = (h, s, msg_id) => h.call('pc', 'POST', '/v1/read', { session: s.name, msg_id }, s.headers)
const receipt = (h, s, id) => h.call('mac', 'GET', `/v1/status?session=src&msg_id=${id}`, undefined, s.headers).then(r => r.body)
const ptrIds = r => (r.status === 200 ? r.body.pointers.map(p => p.msg_id) : [])
const refused = r => r.status === 409 && ['stale_epoch', 'superseded'].includes(r.body?.error)
const unregister = (h, A) => h.call('pc', 'POST', '/v1/unregister', { session: 'AgentMesh6' }, A.headers)

// A hub on a fake clock (or the real one), stopped in `finally`.
async function withHub(fn, { real = false } = {}) {
  const clock = { t: T0 }
  const h = await startHub(real ? { nodes: NODES } : { nodes: NODES, now: () => clock.t })
  try { await fn(h, clock) } finally { await h.stop() }
}

// ---- Row 7: name resolution ----------------------------------------------------------------------------------

test('B2 7.1 name with one live conversation resolves; @conversation_id resolves to the same', () => withHub(async h => {
  const A = await tabA(h), s = await src(h)
  const r1 = await send(h, s, 'pc/AgentMesh6', 'by name')
  const r2 = await send(h, s, 'pc/@' + A.conversation_id, 'by id')
  const p = await poll(h, A)
  assert.match(A.conversation_id, UUID7)
  assert.equal(r1.status, 200, JSON.stringify(r1.body))
  assert.equal(r2.status, 200, JSON.stringify(r2.body))
  const ids = ptrIds(p)
  assert.equal(ids.length, 2)
  assert.ok(ids.includes(r1.body.msg_id) && ids.includes(r2.body.msg_id), JSON.stringify(ids))
}))

test('B2 7.2 two live conversations with one name: the newer registered one gets the message, also_live names the other', () => withHub(async (h, clock) => {
  const A = await tabA(h)
  clock.t += STEP
  const U = await tabU(h), s = await src(h)
  const r = await send(h, s, 'pc/AgentMesh6', 'who?')
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.deepEqual(r.body.also_live, [
    { conversation_id: A.conversation_id, started_at: T0 - 2 * H, cwd: '/work/proj' },
  ])
  assert.notEqual(A.conversation_id, U.conversation_id)
  assert.deepEqual(ptrIds(await poll(h, U)), [r.body.msg_id])
  assert.deepEqual(ptrIds(await poll(h, A)), [])
  assert.equal(h.hub.stats().queued, 1)
}))

test('B2 7.3 a resumed conversation is one live record: the newer registered one gets the message, also_live names it once', () => withHub(async (h, clock) => {
  const A = await tabA(h)
  const B = await resume(h, A)
  clock.t += STEP
  const U = await tabU(h), s = await src(h)
  const r = await send(h, s, 'pc/AgentMesh6', 'x')
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.deepEqual(r.body.also_live, [
    { conversation_id: A.conversation_id, started_at: T0 - 2 * H, cwd: '/work/proj' },
  ])
  assert.deepEqual(ptrIds(await poll(h, U)), [r.body.msg_id])
  assert.deepEqual(ptrIds(await poll(h, B)), [])
  assert.deepEqual(ptrIds(await poll(h, A)), [])
  assert.ok(!r.body.also_live.some(c => [SID_A, SID_B].includes(c.conversation_id)))
}))

test('B2 7.3a registered_at ties: the greater conversation created_at decides', () => withHub(async (h, clock) => {
  const A = await tabA(h)
  assert.equal((await unregister(h, A)).status, 200)
  clock.t += STEP
  const U = await tabU(h)
  const B = await resume(h, A, SID_B, { share_name: true })   // registered_at ties with U; A's conversation was created earlier
  const s = await src(h)
  const r = await send(h, s, 'pc/AgentMesh6', 'tie')
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.deepEqual(r.body.also_live.map(c => c.conversation_id), [A.conversation_id])
  assert.deepEqual(ptrIds(await poll(h, U)), [r.body.msg_id])
  assert.deepEqual(ptrIds(await poll(h, B)), [])
  assert.deepEqual(ptrIds(await poll(h, A)), [])
}))

test('B2 7.3b an older conversation heartbeating more recently does not win', () => withHub(async (h, clock) => {
  const A = await tabA(h)
  clock.t += STEP
  const U = await tabU(h), s = await src(h)
  clock.t += 1000
  await poll(h, A)                                             // A checks in after U registered: last_seen must not matter
  const r1 = await send(h, s, 'pc/AgentMesh6', 'one')
  const r2 = await send(h, s, 'pc/AgentMesh6', 'two')
  assert.equal(r1.status, 200, JSON.stringify(r1.body))
  assert.equal(r2.status, 200, JSON.stringify(r2.body))
  assert.deepEqual(r1.body.also_live.map(c => c.conversation_id), [A.conversation_id])
  assert.deepEqual(r2.body.also_live.map(c => c.conversation_id), [A.conversation_id])
  assert.deepEqual(ptrIds(await poll(h, U)), [r1.body.msg_id, r2.body.msg_id])
  assert.deepEqual(ptrIds(await poll(h, A)), [])
}))

test('B2 7.3c a resumed conversation (new session id) becomes the newer one', () => withHub(async (h, clock) => {
  const A = await tabA(h)
  clock.t += STEP
  const U = await tabU(h)
  clock.t += STEP
  const B = await resume(h, A)
  const s = await src(h)
  const r = await send(h, s, 'pc/AgentMesh6', 'after resume')
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.deepEqual(r.body.also_live.map(c => c.conversation_id), [U.conversation_id])
  assert.deepEqual(ptrIds(await poll(h, B)), [r.body.msg_id])
  assert.deepEqual(ptrIds(await poll(h, U)), [])
  assert.deepEqual(ptrIds(await poll(h, A)), [])
}))

test('B2 7.3d @conversation_id still addresses the older conversation exactly', () => withHub(async (h, clock) => {
  const A = await tabA(h)
  clock.t += STEP
  const U = await tabU(h), s = await src(h)
  const byName = await send(h, s, 'pc/AgentMesh6', 'newer')
  const byId = await send(h, s, 'pc/@' + A.conversation_id, 'older')
  assert.equal(byName.status, 200, JSON.stringify(byName.body))
  assert.equal(byId.status, 200, JSON.stringify(byId.body))
  assert.deepEqual(ptrIds(await poll(h, U)), [byName.body.msg_id])
  assert.deepEqual(ptrIds(await poll(h, A)), [byId.body.msg_id])
  assert.equal((await read(h, A, byId.body.msg_id)).body.message.text, 'older')
}))

test('B2 7.4 @conversation_id picks one of the duplicates exactly', () => withHub(async h => {
  const A = await tabA(h), U = await tabU(h), s = await src(h)
  const r = await send(h, s, 'pc/@' + U.conversation_id, 'for U')
  const pu = await poll(h, U), pa = await poll(h, A)
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.deepEqual(ptrIds(pu), [r.body.msg_id])
  assert.deepEqual(ptrIds(pa), [])
  assert.equal((await read(h, U, r.body.msg_id)).body.message.text, 'for U')
}))

test('B2 7.5 unknown name, unknown id, id of another node, malformed @ forms', () => withHub(async h => {
  const A = await tabA(h), s = await src(h)
  const tos = ['pc/nobody', 'pc/@' + UNKNOWN_CID, 'mac/@' + A.conversation_id, 'pc/@', 'pc/@not-a-uuid', 'pc/@../x', 'pc/@' + A.conversation_id.toUpperCase()]
  const rs = []
  for (const to of tos) rs.push(await send(h, s, to, 'x'))
  assert.deepEqual(rs.map(r => r.status), [404, 404, 404, 400, 400, 400, 400], JSON.stringify(rs.map(r => [r.status, r.body?.error])))
  assert.equal(rs[0].body.error, 'unknown_recipient')
  for (const r of rs.slice(3)) assert.equal(r.body.error, 'bad_to')
  assert.equal(h.hub.stats().queued, 0)
}))

test('B2 7.6 no live conversation: the message is queued for the dormant one and the resumed tab gets it', () => withHub(async h => {
  const A = await tabA(h), s = await src(h)
  assert.equal((await unregister(h, A)).status, 200)
  const r = await send(h, s, 'pc/AgentMesh6', 'while away')
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.equal((await receipt(h, s, r.body.msg_id)).state, 'queued')
  const B = await resume(h, A)
  assert.deepEqual(ptrIds(await poll(h, B)), [r.body.msg_id])
}))

test('B2 7.6b dormancy outlives the 24 h registry sweep: a day-2 send goes to the dormant conversation, not to a new tab', () => withHub(async (h, clock) => {
  const A = await tabA(h)
  assert.equal((await unregister(h, A)).status, 200)
  clock.t += 25 * H
  await h.hub.sweep()
  const s = await src(h)               // the sweep removed the sender's own record too: register it again
  const r = await send(h, s, 'pc/AgentMesh6', 'day two')
  const N = await reg(h, 'pc', 'AgentMesh6', SID_V, { cwd: '/work/third', started_at: clock.t })
  const pn = await poll(h, N)
  // N is live under the plain name: the dormant conversation resumes next to it (share_name, the CONFLICT signal)
  const B = await resume(h, A, SID_B, { share_name: true })
  const pb = await poll(h, B)
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.notEqual(N.conversation_id, A.conversation_id)
  assert.ok(!ptrIds(pn).includes(r.body.msg_id))
  assert.ok(ptrIds(pb).includes(r.body.msg_id))
}))

test('B2 7.7 two dormant conversations, none live: the newest dormant one gets it', () => withHub(async (h, clock) => {
  const s = await src(h)
  const A = await tabA(h)
  assert.equal((await unregister(h, A)).status, 200)
  clock.t += 10 * MIN
  const U = await tabU(h)
  assert.equal((await unregister(h, U)).status, 200)
  const r = await send(h, s, 'pc/AgentMesh6', 'x')
  assert.equal(r.status, 200, JSON.stringify(r.body))
  const BU = await resume(h, U, SID_V, { local_address: PIPE_U, cwd: '/work/other', started_at: clock.t })
  const pu = await poll(h, BU)
  const BA = await resume(h, A)
  const pa = await poll(h, BA)
  assert.deepEqual(ptrIds(pu), [r.body.msg_id])
  assert.deepEqual(ptrIds(pa), [])
}))

test('B2 7.7b a live conversation beats a dormant one with the same name', () => withHub(async h => {
  const s = await src(h), A = await tabA(h)
  assert.equal((await unregister(h, A)).status, 200)
  const U = await tabU(h)
  const r = await send(h, s, 'pc/AgentMesh6', 'x')
  assert.equal(r.status, 200, JSON.stringify(r.body))
  const pu = await poll(h, U)
  const BA = await resume(h, A)
  const pa = await poll(h, BA)
  assert.deepEqual(ptrIds(pu), [r.body.msg_id])
  assert.deepEqual(ptrIds(pa), [])
}))

test("B2 7.7c no conversation at all (dormancy over): today's behaviour", () => withHub(async (h, clock) => {
  const A = await tabA(h)
  assert.equal((await unregister(h, A)).status, 200)
  clock.t += 8 * 24 * H
  await h.hub.sweep()
  const s = await src(h)               // the sweep removed the sender's own record too: register it again
  const r = await send(h, s, 'pc/AgentMesh6', 'x')
  assert.equal(r.status, 404, JSON.stringify(r.body))
  assert.equal(r.body.error, 'unknown_recipient')
  assert.equal(h.hub.stats().queued, 0)
}))

test('B2 7.8 same name on two nodes is not ambiguous', () => withHub(async h => {
  const A = await tabA(h)
  await reg(h, 'mac', 'AgentMesh6', SID_U, { cwd: '/w', started_at: T0 })
  const s = await src(h)
  const r = await send(h, s, 'pc/AgentMesh6', 'pc one')
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.ok(ptrIds(await poll(h, A)).includes(r.body.msg_id))
}))

// ---- Row 8: idempotent delivery -------------------------------------------------------------------------------

test('B2 8.1 old and new process poll at once after a takeover: one announcement, to the new lease', () => withHub(async h => {
  const A = await tabA(h), s = await src(h)
  const m1 = (await send(h, s, 'pc/AgentMesh6', 'm1')).body.msg_id
  const B = await resume(h, A)
  const [pa, pb] = await Promise.all([poll(h, A), poll(h, B)])
  assert.deepEqual(ptrIds(pb), [m1])
  assert.ok(pa.status === 200 ? ptrIds(pa).length === 0 : refused(pa), JSON.stringify(pa))
  assert.equal([...ptrIds(pa), ...ptrIds(pb)].filter(x => x === m1).length, 1)
}))

test("B2 8.2 a superseded process's pending long-poll never returns a message sent after the takeover", () => withHub(async h => {
  const A = await tabA(h), s = await src(h)
  const pending = h.call('pc', 'GET', '/v1/pointers?session=AgentMesh6&wait=2', undefined, A.headers)
  const B = await resume(h, A)
  const m2 = (await send(h, s, 'pc/AgentMesh6', 'm2')).body.msg_id
  const pb = await poll(h, B)
  const pa = await pending
  assert.deepEqual(ptrIds(pb), [m2])
  assert.ok(!ptrIds(pa).includes(m2))
}, { real: true }))

test('B2 8.3 an ack from the old epoch is refused and changes nothing', () => withHub(async h => {
  const A = await tabA(h), s = await src(h)
  const m1 = (await send(h, s, 'pc/AgentMesh6', 'm1')).body.msg_id
  assert.deepEqual(ptrIds(await poll(h, A)), [m1])
  await resume(h, A)
  const before = await receipt(h, s, m1)
  const r = await ack(h, A, m1, true)
  const after = await receipt(h, s, m1)
  assert.equal(refused(r), true, JSON.stringify(r))
  assert.deepEqual([after.state, after.notify_count, after.last_run], [before.state, before.notify_count, before.last_run])
}))

test('B2 8.4 old and new process read at once: consumed once, by the new lease', () => withHub(async h => {
  const A = await tabA(h), s = await src(h)
  const B = await resume(h, A)
  const m2 = (await send(h, s, 'pc/AgentMesh6', 'm2')).body.msg_id
  const [ra, rb] = await Promise.all([read(h, A, m2), read(h, B, m2)])
  const rc = await receipt(h, s, m2)
  assert.equal(rb.status, 200, JSON.stringify(rb.body))
  assert.equal(rb.body.message.text, 'm2')
  assert.equal(refused(ra), true, JSON.stringify(ra))
  assert.equal(rc.state, 'read')
  assert.equal(rc.read_by_session_id, SID_B)
}))

test('B2 8.5 a message read before the takeover is not announced again', () => withHub(async h => {
  const A = await tabA(h), s = await src(h)
  const m3 = (await send(h, s, 'pc/AgentMesh6', 'm3')).body.msg_id
  await poll(h, A)
  await ack(h, A, m3)
  assert.equal((await read(h, A, m3)).status, 200)
  const B = await resume(h, A)
  const pb = await poll(h, B)
  const rc = await receipt(h, s, m3)
  assert.ok(!ptrIds(pb).includes(m3))
  assert.equal(rc.state, 'read')
  assert.equal(rc.read_by_session_id, SID_A)
}))

test('B2 8.6 notified but unread at the takeover: announced once more, in the new epoch only', () => withHub(async h => {
  const A = await tabA(h), s = await src(h)
  const m4 = (await send(h, s, 'pc/AgentMesh6', 'm4')).body.msg_id
  assert.deepEqual(ptrIds(await poll(h, A)), [m4])
  await ack(h, A, m4, true)
  assert.equal((await receipt(h, s, m4)).state, 'notified')
  const B = await resume(h, A)
  const p1 = await poll(h, B)
  await ack(h, B, m4, true)
  const p2 = await poll(h, B)
  const pa = await poll(h, A)
  assert.deepEqual(ptrIds(p1), [m4])
  assert.deepEqual(ptrIds(p2), [])
  assert.deepEqual(ptrIds(pa), [])
  assert.equal((await receipt(h, s, m4)).state, 'notified')
}))

test('B2 8.7 the new lease is handed a pointer once per epoch (second poll before the ack is empty)', () => withHub(async h => {
  const A = await tabA(h), s = await src(h)
  const B = await resume(h, A)
  const m5 = (await send(h, s, 'pc/AgentMesh6', 'm5')).body.msg_id
  const p1 = await poll(h, B)
  const p2 = await poll(h, B)
  assert.deepEqual(ptrIds(p1), [m5])
  assert.deepEqual(ptrIds(p2), [])
}))

test('B2 8.8 fencing survives a hub restart', async () => {
  const clock = { t: T0 }
  const h = await startHub({ nodes: NODES, now: () => clock.t })
  let h2 = null
  try {
    const A = await tabA(h), s = await src(h)
    const B = await resume(h, A)
    const m6 = (await send(h, s, 'pc/AgentMesh6', 'm6')).body.msg_id
    assert.deepEqual(ptrIds(await poll(h, B)), [m6])
    await ack(h, B, m6, true)
    await h.stop()
    h2 = await startHub({ nodes: NODES, dataDir: h.dataDir, now: () => clock.t })
    const pa = await poll(h2, A)
    const pb = await poll(h2, B)
    const ra = await read(h2, A, m6)
    assert.deepEqual(ptrIds(pa), [])
    assert.ok(!ptrIds(pb).includes(m6))
    assert.equal(refused(ra), true, JSON.stringify(ra))
    assert.equal((await read(h2, B, m6)).status, 200)
  } finally {
    if (h2) await h2.stop()
    else await h.stop()
  }
})
