// Identity Phase B2/B3, critic review round 1 (findings F1-F4), one repro-then-green test per finding.
// F1 superseded shared tab not fenced, F2 tokenless blob owner, F3 shared sender events leak to the plain-name holder,
// F4 forgotten conversations survive a hub restart. Fixtures as in identity-b2-addressing.test.js.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { startHub } from './helpers.js'
import { MAX_NOTIFY_RUNS, DEFAULT_RENOTIFY_MS } from '../hub/delivery.js'

const H = 3600_000, MIN = 60_000
const T0 = Date.parse('2026-10-23T10:00:00Z')
const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'auto' } }
const SID_A = '11111111-1111-4111-8111-111111111111'   // plain-name holder
const SID_U = '33333333-3333-4333-8333-333333333333'   // shared tab, same display name
const SID_U2 = '55555555-5555-4555-8555-555555555555'  // U resumed (same conversation as U)
const PIPE_A = '\\\\.\\pipe\\LOCAL\\cc-msg-a', PIPE_U = '\\\\.\\pipe\\LOCAL\\cc-msg-u', PIPE_U2 = '\\\\.\\pipe\\LOCAL\\cc-msg-u2'

const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })
async function reg(h, node, session, session_id, extra = {}) {
  const r = await h.call(node, 'POST', '/v1/register', { session, session_id, conversation_id: null, ...extra })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return { ...r.body, name: session, epoch: r.body.lease?.epoch, headers: hdr(r.body) }
}
const tabA = h => reg(h, 'pc', 'AgentMesh6', SID_A, { local_address: PIPE_A, cwd: '/work/proj', started_at: T0 - 2 * H })
const tabU = h => reg(h, 'pc', 'AgentMesh6', SID_U, { local_address: PIPE_U, cwd: '/work/other', started_at: T0 - 1 * H, share_name: true })
const resumeU = (h, U, extra = {}) => reg(h, 'pc', U.name, SID_U2, { ...extra, conversation_id: U.conversation_id, resume_token: U.resume_token, previous_session_id: U.session_id, supersede: true, local_address: PIPE_U2, cwd: '/work/other', started_at: T0 - 10 * MIN })
const convCount = h => Object.keys(JSON.parse(fs.readFileSync(path.join(h.dataDir, 'conversations.json'), 'utf8')).conversations).length
const poll = (h, s) => h.call('pc', 'GET', `/v1/pointers?session=${encodeURIComponent(s.name)}&wait=0`, undefined, s.headers)
const ptrs = r => (r.status === 200 ? r.body.pointers : [])

async function withHub(fn, opts = {}) {
  const clock = { t: T0 }
  const h = await startHub({ nodes: NODES, now: () => clock.t, ...opts })
  try { await fn(h, clock) } finally { await h.stop() }
}

// ---- F1: the superseded process of a shared tab is fenced like B1's -------------------------------------------

// the old U calls a write route and a read route: stale_epoch / superseded, naming the successor U2
async function assertFenced(h, U, U2) {
  const w = await h.call('pc', 'POST', '/v1/read', { session: 'AgentMesh6', msg_id: 'x' }, U.headers)
  assert.equal(w.status, 409, JSON.stringify(w.body))
  assert.equal(w.body.error, 'stale_epoch')
  assert.equal(w.body.superseded_by, U2.session_id)
  const r = await poll(h, U)
  assert.equal(r.status, 409, JSON.stringify(r.body))
  assert.equal(r.body.error, 'superseded')
  assert.equal(r.body.superseded_by, U2.session_id)
}

test('F1a superseded shared tab, plain-name holder A still registered: old U gets stale_epoch / superseded naming U2', () => withHub(async (h, clock) => {
  const A = await tabA(h), U = await tabU(h)
  const U2 = await resumeU(h, U)
  assert.equal(U2.conversation_id, U.conversation_id)
  assert.equal(U2.epoch, U.epoch + 1)
  assert.notEqual(A.conversation_id, U.conversation_id)
  await assertFenced(h, U, U2)
}))

test('F1b superseded shared tab, plain-name holder swept: old U is fenced, not 404 unknown_session', () => withHub(async (h, clock) => {
  const A = await tabA(h), U = await tabU(h)
  clock.t += 25 * H
  assert.equal((await poll(h, U)).status, 200)       // U stays alive, A does not
  await h.hub.sweep()
  const U2 = await resumeU(h, U)
  assert.equal(U2.conversation_id, U.conversation_id)
  await assertFenced(h, U, U2)
  assert.equal((await h.call('pc', 'POST', '/v1/read', { session: 'AgentMesh6', msg_id: 'x' }, A.headers)).status, 404)   // A is gone for real
}))

test('F1c the fencing of the old U survives a hub restart', async () => {
  const clock = { t: T0 }
  const h = await startHub({ nodes: NODES, now: () => clock.t })
  let h2 = null
  try {
    const A = await tabA(h), U = await tabU(h)
    const U2 = await resumeU(h, U)
    await h.stop()
    h2 = await startHub({ nodes: NODES, dataDir: h.dataDir, now: () => clock.t })
    await assertFenced(h2, U, U2)
    assert.ok(A)
  } finally {
    if (h2) await h2.stop()
    else await h.stop()
  }
})

for (const [label, sweepA] of [['A registered', false], ['A swept', true]]) {
  test(`F1d old U registers again with its own session id and no claim while U2 is live (${label}): 409, no duplicate conversation`, () => withHub(async (h, clock) => {
    const A = await tabA(h), U = await tabU(h)
    if (sweepA) { clock.t += 25 * H; assert.equal((await poll(h, U)).status, 200); await h.hub.sweep() }
    const U2 = await resumeU(h, U)
    const before = h.hub.stats(), nConvs = convCount(h)
    const r = await h.call('pc', 'POST', '/v1/register', { session: 'AgentMesh6', session_id: SID_U, conversation_id: null, share_name: true, local_address: PIPE_U, cwd: '/work/other', started_at: T0 - 1 * H })
    assert.equal(r.status, 409, JSON.stringify(r.body))
    assert.ok(['name_taken', 'superseded', 'stale_epoch'].includes(r.body.error), JSON.stringify(r.body))
    assert.equal(convCount(h), nConvs)
    assert.equal((await poll(h, U2)).status, 200)
    assert.deepEqual(h.hub.stats(), before)
    assert.ok(A)
  }))
}

// a REFUSED claim (the superseded process still holds U's old token, which was rotated by the takeover) must not slip past that guard
test('F1e old U registers with share_name and its stale resume token (claim refused): still 409, no new conversation', () => withHub(async (h, clock) => {
  const A = await tabA(h), U = await tabU(h)
  const U2 = await resumeU(h, U)
  const nConvs = convCount(h)
  for (const claim of [{ conversation_id: U.conversation_id, resume_token: U.resume_token }, { conversation_id: U.conversation_id, resume_token: 'W'.repeat(43) }]) {
    const r = await h.call('pc', 'POST', '/v1/register', { session: 'AgentMesh6', session_id: SID_U, share_name: true, local_address: PIPE_U, cwd: '/work/other', started_at: T0 - 1 * H, ...claim })
    assert.equal(r.status, 409, JSON.stringify(r.body))
    assert.equal(convCount(h), nConvs)
  }
  assert.equal((await poll(h, U2)).status, 200)
  assert.ok(A)
}))

// round 2: the successor U2 is silent 50 s (isOnline yes, freshLive no) and 20 s with poll_wait_s 0 (isOnline no, freshLive yes): the guard fences in both cases,
// with a refused claim and without a claim
for (const [label, silentS, pollWait] of [['50 s silent, default poll', 50, undefined], ['20 s silent, poll_wait_s 0', 20, 0]]) {
  for (const claim of [{}, { conversation_id: 'CONV', resume_token: 'W'.repeat(43) }]) {
    test(`F1e-2 old U share_name ${Object.keys(claim).length ? 'with a refused claim' : 'without a claim'}, successor ${label}: 409, no new conversation`, () => withHub(async (h, clock) => {
      const A = await tabA(h), U = await tabU(h)
      const U2 = await resumeU(h, U, pollWait === undefined ? {} : { poll_wait_s: pollWait })
      clock.t += silentS * 1000
      assert.equal((await poll(h, A)).status, 200)
      const nConvs = convCount(h)
      const c = claim.conversation_id ? { ...claim, conversation_id: U.conversation_id } : claim
      const r = await h.call('pc', 'POST', '/v1/register', { session: 'AgentMesh6', session_id: SID_U, share_name: true, local_address: PIPE_U, cwd: '/work/other', started_at: T0 - 1 * H, ...c })
      assert.equal(r.status, 409, JSON.stringify(r.body))
      assert.equal(convCount(h), nConvs)
      assert.ok(U2)
    }))
  }
}

// ---- F2: a tokenless same-node caller cannot attach the session's uploaded blobs ------------------------------

test('F2 /v1/send with from_session and files:[{blob}] but no x-mesh-token: 400 bad_files', () => withHub(async h => {
  const P = await reg(h, 'pc', 'proj', SID_A)
  const dst = await reg(h, 'mac', 'dst', 'sid-mac-dst')
  const up = await fetch(`${h.url}/v1/upload?session=proj&name=f.bin`, { method: 'POST', headers: { 'x-test-node': 'pc', 'content-type': 'application/octet-stream', ...P.headers }, body: Buffer.alloc(16, 0x61) })
  const upBody = await up.json()
  assert.equal(up.status, 200, JSON.stringify(upBody))
  const bad = await h.call('pc', 'POST', '/v1/send', { to: 'mac/dst', text: 'steal', from_session: 'proj', files: [{ name: 'f.bin', blob: upBody.blob }] })
  assert.equal(bad.status, 400, JSON.stringify(bad.body))
  assert.equal(bad.body.error, 'bad_files')
  // the blob is still the session's: the real owner can send it
  const ok = await h.call('pc', 'POST', '/v1/send', { to: 'mac/dst', text: 'mine', from_session: 'proj', files: [{ name: 'f.bin', blob: upBody.blob }] }, P.headers)
  assert.equal(ok.status, 200, JSON.stringify(ok.body))
  assert.ok(dst)
}))

// ---- F3: a message sent from a shared record is not the plain-name holder's once the record is swept ------------

test('F3 U (shared) sends, undelivered, U swept: A never gets undelivered:<id> and cannot read its status', () => withHub(async (h, clock) => {
  const A = await tabA(h), U = await tabU(h)
  const dst = await reg(h, 'mac', 'dst', 'sid-mac-dst')
  const sent = await h.call('pc', 'POST', '/v1/send', { to: 'mac/dst', text: 'from U', from_session: 'AgentMesh6' }, U.headers)
  assert.equal(sent.status, 200, JSON.stringify(sent.body))
  const id = sent.body.msg_id
  const status = s => h.call('pc', 'GET', `/v1/status?session=AgentMesh6&msg_id=${id}`, undefined, s.headers)
  assert.equal((await status(U)).status, 200)
  assert.equal((await status(A)).status, 404)      // crowded: A is not the sender (B2)
  let undelivered = false
  for (let i = 0; i < MAX_NOTIFY_RUNS + 1 && !undelivered; i++) {
    await h.call('mac', 'GET', '/v1/pointers?session=dst&wait=0', undefined, dst.headers)
    await h.call('mac', 'POST', '/v1/pointers/ack', { session: 'dst', msg_id: id, kind: 'message', ok: false }, dst.headers)
    undelivered = (await h.call('pc', 'GET', `/v1/status?session=AgentMesh6&msg_id=${id}`, undefined, U.headers)).body.state === 'undelivered'
    if (!undelivered) clock.t += DEFAULT_RENOTIFY_MS
  }
  assert.ok(undelivered, 'sanity: the message reached undelivered')
  clock.t += 30 * H
  assert.equal((await poll(h, A)).status, 200)     // A stays alive (token activity), U does not
  await h.hub.sweep()
  const p = await poll(h, A)
  assert.equal(p.status, 200, JSON.stringify(p.body))
  assert.ok(!ptrs(p).some(x => x.msg_id === id), JSON.stringify(p.body))
  const st = await status(A)
  assert.equal(st.status, 404, JSON.stringify(st.body))
}, { ttl_seconds: 7 * 86400 }))

// ---- F4: a name swept by the TTL stays unaddressable across a hub restart ------------------------------------

test('F4 a send to a name swept by the TTL is 404 unknown_recipient, also after a hub restart', async () => {
  const clock = { t: T0 }
  const h = await startHub({ nodes: NODES, now: () => clock.t })
  let h2 = null
  try {
    await tabA(h)
    clock.t += 25 * H
    await h.hub.sweep()
    const s = await reg(h, 'mac', 'src', 'sid-mac-src')
    const r1 = await h.call('mac', 'POST', '/v1/send', { to: 'pc/AgentMesh6', text: 'x', from_session: 'src' }, s.headers)
    assert.equal(r1.status, 404, JSON.stringify(r1.body))
    assert.equal(r1.body.error, 'unknown_recipient')
    await h.stop()
    h2 = await startHub({ nodes: NODES, dataDir: h.dataDir, now: () => clock.t })
    const r2 = await h2.call('mac', 'POST', '/v1/send', { to: 'pc/AgentMesh6', text: 'x', from_session: 'src' }, s.headers)
    assert.equal(r2.status, 404, JSON.stringify(r2.body))
    assert.equal(r2.body.error, 'unknown_recipient')
    assert.equal(h2.hub.stats().queued, 0)
  } finally {
    if (h2) await h2.stop()
    else await h.stop()
  }
})
