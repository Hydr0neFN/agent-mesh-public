// Thread conversation scoping (Fix 1): a plain node/name thread whose live (or sole) record has a
// conversation_id shows only that conversation, so dropped older conversations of the same name do not leak in.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startHub } from './helpers.js'

const H = 3600_000, MIN = 60_000
const T0 = Date.parse('2026-12-06T00:00:00Z')
const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' } }
const SID_A = '11111111-1111-4111-8111-111111111111'
const SID_B = '22222222-2222-4222-8222-222222222222'
const SID_B2 = '33333333-3333-4333-8333-333333333333'

const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })

async function reg(h, node, session, session_id, extra = {}) {
  const r = await h.call(node, 'POST', '/v1/register', { session, session_id, conversation_id: null, ...extra })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return { ...r.body, name: session, headers: hdr(r.body) }
}

const phone = h => reg(h, 'phone', 'mobile', 'web-phone', { chat: true, poll_wait_s: 0 })
const phoneSend = (h, p, to, text) => h.call('phone', 'POST', '/v1/send', { to, text, from_session: 'mobile' }, p.headers)
const threads = (h, p) => h.call('phone', 'GET', '/v1/chat/threads?session=mobile', undefined, p.headers)
const thread = (h, p, peer) => h.call('phone', 'GET', `/v1/chat/thread?session=mobile&peer=${encodeURIComponent(peer)}`, undefined, p.headers)
const exp = async (h, p, peer) => {
  const res = await fetch(`${h.phoneUrl}/v1/chat/export?session=mobile&peer=${encodeURIComponent(peer)}`, { headers: p.headers })
  return { status: res.status, text: await res.text() }
}

test('plain node/name scopes to the live conversation and excludes dropped older conversations of the same name', async () => {
  const clock = { t: T0 }
  const h = await startHub({ nodes: NODES, now: () => clock.t })
  try {
    const p = await phone(h)
    const A = await reg(h, 'pc', 'Claude', SID_A, { started_at: T0 - H })
    assert.equal((await phoneSend(h, p, 'pc/Claude', 'old-conv-A')).status, 200)
    // A reads it (an unread one would follow the name to B, which is right: B receives it)
    const ptrsA = await h.call('pc', 'GET', '/v1/pointers?session=Claude&wait=0', undefined, A.headers)
    assert.equal((await h.call('pc', 'POST', '/v1/read', { session: 'Claude', msg_id: ptrsA.body.pointers[0].msg_id }, A.headers)).status, 200)
    // session A goes away and is replaced by an ordinary new conversation B under the same name
    assert.equal((await h.call('pc', 'POST', '/v1/unregister', { session: 'Claude' }, A.headers)).status, 200)
    clock.t += MIN
    const B = await reg(h, 'pc', 'Claude', SID_B, { new_conversation: true, started_at: clock.t })
    assert.notEqual(B.conversation_id, A.conversation_id)
    assert.equal((await phoneSend(h, p, 'pc/Claude', 'new-conv-B')).status, 200)

    const th = await thread(h, p, 'pc/Claude')
    assert.equal(th.status, 200)
    assert.deepEqual(th.body.entries.map(e => e.text), ['new-conv-B'])

    const ex = await exp(h, p, 'pc/Claude')
    assert.equal(ex.status, 200)
    assert.ok(ex.text.includes('new-conv-B'), ex.text)
    assert.ok(!ex.text.includes('old-conv-A'), ex.text)

    // @convA still returns conv A's entry (both thread and export)
    const thA = await thread(h, p, `pc/@${A.conversation_id}`)
    assert.equal(thA.status, 200)
    assert.deepEqual(thA.body.entries.map(e => e.text), ['old-conv-A'])
    const exA = await exp(h, p, `pc/@${A.conversation_id}`)
    assert.equal(exA.status, 200)
    assert.ok(exA.text.includes('old-conv-A'), exA.text)
    assert.ok(!exA.text.includes('new-conv-B'), exA.text)

    // single record resumed with the same conversation_id keeps its own history
    clock.t += MIN
    const B2 = await reg(h, 'pc', 'Claude', SID_B2, {
      conversation_id: B.conversation_id, resume_token: B.resume_token, previous_session_id: B.session_id, supersede: true,
    })
    assert.equal(B2.conversation_id, B.conversation_id)
    assert.equal((await phoneSend(h, p, 'pc/Claude', 'resumed-B')).status, 200)
    const thResumed = await thread(h, p, 'pc/Claude')
    assert.deepEqual(thResumed.body.entries.map(e => e.text), ['new-conv-B', 'resumed-B'])
    const exResumed = await exp(h, p, 'pc/Claude')
    assert.ok(exResumed.text.includes('new-conv-B') && exResumed.text.includes('resumed-B'))
    assert.ok(!exResumed.text.includes('old-conv-A'))
  } finally { await h.stop() }
})

test('TTL sweep drops conv A before conv B registers: plain node/name still shows only conv B', async () => {
  const clock = { t: T0 }
  const h = await startHub({ nodes: NODES, now: () => clock.t, ttl_seconds: 120 })
  try {
    const p = await phone(h)
    const A = await reg(h, 'pc', 'Claude', SID_A, { started_at: T0 })
    assert.equal((await phoneSend(h, p, 'pc/Claude', 'ttl-old-A')).status, 200)

    clock.t += 130_000
    h.hub.sweep()
    // keep phone session alive after sweep
    const p2 = await phone(h)
    const B = await reg(h, 'pc', 'Claude', SID_B, { started_at: clock.t })
    assert.notEqual(B.conversation_id, A.conversation_id)
    assert.equal((await phoneSend(h, p2, 'pc/Claude', 'ttl-new-B')).status, 200)

    const th = await thread(h, p2, 'pc/Claude')
    assert.deepEqual(th.body.entries.map(e => e.text), ['ttl-new-B'])
    const ex = await exp(h, p2, 'pc/Claude')
    assert.ok(ex.text.includes('ttl-new-B') && !ex.text.includes('ttl-old-A'))
  } finally { await h.stop() }
})

test('F1: message sent while A was offline and re-addressed to B shows in B thread, export, and threads list', async () => {
  const clock = { t: T0 }
  const h = await startHub({ nodes: NODES, now: () => clock.t })
  try {
    const p = await phone(h)
    const A = await reg(h, 'pc', 'Claude', SID_A, { started_at: T0 - H })
    assert.equal((await h.call('pc', 'POST', '/v1/unregister', { session: 'Claude' }, A.headers)).status, 200)
    assert.equal((await phoneSend(h, p, 'pc/Claude', 'sent-while-A-gone')).status, 200)

    clock.t += MIN
    const B = await reg(h, 'pc', 'Claude', SID_B, { new_conversation: true, started_at: clock.t })
    assert.notEqual(B.conversation_id, A.conversation_id)

    const ptrs = await h.call('pc', 'GET', '/v1/pointers?session=Claude&wait=0', undefined, B.headers)
    assert.equal(ptrs.body.pointers.length, 1)
    const rd = await h.call('pc', 'POST', '/v1/read', { session: 'Claude', msg_id: ptrs.body.pointers[0].msg_id }, B.headers)
    assert.equal(rd.body.message.text, 'sent-while-A-gone')

    const th = await thread(h, p, 'pc/Claude')
    assert.equal(th.status, 200)
    assert.deepEqual(th.body.entries.map(e => e.text), ['sent-while-A-gone'])

    const ex = await exp(h, p, 'pc/Claude')
    assert.equal(ex.status, 200)
    assert.ok(ex.text.includes('sent-while-A-gone'), ex.text)

    const list = await threads(h, p)
    assert.equal(list.status, 200)
    const bRow = list.body.threads.find(t => t.peer === 'pc/Claude')
    assert.ok(bRow && bRow.last_text === 'sent-while-A-gone', JSON.stringify(list.body.threads))
    assert.equal(list.body.threads.some(t => t.peer === `pc/@${A.conversation_id}`), false)
    assert.deepEqual((await thread(h, p, `pc/@${A.conversation_id}`)).body.entries, [])
  } finally { await h.stop() }
})

test('F2: unread from a dropped conversation stays on its @conv row and clears when opened without affecting B', async () => {
  const clock = { t: T0 }
  const h = await startHub({ nodes: NODES, now: () => clock.t })
  try {
    const p = await phone(h)
    const A = await reg(h, 'pc', 'Claude', SID_A, { started_at: T0 - H })
    assert.equal((await h.call('pc', 'POST', '/v1/send', { to: 'phone/mobile', text: 'from-A-unread', from_session: 'Claude' }, A.headers)).status, 200)
    assert.equal((await h.call('pc', 'POST', '/v1/unregister', { session: 'Claude' }, A.headers)).status, 200)

    clock.t += MIN
    const B = await reg(h, 'pc', 'Claude', SID_B, { new_conversation: true, started_at: clock.t })
    assert.notEqual(B.conversation_id, A.conversation_id)

    const oldPeer = `pc/@${A.conversation_id}`
    const list1 = await threads(h, p)
    const oldRow1 = list1.body.threads.find(t => t.peer === oldPeer)
    assert.deepEqual([oldRow1?.unread, oldRow1?.last_text], [1, 'from-A-unread'], JSON.stringify(list1.body.threads))
    assert.equal(list1.body.threads.find(t => t.peer === 'pc/Claude')?.unread ?? 0, 0)

    // Opening B's thread shows nothing and leaves the old conversation's unread intact
    assert.deepEqual((await thread(h, p, 'pc/Claude')).body.entries, [])
    const list2 = await threads(h, p)
    assert.equal(list2.body.threads.find(t => t.peer === oldPeer)?.unread, 1)

    // Opening the old conversation's @conv row shows its message and clears its unread
    const oldTh = await thread(h, p, oldPeer)
    assert.equal(oldTh.status, 200)
    assert.deepEqual(oldTh.body.entries.map(e => e.text), ['from-A-unread'])
    const list3 = await threads(h, p)
    assert.equal(list3.body.threads.find(t => t.peer === oldPeer)?.unread, 0)
    assert.deepEqual((await thread(h, p, 'pc/Claude')).body.entries, [])
  } finally { await h.stop() }
})
