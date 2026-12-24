// Long sessions: tool / error / ctx events must not push user + assistant text out of the ring, and the phone can page
// back through the ring with ?before=<seq>.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startHub } from './helpers.js'
import { createActivityStore, MAX_TEXT_EVENTS, MAX_OTHER_EVENTS, MAX_ACTIVITY_EVENTS } from '../hub/activity.js'

const t = Date.now()
const text = (n, k = 'assistant') => ({ id: `t${n}`, t, k, text: `text ${n}` })
const tool = n => ({ id: `w${n}`, t, k: 'tool', name: 'Bash', arg: `cmd ${n}` })

test('caps: the text cap is at least 2000 and the whole ring is bounded', () => {
  assert.ok(MAX_TEXT_EVENTS >= 2000)
  assert.equal(MAX_ACTIVITY_EVENTS, MAX_TEXT_EVENTS + MAX_OTHER_EVENTS)
})

test('eviction: a flood of tool and error events keeps every user/assistant text event', () => {
  const store = createActivityStore()
  for (let i = 0; i < 1500; i++) store.push('pc/dev', [text(i, i % 3 ? 'assistant' : 'user')])
  for (let i = 0; i < 5000; i++) store.push('pc/dev', [i % 7 ? tool(i) : { id: `x${i}`, t, k: 'error', name: 'Bash', text: 'boom' }])
  const evs = store.list('pc/dev', 0, 10_000).events
  assert.equal(evs.filter(e => e.k === 'user' || e.k === 'assistant').length, 1500, 'no text lost')
  assert.ok(evs.filter(e => e.k === 'tool' || e.k === 'error').length <= MAX_ACTIVITY_EVENTS - 1500, 'the ring stays within its total cap')
  assert.ok(evs.length <= MAX_ACTIVITY_EVENTS)
  const seqs = evs.map(e => e.seq)
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), 'still ordered by seq')
  assert.equal(store.meta('pc/dev').last_text, 'text 1499')
})

test('eviction: more text than the text cap drops the oldest text, never the newest', () => {
  const store = createActivityStore({ maxEvents: 50 })
  for (let i = 0; i < 100; i++) store.push('pc/dev', [text(i)])
  store.push('pc/dev', Array.from({ length: 30 }, (_, i) => tool(i)))
  const evs = store.list('pc/dev', 0, 1000).events
  assert.equal(evs.length, 50)
  const texts = evs.filter(e => e.k === 'assistant')
  assert.equal(texts[texts.length - 1].text, 'text 99')
  assert.ok(evs.some(e => e.k === 'tool'), 'tools keep a floor')
  // an evicted id can be pushed again (it is not remembered as stored)
  assert.equal(store.push('pc/dev', [text(0)]).length, 1)
})

test('eviction: subagent rings stay plain FIFO', () => {
  const store = createActivityStore()
  for (let i = 0; i < 150; i++) store.push('pc/dev#s:abc', [i === 0 ? text(0) : tool(i)])
  const evs = store.list('pc/dev#s:abc', 0, 1000).events
  assert.equal(evs.length, 100)
  assert.ok(!evs.some(e => e.k === 'assistant'), 'oldest dropped first, whatever the kind')
})

test('list: before pages back, has_more tells when the ring holds older events', () => {
  const store = createActivityStore()
  for (let i = 1; i <= 25; i++) store.push('pc/dev', [text(i)])
  const newest = store.list('pc/dev', 0, 10)
  assert.equal(newest.events.length, 10)
  assert.equal(newest.has_more, true)
  assert.equal(newest.oldest_seq, 1)
  const mid = store.list('pc/dev', 0, 10, newest.events[0].seq)
  assert.deepEqual(mid.events.map(e => e.seq), [6, 7, 8, 9, 10, 11, 12, 13, 14, 15])
  assert.equal(mid.has_more, true)
  const last = store.list('pc/dev', 0, 10, 6)
  assert.deepEqual(last.events.map(e => e.seq), [1, 2, 3, 4, 5])
  assert.equal(last.has_more, false)
  assert.equal(store.list('pc/dev', 0, 100).has_more, false, 'everything fits: nothing older')
  assert.equal(store.list('nobody/x', 0, 10, 5).has_more, false)
})

test('GET /v1/chat/activity: before pages older events; the first page says has_more; status carries oldest_seq', async () => {
  const h = await startHub({ nodes: { phone: { trust: 'auto' }, pc: { trust: 'ask-human' } } })
  try {
    const reg = async (node, session, extra = {}) => {
      const r = await h.call(node, 'POST', '/v1/register', { session, session_id: `sid-${node}-${session}`, ...extra })
      assert.equal(r.status, 200)
      return { headers: { 'x-mesh-token': r.body.token, 'x-mesh-session-id': r.body.session_id } }
    }
    const dev = await reg('pc', 'dev')
    const p = await reg('phone', 'mobile', { chat: true, poll_wait_s: 0 })
    for (let b = 0; b < 3; b++) {
      const events = Array.from({ length: 100 }, (_, i) => text(b * 100 + i))
      assert.equal((await h.call('pc', 'POST', '/v1/activity', { session: 'dev', events }, dev.headers)).status, 200)
    }
    const get = qs => h.call('phone', 'GET', `/v1/chat/activity?session=mobile&peer=pc%2Fdev${qs}`, undefined, p.headers)
    const first = (await get('&limit=100')).body
    assert.equal(first.events.length, 100)
    assert.equal(first.has_more, true)
    assert.equal(first.oldest_seq, 1)
    const second = (await get(`&limit=100&before=${first.events[0].seq}`)).body
    assert.equal(second.events.length, 100)
    assert.equal(second.events[second.events.length - 1].seq, first.events[0].seq - 1)
    assert.equal(second.has_more, true)
    const third = (await get(`&limit=100&before=${second.events[0].seq}`)).body
    assert.equal(third.events.length, 100)
    assert.equal(third.events[0].seq, 1)
    assert.equal(third.has_more, false)
    assert.equal((await get('&before=abc')).body.events.length, 200, 'a bad before is ignored')
  } finally { await h.stop() }
})

test('page: the thread view has a Load older control that pages back with before=', async () => {
  const { chatPage, chatAppJs } = await import('../hub/chat.js')
  const js = chatAppJs()
  new Function(js)      // the page script still parses
  assert.match(js, /data-loadold/)
  assert.match(js, /&before=' \+ low/)
  assert.match(js, /activity\.length > 3000/)
  assert.match(chatPage(), /class="loadold"|\.loadold\{/)
})

// ---- the first load of a session feed: a busy session's newest events are nearly all tool calls ----

// 70 texts (odd seqs 1..139) between tool calls, then 120 tool calls, one text (261) and 9 tool calls (..270)
async function busyHub() {
  const h = await startHub({ nodes: { phone: { trust: 'auto' }, pc: { trust: 'ask-human' } }, sseHeartbeatMs: 50 })
  const reg = async (node, session, extra = {}) => {
    const r = await h.call(node, 'POST', '/v1/register', { session, session_id: `sid-${node}-${session}`, ...extra })
    assert.equal(r.status, 200)
    return { headers: { 'x-mesh-token': r.body.token, 'x-mesh-session-id': r.body.session_id } }
  }
  const dev = await reg('pc', 'dev')
  const p = await reg('phone', 'mobile', { chat: true, poll_wait_s: 0 })
  const all = [
    ...Array.from({ length: 70 }, (_, i) => [text(i, i % 2 ? 'assistant' : 'user'), tool(i)]).flat(),
    ...Array.from({ length: 120 }, (_, i) => tool(100 + i)), text(200), ...Array.from({ length: 9 }, (_, i) => tool(300 + i)),
  ]
  for (let i = 0; i < all.length; i += 90) assert.equal((await h.call('pc', 'POST', '/v1/activity', { session: 'dev', events: all.slice(i, i + 90) }, dev.headers)).status, 200)
  const get = async qs => (await h.call('phone', 'GET', `/v1/chat/activity?session=mobile&peer=pc%2Fdev${qs}`, undefined, p.headers)).body
  return { h, p, get }
}
// the frames of one stream up to the first "agents" frame: [{ event, id, data }]
async function firstFrames(h, p, headers = {}) {
  const ac = new AbortController()
  const res = await fetch(`${h.phoneUrl}/v1/chat/stream?session=mobile&peer=pc%2Fdev`, { headers: { ...p.headers, ...headers }, signal: ac.signal })
  const reader = res.body.getReader(), dec = new TextDecoder()
  let buf = ''
  while (!/event: agents\ndata: .*\n\n/.test(buf)) {
    const r = await reader.read()
    assert.ok(!r.done, 'the stream stays open')
    buf += dec.decode(r.value, { stream: true })
  }
  ac.abort()
  return buf.split('\n\n').filter(f => /^event: /m.test(f)).map(f => ({ event: /^event: (.*)$/m.exec(f)[1], id: /^id: (.*)$/m.exec(f)?.[1], data: JSON.parse(/^data: (.*)$/m.exec(f)[1]) }))
}
const textSeqs = evs => evs.filter(e => e.k === 'user' || e.k === 'assistant').map(e => e.seq)
const odd = (a, b) => Array.from({ length: (b - a) / 2 + 1 }, (_, i) => a + 2 * i)
const seqs = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i)
const ids = evs => evs.map(e => e.seq)

test('GET first load: events as for an old page, older text up to 60 beside them, full_from', async () => {
  const { h, get } = await busyHub()
  try {
    const r = await get('')      // 200 events (71..270) hold 36 texts already: 24 more
    const named = await get('&limit=200')      // the plain newest window, what an old page reads
    assert.deepEqual(r.events, named.events)
    assert.deepEqual(ids(r.events), seqs(71, 270))
    assert.deepEqual(ids(r.older), odd(23, 69))
    assert.equal(textSeqs([...r.older, ...r.events]).length, 60)
    assert.deepEqual([r.full_from, r.has_more], [71, true])
    assert.deepEqual(['older' in named, 'full_from' in named], [false, false], 'a named limit is kept')
  } finally { await h.stop() }
})

test('GET: paging, polling and subagent feeds are as before (no older text, no full_from)', async () => {
  const { h, get } = await busyHub()
  try {
    const older = await get('&limit=100&before=171')
    assert.deepEqual(ids(older.events), seqs(71, 170))
    const poll = await get('&since=260')
    assert.deepEqual(ids(poll.events), seqs(261, 270))
    const sub = await get('&agent=abc')
    assert.deepEqual(sub.events, [])
    for (const r of [older, poll, sub]) assert.deepEqual(['older' in r, 'full_from' in r], [false, false])
    const lost = await get('&since=9999')      // the reset reply is a first load
    assert.deepEqual([lost.reset, lost.full_from, textSeqs([...lost.older, ...lost.events]).length], [true, 71, 60])
  } finally { await h.stop() }
})

test('stream first load: the activity frames of an old page, one "older" frame without id, the status', async () => {
  const { h, p } = await busyHub()
  try {
    const f = await firstFrames(h, p)
    const act = f.filter(x => x.event === 'activity')
    assert.deepEqual(act.map(x => x.data.seq), seqs(171, 270), 'the newest 100, nothing else')
    assert.deepEqual(act.map(x => Number(x.id)), seqs(171, 270))
    assert.deepEqual(f.map(x => x.event).slice(act.length), ['older', 'status', 'agents'])
    const older = f[act.length]
    assert.equal(older.id, undefined, 'it does not move Last-Event-ID')
    assert.deepEqual([older.data.peer, older.data.full_from], ['pc/dev', 171])
    assert.deepEqual(ids(older.data.events), odd(23, 139))
    assert.equal('full_from' in f[act.length + 1].data, false)
    const resumed = await firstFrames(h, p, { 'last-event-id': '260' })
    assert.deepEqual(resumed.map(x => x.event), [...Array(10).fill('activity'), 'status', 'agents'])
  } finally { await h.stop() }
})

test('stream: a reader whose position the hub does not know is reset before the first load', async () => {
  const { h, p } = await busyHub()
  try {
    const f = await firstFrames(h, p, { 'last-event-id': '9999' })
    assert.deepEqual(f.map(x => x.event), ['reset', ...Array(100).fill('activity'), 'older', 'status', 'agents'])
    assert.equal(f.find(x => x.event === 'older').data.full_from, 171)
  } finally { await h.stop() }
})
