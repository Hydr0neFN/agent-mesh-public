// Identity Phase B, sub-phase B3 (hub): asks across a resume, the 2026-10-23 incident (rows 11.1-11.6 and 11.8; 11.7 is the
// MCP end-to-end test in identity-b-flow.test.js). Written from the test plan before the implementation.
// Incident: the old tab (alive) posted a blocking ask; the conversation was resumed in a new tab; the owner answered on
// the phone; the hub stored the answer but nothing woke the resumed tab (`no_address`).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startHub } from './helpers.js'

const H = 3600_000, MIN = 60_000
const T0 = Date.parse('2026-10-23T10:00:00Z')
const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'auto' } }
const SID_A = '11111111-1111-4111-8111-111111111111'   // old tab
const SID_B = '22222222-2222-4222-8222-222222222222'   // resumed tab (same conversation as A)
const SID_U = '33333333-3333-4333-8333-333333333333'   // unrelated tab, same display name
const PIPE_A = '\\\\.\\pipe\\LOCAL\\cc-msg-a', PIPE_B = '\\\\.\\pipe\\LOCAL\\cc-msg-b', PIPE_U = '\\\\.\\pipe\\LOCAL\\cc-msg-u'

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
const phone = h => reg(h, 'phone', 'mobile', 'web-phone', { chat: true, poll_wait_s: 0 })
const poll = (h, s) => h.call('pc', 'GET', `/v1/pointers?session=${encodeURIComponent(s.name)}&wait=0`, undefined, s.headers)
const ack = (h, s, msg_id, ok = true) => h.call('pc', 'POST', '/v1/pointers/ack', { session: s.name, msg_id, kind: 'message', ok }, s.headers)
const ptrIds = r => (r.status === 200 ? r.body.pointers.map(p => p.msg_id) : [])
const refused = r => r.status === 409 && ['stale_epoch', 'superseded'].includes(r.body?.error)
const postAsk = (h, s, extra = {}) => h.call('pc', 'POST', '/v1/asks', { session: s.name, question: 'Deploy now?', dedupe_key: 'incident-1023', options: ['yes', 'no'], blocking: true, project: '/work/proj', ...extra }, s.headers)
const askGet = (h, s, id) => h.call('pc', 'GET', `/v1/asks/get?session=${s.name}&ask_id=${id}`, undefined, s.headers)
const askConsume = (h, s, id) => h.call('pc', 'POST', '/v1/asks/consume', { session: s.name, ask_id: id }, s.headers)
const answer = (h, p, ask_id, option = 0) => h.call('phone', 'POST', '/v1/chat/asks/answer', { session: 'mobile', ask_id, option }, p.headers)
const phoneAsks = (h, p) => h.call('phone', 'GET', '/v1/chat/asks?session=mobile', undefined, p.headers)

async function withHub(fn) {
  const clock = { t: T0 }
  const h = await startHub({ nodes: NODES, now: () => clock.t })
  try { await fn(h, clock) } finally { await h.stop() }
}
// phone + old tab A (never unregistered) + a blocking ask posted by A
async function incident(h) {
  const p = await phone(h), A = await tabA(h)
  const posted = await postAsk(h, A)
  assert.equal(posted.status, 200, JSON.stringify(posted.body))
  return { p, A, id: posted.body.ask_id }
}

test('B3 11.1 incident 2026-10-23: an ask posted before a resume, answered after it, reaches and wakes the resumed tab', () => withHub(async (h, clock) => {
  const { p, A, id } = await incident(h)
  clock.t += 5 * MIN
  const B = await resume(h, A)
  clock.t += 30 * MIN
  const an = await answer(h, p, id, 0)
  const pb = await poll(h, B)
  const pa = await poll(h, A)
  assert.equal(an.status, 200, JSON.stringify(an.body))
  assert.equal(pb.body.pointers.length, 1, JSON.stringify(pb.body))
  assert.equal(pb.body.pointers[0].from, 'phone/mobile')
  assert.ok(pa.status === 200 ? ptrIds(pa).length === 0 : refused(pa), JSON.stringify(pa))
  const k = await ack(h, B, pb.body.pointers[0].msg_id, true)
  const g = await askGet(h, B, id)
  const cb = await askConsume(h, B, id)
  const ca = await askConsume(h, A, id)
  assert.equal(k.body.state, 'notified', JSON.stringify(k.body))
  assert.equal(g.status, 200, JSON.stringify(g.body))
  assert.equal(g.body.ask_id, id)
  assert.equal(g.body.status, 'answered')
  assert.equal(g.body.ask.answered_by, 'phone')
  assert.equal(cb.status, 200, JSON.stringify(cb.body))
  assert.equal(refused(ca), true, JSON.stringify(ca))
}))

test('B3 11.2 the open ask survives the resume on the phone: listed once, not expired, answerable', () => withHub(async (h, clock) => {
  const { p, A, id } = await incident(h)
  clock.t += 5 * MIN
  await resume(h, A)
  clock.t += 30 * MIN
  const l = await phoneAsks(h, p)
  const an = await answer(h, p, id, 1)
  const mine = l.body.asks.filter(a => a.ask_id === id)
  assert.equal(mine.length, 1, JSON.stringify(l.body))
  assert.equal(mine[0].status, 'open')
  assert.equal(an.status, 200, JSON.stringify(an.body))
}))

test('B3 11.3 answered before the resume, not yet consumed: the resumed tab can read and consume it', () => withHub(async h => {
  const { p, A, id } = await incident(h)
  assert.equal((await answer(h, p, id, 0)).status, 200)
  const pa = await poll(h, A)
  assert.equal(pa.body.pointers.length, 1, JSON.stringify(pa.body))
  await ack(h, A, pa.body.pointers[0].msg_id, true)
  const B = await resume(h, A)
  const g = await askGet(h, B, id)
  const cb = await askConsume(h, B, id)
  assert.equal(g.body.status, 'answered', JSON.stringify(g.body))
  assert.equal(cb.status, 200, JSON.stringify(cb.body))
}))

test('B3 11.4 answered and notified to the old tab before the resume: the resumed tab is woken once', () => withHub(async h => {
  const { p, A, id } = await incident(h)
  assert.equal((await answer(h, p, id, 0)).status, 200)
  const pa = await poll(h, A)
  assert.equal(pa.body.pointers.length, 1, JSON.stringify(pa.body))
  await ack(h, A, pa.body.pointers[0].msg_id, true)
  const B = await resume(h, A)
  const p1 = await poll(h, B)
  assert.equal(p1.body.pointers.length, 1, JSON.stringify(p1.body))
  assert.equal(p1.body.pointers[0].from, 'phone/mobile')
  await ack(h, B, p1.body.pointers[0].msg_id, true)
  const p2 = await poll(h, B)
  assert.deepEqual(ptrIds(p2), [])
}))

test('B3 11.5 an unrelated live tab with the same name never gets the answer', () => withHub(async h => {
  const { p, A, id } = await incident(h)
  const U = await tabU(h)
  const B = await resume(h, A)
  await answer(h, p, id, 0)
  const pu = await poll(h, U)
  const pb = await poll(h, B)
  const gu = await askGet(h, U, id)
  assert.deepEqual(ptrIds(pu), [])
  assert.equal(pb.body.pointers.length, 1, JSON.stringify(pb.body))
  assert.equal(gu.status, 404, JSON.stringify(gu.body))
}))

test('B3 11.6 a failed succession (wrong resume_token) takes nothing: the answer still goes to the old tab', () => withHub(async h => {
  const { p, A, id } = await incident(h)
  // B1 wire: previous_session_id. The refused claimant must not displace the live holder A, so it registers as a sharing tab
  // (share_name: true); without it B1 answers 409 name_taken for the live name (plan row says only "takes nothing").
  const X = await reg(h, 'pc', 'AgentMesh6', SID_B, { conversation_id: A.conversation_id, resume_token: 'wrong-token-0000', previous_session_id: SID_A, local_address: PIPE_B, share_name: true })
  await answer(h, p, id, 0)
  const pa = await poll(h, A)
  const px = await poll(h, X)
  assert.notEqual(X.conversation_id, A.conversation_id)
  assert.equal(pa.body.pointers.length, 1, JSON.stringify(pa))
  assert.deepEqual(ptrIds(px), [])
  assert.equal((await askConsume(h, A, id)).status, 200)
}))

test('B3 11.8 the old tab unregisters before the resume: its ask stays open and the answer wakes the resumed tab', () => withHub(async (h, clock) => {
  const p = await phone(h), A = await tabA(h)
  const id = (await postAsk(h, A)).body.ask_id
  assert.equal((await h.call('pc', 'POST', '/v1/unregister', { session: 'AgentMesh6' }, A.headers)).status, 200)
  clock.t += 2 * H
  const l = await phoneAsks(h, p)
  const B = await resume(h, A)
  const an = await answer(h, p, id, 0)
  const pb = await poll(h, B)
  const g = await askGet(h, B, id)
  const listed = l.body.asks.find(a => a.ask_id === id)
  assert.ok(listed, JSON.stringify(l.body))
  assert.equal(listed.status, 'open')
  assert.equal(an.status, 200, JSON.stringify(an.body))
  assert.equal(pb.body.pointers.length, 1, JSON.stringify(pb.body))
  assert.equal(pb.body.pointers[0].from, 'phone/mobile')
  assert.equal(g.body.status, 'answered', JSON.stringify(g.body))
}))
