// GET /v1/chat/asks?ask=<id> (a tapped push) also lists that one ask when it is withdrawn / expired / answered / consumed, so the phone can
// land on the asking session instead of an empty Inbox (docs/MOBILE.md "Notification tap"). Nothing else is added; the counts never change.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startHub } from './helpers.js'

const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' } }
const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })
async function reg(h, node, session, extra = {}) {
  const r = await h.call(node, 'POST', '/v1/register', { session, session_id: `sid-${node}-${session}`, ...extra })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return { ...r.body, headers: hdr(r.body) }
}
async function withHub(fn, opts) {
  const h = await startHub({ nodes: NODES, ...opts })
  try {
    const p = await reg(h, 'phone', 'mobile', { chat: true, poll_wait_s: 0 })
    const s = await reg(h, 'pc', 'dev')
    const post = (body = {}) => h.call('pc', 'POST', '/v1/asks', { session: 'dev', question: 'Which branch?', dedupe_key: 'k', options: ['main', 'next'], project: '/work/a', ...body }, s.headers).then(r => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body.ask_id })
    const note = text => h.call('pc', 'POST', '/v1/asks/info', { session: 'dev', text }, s.headers).then(r => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body.ask_id })
    const finish = (op, id) => h.call('pc', 'POST', `/v1/asks/${op}`, { session: 'dev', ask_id: id }, s.headers)
    const list = (ask = '') => h.call('phone', 'GET', `/v1/chat/asks?session=mobile${ask ? `&ask=${ask}` : ''}`, undefined, p.headers).then(r => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body })
    const answer = (id, body) => h.call('phone', 'POST', '/v1/chat/asks/answer', { session: 'mobile', ask_id: id, ...body }, p.headers)
    await fn({ h, p, s, post, note, finish, list, answer })
  } finally { await h.stop() }
}

test('hub: a withdrawn ask is listed only when named (?ask=), with status and from; the plain list and the counts do not change', async () => {
  await withHub(async x => {
    const live = await x.post({ dedupe_key: 'live', blocking: true })
    const gone = await x.post({ dedupe_key: 'gone', blocking: true })
    assert.equal((await x.finish('withdraw', gone)).status, 200)
    const plain = await x.list()
    assert.deepEqual(plain.asks.map(a => a.ask_id), [live], 'a withdrawn ask is not in the plain list')
    const named = await x.list(gone)
    assert.deepEqual(named.asks.map(a => a.ask_id), [live, gone])
    const w = named.asks.at(-1)
    assert.equal(w.status, 'withdrawn')
    assert.equal(w.from, 'pc/dev')
    assert.equal(w.kind, 'ask')
    assert.deepEqual(named.counts, plain.counts, 'the counts are unchanged')
    assert.equal(plain.counts.blocking, 1)
    assert.deepEqual((await x.list()).asks.map(a => a.ask_id), [live], 'and nothing sticks to the next plain list')
  })
})

test('hub: naming one ask lists that one only: not the other withdrawn asks', async () => {
  await withHub(async x => {
    const a = await x.post({ dedupe_key: 'a' }), b = await x.post({ dedupe_key: 'b' }), c = await x.post({ dedupe_key: 'c' })
    await x.finish('withdraw', a); await x.finish('withdraw', b)
    assert.deepEqual((await x.list(a)).asks.map(r => r.ask_id), [c, a])
    assert.deepEqual((await x.list(b)).asks.map(r => r.ask_id), [c, b])
    assert.deepEqual((await x.list()).asks.map(r => r.ask_id), [c])
  })
})

test('hub: an expired ask (the kept pool was full) and a cleared info note are listed when named; an unknown or malformed id adds nothing', async () => {
  await withHub(async x => {
    const ids = []
    for (const n of ['r1', 'r2']) {
      const r = await reg(x.h, 'pc', n)
      for (const k of ['a', 'b']) ids.push((await x.h.call('pc', 'POST', '/v1/asks', { session: n, question: `Q ${n}${k}?`, dedupe_key: `${n}${k}`, options: [], project: '/work/a' }, r.headers)).body.ask_id)
      assert.equal((await x.h.call('pc', 'POST', '/v1/unregister', { session: n, keep_asks: true }, r.headers)).status, 200)
    }
    const expired = ids[2]
    assert.ok(!(await x.list()).asks.some(a => a.ask_id === expired), 'the expired ask is not in the plain list')
    const got = (await x.list(expired)).asks.find(a => a.ask_id === expired)
    assert.equal(got?.status, 'expired')
    assert.equal(got.from, 'pc/r2')
    // an info note
    const n = await x.note('Tests passed')
    assert.equal((await x.h.call('phone', 'POST', '/v1/chat/asks/seen', { session: 'mobile', ask_ids: [n] }, x.p.headers)).status, 200)
    const plain = await x.list()
    assert.ok(!plain.asks.some(a => a.ask_id === n), 'a cleared note leaves the plain list')
    const note = (await x.list(n)).asks.find(a => a.ask_id === n)
    assert.equal(note?.kind, 'info')
    assert.notEqual(note.status, 'open')
    for (const bad of ['ask_unknown1234', '..%2Fx', 'a'.repeat(200)]) assert.deepEqual((await x.list(bad)).asks.map(a => a.ask_id), plain.asks.map(a => a.ask_id), bad)
  }, { config: { asks_max_open_per_node: 2 } })
})

test('hub: an answered ask that is still listed is not doubled when named', async () => {
  await withHub(async x => {
    const id = await x.post({ dedupe_key: 'ans', allow_free_text: true })
    assert.equal((await x.answer(id, { text: 'main' })).status, 200)
    const plain = await x.list()
    assert.deepEqual((await x.list(id)).asks.map(a => a.ask_id), plain.asks.map(a => a.ask_id))
    assert.equal(plain.asks.find(a => a.ask_id === id).status, 'answered')
  })
})
