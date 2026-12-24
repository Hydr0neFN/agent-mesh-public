// ask_withdraw with a reason (hub side): POST /v1/asks/withdraw { reason, answer } stores withdraw_reason / withdraw_answer,
// the session view and the phone list show them, a withdrawn-in-terminal ask is listed as "answered" (never badge),
// parked waits and the SSE "ask" event carry them. docs/MOBILE.md "Asks".
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startHub } from './helpers.js'

const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' } }
const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })
async function reg(h, node, session, session_id, extra = {}) {
  const r = await h.call(node, 'POST', '/v1/register', { session, session_id, ...extra })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return { ...r.body, name: session, headers: hdr(r.body) }
}
const post = (h, s, key, extra = {}) => h.call('pc', 'POST', '/v1/asks', { session: s.name, question: `Question ${key}?`, dedupe_key: key, options: ['a', 'b'], ...extra }, s.headers)
const withdraw = (h, s, ask_id, extra = {}) => h.call('pc', 'POST', '/v1/asks/withdraw', { session: s.name, ask_id, ...extra }, s.headers)
const get = (h, s, id) => h.call('pc', 'GET', `/v1/asks/get?session=${s.name}&ask_id=${id}`, undefined, s.headers)
const phoneAsks = (h, p) => h.call('phone', 'GET', '/v1/chat/asks?session=mobile', undefined, p.headers)

async function withHub(fn) {
  const h = await startHub({ nodes: NODES })
  try {
    const phone = await reg(h, 'phone', 'mobile', 'sid-phone', { chat: true, poll_wait_s: 0 })
    const dev = await reg(h, 'pc', 'dev', 'sid-pc-dev')
    await fn({ h, phone, dev })
  } finally { await h.stop() }
}
async function posted(h, s, key, extra) {
  const r = await post(h, s, key, extra)
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body.ask_id
}

test('withdraw answered_in_terminal: 200, and the session sees withdrawn + reason + answer', () => withHub(async ({ h, dev }) => {
  const id = await posted(h, dev, 't1')
  const w = await withdraw(h, dev, id, { reason: 'answered_in_terminal', answer: 'use option b' })
  assert.equal(w.status, 200, JSON.stringify(w.body))
  assert.equal(w.body.status, 'withdrawn')
  assert.equal(w.body.withdraw_reason, 'answered_in_terminal')
  assert.equal(w.body.withdraw_answer, 'use option b')
  const g = await get(h, dev, id)
  assert.equal(g.body.status, 'withdrawn')
  assert.equal(g.body.ask.withdraw_reason, 'answered_in_terminal')
  assert.equal(g.body.ask.withdraw_answer, 'use option b')
}))

test('the phone list shows an answered_in_terminal withdrawal as group answered, counts.answered +1, badge -1', () => withHub(async ({ h, phone, dev }) => {
  const id = await posted(h, dev, 't2', { blocking: true })
  const before = (await phoneAsks(h, phone)).body
  assert.ok(before.asks.find(a => a.ask_id === id && a.status === 'open'))
  assert.ok(before.counts.badge >= 1)
  await withdraw(h, dev, id, { reason: 'answered_in_terminal', answer: 'use option b' })
  const after = (await phoneAsks(h, phone)).body
  const a = after.asks.find(x => x.ask_id === id)
  assert.ok(a, JSON.stringify(after))
  assert.equal(a.group, 'answered')
  assert.equal(a.status, 'withdrawn')
  assert.equal(a.withdraw_reason, 'answered_in_terminal')
  assert.equal(a.withdraw_answer, 'use option b')
  assert.equal(after.counts.answered, before.counts.answered + 1)
  assert.equal(after.counts.badge, before.counts.badge - 1)
  assert.equal(after.counts.blocking, before.counts.blocking - 1)
}))

test('a plain withdraw stores no_longer_needed and is not in the phone list', () => withHub(async ({ h, phone, dev }) => {
  const id = await posted(h, dev, 't3')
  const w = await withdraw(h, dev, id)
  assert.equal(w.status, 200, JSON.stringify(w.body))
  assert.equal(w.body.status, 'withdrawn')
  assert.ok(!('withdraw_reason' in w.body), 'no reason named: none echoed')
  const g = await get(h, dev, id)
  assert.equal(g.body.ask.withdraw_reason, 'no_longer_needed')
  assert.equal(g.body.ask.withdraw_answer, null)
  assert.equal((await phoneAsks(h, phone)).body.asks.some(a => a.ask_id === id), false)
  // an explicit no_longer_needed is the same
  const id2 = await posted(h, dev, 't3b')
  assert.equal((await withdraw(h, dev, id2, { reason: 'no_longer_needed' })).status, 200)
  assert.equal((await phoneAsks(h, phone)).body.asks.some(a => a.ask_id === id2), false)
}))

test('bad reason, an answer over 200 characters, and an answer with no_longer_needed are 400; the ask stays open', () => withHub(async ({ h, dev }) => {
  const id = await posted(h, dev, 't4')
  const bad = await withdraw(h, dev, id, { reason: 'because' })
  assert.equal(bad.status, 400); assert.equal(bad.body.error, 'bad_reason')
  const long = await withdraw(h, dev, id, { reason: 'answered_in_terminal', answer: 'x'.repeat(201) })
  assert.equal(long.status, 400); assert.equal(long.body.error, 'bad_answer')
  const ok200 = await withdraw(h, dev, await posted(h, dev, 't4b'), { reason: 'answered_in_terminal', answer: 'x'.repeat(200) })
  assert.equal(ok200.status, 200, 'exactly 200 is fine')
  const wrongReason = await withdraw(h, dev, id, { reason: 'no_longer_needed', answer: 'b' })
  assert.equal(wrongReason.status, 400); assert.equal(wrongReason.body.error, 'bad_answer')
  const noReason = await withdraw(h, dev, id, { answer: 'b' })
  assert.equal(noReason.status, 400); assert.equal(noReason.body.error, 'bad_answer')
  assert.equal((await get(h, dev, id)).body.status, 'open')
}))

test('a parked ask wait returns withdrawn with the reason and the answer once the ask is withdrawn', () => withHub(async ({ h, dev }) => {
  const id = await posted(h, dev, 't5')
  const waiting = h.call('pc', 'GET', `/v1/asks/wait?session=dev&ask_id=${id}&timeout=20`, undefined, dev.headers)
  await new Promise(r => setTimeout(r, 150))
  assert.equal((await withdraw(h, dev, id, { reason: 'answered_in_terminal', answer: 'use option b' })).status, 200)
  const r = await waiting
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.equal(r.body.status, 'withdrawn')
  assert.equal(r.body.ask.withdraw_reason, 'answered_in_terminal')
  assert.equal(r.body.ask.withdraw_answer, 'use option b')
}))

test('a subagent ask is withdrawn by the same session and epoch; a later epoch of the name gets 409 stale_epoch', () => withHub(async ({ h, dev }) => {
  const id = await posted(h, dev, 't6', { from_agent: 'rev' })
  const w = await withdraw(h, dev, id, { reason: 'answered_in_terminal', answer: 'ship it' })
  assert.equal(w.status, 200, JSON.stringify(w.body))
  const g = await get(h, dev, id)
  assert.equal(g.body.ask.from_agent, 'rev')
  assert.equal(g.body.ask.withdraw_answer, 'ship it')

  const id2 = await posted(h, dev, 't6b', { from_agent: 'rev' })
  assert.equal((await h.call('pc', 'POST', '/v1/unregister', { session: 'dev' }, dev.headers)).status, 200)
  const other = await reg(h, 'pc', 'dev', 'sid-pc-dev-2')      // the name restarted: a new epoch
  const stale = await withdraw(h, other, id2, { reason: 'answered_in_terminal', answer: 'ship it' })
  assert.equal(stale.status, 409, JSON.stringify(stale.body))
  assert.equal(stale.body.error, 'stale_epoch')
  assert.equal((await get(h, other, id2)).body.status, 'open', 'an asker of another epoch changed nothing')
}))

test('the SSE ask event "withdrawn" carries withdraw_reason / withdraw_answer', () => withHub(async ({ h, phone, dev }) => {
  const id = await posted(h, dev, 't7')
  const ac = new AbortController()
  const res = await fetch(`${h.phoneUrl}/v1/chat/asks/stream?session=mobile`, { headers: phone.headers, signal: ac.signal })
  assert.equal(res.status, 200)
  const frames = []
  ;(async () => {
    const dec = new TextDecoder(); let buf = ''
    try { for await (const c of res.body) { buf += dec.decode(c, { stream: true }); let i; while ((i = buf.indexOf('\n\n')) >= 0) { frames.push(buf.slice(0, i)); buf = buf.slice(i + 2) } } } catch { /* aborted */ }
  })()
  try {
    const until = async fn => { const end = Date.now() + 3000; while (Date.now() < end) { const f = frames.find(fn); if (f) return f; await new Promise(r => setTimeout(r, 25)) } throw new Error(`no frame: ${JSON.stringify(frames)}`) }
    await until(f => f.includes('event: counts'))
    await withdraw(h, dev, id, { reason: 'answered_in_terminal', answer: 'use option b' })
    const f = await until(f => f.includes('event: ask') && f.includes('"withdrawn"'))
    const d = JSON.parse(/^data: (.*)$/m.exec(f)[1])
    assert.equal(d.event, 'withdrawn')
    assert.equal(d.ask.ask_id, id)
    assert.equal(d.ask.withdraw_reason, 'answered_in_terminal')
    assert.equal(d.ask.withdraw_answer, 'use option b')
    assert.equal(d.counts.answered, 1)
  } finally { ac.abort() }
}))

test('an answered ask cannot be withdrawn (409 already_answered); withdrawing twice keeps the first reason', () => withHub(async ({ h, phone, dev }) => {
  const id = await posted(h, dev, 't8')
  assert.equal((await h.call('phone', 'POST', '/v1/chat/asks/answer', { session: 'mobile', ask_id: id, option: 0 }, phone.headers)).status, 200)
  const late = await withdraw(h, dev, id, { reason: 'answered_in_terminal', answer: 'b' })
  assert.equal(late.status, 409, JSON.stringify(late.body))
  assert.equal(late.body.error, 'already_answered')

  const id2 = await posted(h, dev, 't8b')
  assert.equal((await withdraw(h, dev, id2, { reason: 'answered_in_terminal', answer: 'first' })).status, 200)
  const again = await withdraw(h, dev, id2, { reason: 'no_longer_needed' })
  assert.equal(again.status, 200, JSON.stringify(again.body))
  assert.equal(again.body.withdraw_reason, 'answered_in_terminal')
  assert.equal(again.body.withdraw_answer, 'first')
  const g = await get(h, dev, id2)
  assert.equal(g.body.ask.withdraw_reason, 'answered_in_terminal')
  assert.equal(g.body.ask.withdraw_answer, 'first')
}))
