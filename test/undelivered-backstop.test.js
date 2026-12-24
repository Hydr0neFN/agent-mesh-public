// Back-stop for `undelivered` (hub/delivery.js reoffer, hub/meshd.js reofferUndelivered): a message whose postman runs
// are used up goes back to queued when its recipient registers, sends a heartbeat or starts a postman poll again;
// at most 3 times per message, at least 30 s apart, never expired, never for another session's message.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { startHub } from './helpers.js'
import { reoffer, MAX_REOFFERS, REOFFER_MIN_GAP_MS, advance, MAX_NOTIFY_RUNS } from '../hub/delivery.js'

const NODES = { pc: { trust: 'ask-human' }, mac: { trust: 'read-only' } }
const SEC = 1000
const DAY = 24 * 3600_000
const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })

async function setup() {
  const clock = { t: Date.parse('2026-10-23T10:00:00Z') }
  const h = await startHub({ nodes: NODES, now: () => clock.t })
  const reg = async (node, session) => {
    const r = await h.call(node, 'POST', '/v1/register', { session, session_id: `sid-${node}-${session}` })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    return r.body
  }
  const dev = await reg('pc', 'dev')
  const other = await reg('pc', 'other')
  const src = await reg('mac', 'src')
  const send = async (to = 'pc/dev') => (await h.call('mac', 'POST', '/v1/send', { to, text: 'x', from_session: 'src' }, hdr(src))).body.msg_id
  const receipt = id => h.call('mac', 'GET', `/v1/status?session=src&msg_id=${id}`, undefined, hdr(src)).then(r => r.body)
  const poll = (s = 'dev', r = dev) => h.call('pc', 'GET', `/v1/pointers?session=${s}&wait=0`, undefined, hdr(r)).then(x => x.body.pointers)
  const ack = (id, ok, s = 'dev', r = dev) => h.call('pc', 'POST', '/v1/pointers/ack', { session: s, msg_id: id, kind: 'message', ok }, hdr(r))
  const heartbeat = (s = 'dev', r = dev) => h.call('pc', 'POST', '/v1/activity', { session: s, events: [] }, hdr(r))
  // four failed postman runs; with wait the clock passes the backoff and a pointer must be due each time
  const failRuns = async (id, { wait = true, r = dev } = {}) => {
    for (let i = 0; i < MAX_NOTIFY_RUNS; i++) {
      if (wait) { clock.t += 130 * SEC; assert.ok((await poll('dev', r)).some(p => p.msg_id === id), `run ${i + 1}: a pointer is due`) }
      assert.equal((await ack(id, false, 'dev', r)).status, 200)
    }
  }
  const audit = () => (fs.existsSync(path.join(h.dataDir, 'audit.jsonl')) ? fs.readFileSync(path.join(h.dataDir, 'audit.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []).filter(e => e.action === 'msg.reoffer')
  return { clock, h, dev, other, src, send, receipt, poll, ack, heartbeat, failRuns, audit }
}

test('reoffer(): pure rules', () => {
  const base = { state: 'undelivered', expires_at: 1e12, notify_count: 4, last_run: { at: 1, outcome: 'failed' } }
  assert.deepEqual(reoffer(base, 1000), { state: 'queued', notify_count: 0, failed_runs: 0, retry_at: 0, reoffers: 1, reoffered_at: 1000 })
  assert.equal(reoffer({ ...base, state: 'queued' }, 1000), null)
  assert.equal(reoffer({ ...base, last_run: { at: 1, outcome: 'no_address' } }, 1000).state, 'queued', 'no_address counts like failed')
  assert.equal(reoffer({ ...base, last_run: { at: 1, outcome: 'ok' } }, 1000), null, 'woken but unread: not re-woken')
  assert.equal(reoffer({ ...base, last_run: undefined }, 1000), null, 'no run on record')
  assert.equal(reoffer({ ...base, state: 'read' }, 1000), null)
  assert.equal(reoffer({ ...base, expires_at: 1000 }, 1000), null, 'expired')
  assert.equal(reoffer({ ...base, reoffers: MAX_REOFFERS }, 1000), null, 'cap')
  assert.equal(reoffer({ ...base, reoffers: 1, reoffered_at: 1000 }, 1000 + REOFFER_MIN_GAP_MS - 1), null, 'gap')
  assert.equal(reoffer({ ...base, reoffers: 1, reoffered_at: 1000 }, 1000 + REOFFER_MIN_GAP_MS).reoffers, 2)
  // a re-offered message that runs out again does not tell its sender a second time
  const again = { state: 'queued', notify_count: MAX_NOTIFY_RUNS, from_session: 'src', sender_told: true }
  assert.equal(advance(again, 5).sender_told, true)
  assert.equal(advance({ ...again, sender_told: false }, 5).sender_told, false)
})

test('undelivered after 4 failed runs; a heartbeat re-offers it: queued, notify_count 0, last_run kept, a pointer is due, audited; ack read -> read', async () => {
  const x = await setup()
  try {
    const id = await x.send()
    await x.failRuns(id)
    const u = await x.receipt(id)
    assert.deepEqual([u.state, u.notify_count, u.last_run.outcome], ['undelivered', 4, 'failed'])

    assert.equal((await x.heartbeat()).status, 200)
    const q = await x.receipt(id)
    assert.deepEqual([q.state, q.notify_count, q.last_run.outcome], ['queued', 0, 'failed'])
    const ptr = await x.poll()
    assert.deepEqual(ptr.map(p => [p.msg_id, p.kind, p.attempt]), [[id, 'message', 1]], 'a pointer is due at once')

    const a = x.audit()
    assert.equal(a.length, 1)
    assert.deepEqual([a[0].who, a[0].target], ['hub', id])
    assert.match(a[0].result, /^1\/3 to pc\/dev/)

    assert.equal((await x.ack(id, true)).body.state, 'notified')
    const read = await x.h.call('pc', 'POST', '/v1/read', { session: 'dev', msg_id: id }, hdr(x.dev))
    assert.equal(read.status, 200, JSON.stringify(read.body))
    await new Promise(r => setImmediate(r))
    assert.equal((await x.receipt(id)).state, 'read')
  } finally { await x.h.stop() }
})

test('a presence-only poll (accept=0) does not re-offer; a normal poll start does, and answers at once', async () => {
  const x = await setup()
  try {
    const id = await x.send()
    await x.failRuns(id)
    const presence = await x.h.call('pc', 'GET', '/v1/pointers?session=dev&wait=0&accept=0', undefined, hdr(x.dev))
    assert.deepEqual(presence.body.pointers, [])
    assert.equal((await x.receipt(id)).state, 'undelivered', 'accept=0 does not re-offer')
    const r = await x.h.call('pc', 'GET', '/v1/pointers?session=dev&wait=5', undefined, hdr(x.dev))
    assert.deepEqual(r.body.pointers.map(p => p.msg_id), [id])
    assert.equal((await x.receipt(id)).state, 'queued')
  } finally { await x.h.stop() }
})

test('register and postman poll start also re-offer', async () => {
  const x = await setup()
  try {
    const id = await x.send()
    await x.failRuns(id)
    x.clock.t += 31 * SEC
    const again = await x.h.call('pc', 'POST', '/v1/register', { session: 'dev', session_id: 'sid-pc-dev' }, hdr(x.dev))
    assert.equal(again.status, 200, JSON.stringify(again.body))
    assert.equal((await x.receipt(id)).state, 'queued', 'register')
    await x.failRuns(id, { wait: false, r: again.body })
    assert.equal((await x.receipt(id)).state, 'undelivered')
    x.clock.t += 31 * SEC
    assert.deepEqual((await x.poll('dev', again.body)).map(p => p.msg_id), [id], 'poll start')
    assert.equal(x.audit().length, 2)
  } finally { await x.h.stop() }
})

test('after 3 re-offers the message stays undelivered', async () => {
  const x = await setup()
  try {
    const id = await x.send()
    await x.failRuns(id)
    for (let n = 1; n <= MAX_REOFFERS; n++) {
      x.clock.t += 31 * SEC
      await x.heartbeat()
      assert.equal((await x.receipt(id)).state, 'queued', `re-offer ${n}`)
      await x.failRuns(id, { wait: false })
      assert.equal((await x.receipt(id)).state, 'undelivered')
    }
    x.clock.t += 31 * SEC
    await x.heartbeat()
    await x.poll()
    const rc = await x.receipt(id)
    assert.deepEqual([rc.state, rc.notify_count], ['undelivered', 4], 'no 4th re-offer')
    assert.equal(x.audit().length, MAX_REOFFERS)
  } finally { await x.h.stop() }
})

test('two heartbeats within 30 s re-offer once: the gap between two re-offers of one message is 30 s', async () => {
  const x = await setup()
  try {
    const id = await x.send()
    await x.failRuns(id)
    await x.heartbeat()
    await x.heartbeat()
    assert.equal(x.audit().length, 1, 'a burst of heartbeats re-offers a message once')
    await x.failRuns(id, { wait: false })          // used up again at once
    assert.equal((await x.receipt(id)).state, 'undelivered')
    x.clock.t += 29 * SEC
    await x.heartbeat()
    assert.equal((await x.receipt(id)).state, 'undelivered', '29 s after the last re-offer')
    x.clock.t += 2 * SEC
    await x.heartbeat()
    assert.equal((await x.receipt(id)).state, 'queued', '31 s after')
    assert.equal(x.audit().length, 2)
  } finally { await x.h.stop() }
})

test('an expired message is not re-offered', async () => {
  const x = await setup()
  try {
    const id = await x.send()
    await x.failRuns(id)
    x.clock.t += 8 * DAY
    await x.heartbeat()
    assert.equal((await x.receipt(id)).state, 'expired')
    assert.equal(x.audit().length, 0)
  } finally { await x.h.stop() }
})

test('a message to ANOTHER session is untouched by this session\'s events', async () => {
  const x = await setup()
  try {
    const mine = await x.send('pc/dev')
    const theirs = await x.send('pc/other')
    await x.failRuns(mine)
    for (let i = 0; i < MAX_NOTIFY_RUNS; i++) assert.equal((await x.ack(theirs, false, 'other', x.other)).status, 200)
    assert.equal((await x.receipt(theirs)).state, 'undelivered')
    x.clock.t += 31 * SEC
    await x.heartbeat('dev', x.dev)
    assert.equal((await x.receipt(mine)).state, 'queued')
    const t = await x.receipt(theirs)
    assert.deepEqual([t.state, t.notify_count], ['undelivered', 4], 'untouched')
    assert.deepEqual(x.audit().map(e => e.target), [mine])
  } finally { await x.h.stop() }
})

test('a recipient that is out of usage is not re-offered; the next event after the reset is', async () => {
  const x = await setup()
  try {
    const id = await x.send()
    await x.failRuns(id)
    const resets = x.clock.t + 3600_000
    const hb = await x.h.call('pc', 'POST', '/v1/activity', { session: 'dev', events: [], status: 'limited', limit_resets_at: resets }, hdr(x.dev))
    assert.equal(hb.status, 200)
    assert.equal((await x.receipt(id)).state, 'undelivered', 'limited')
    x.clock.t = resets + 10 * 60_000
    await x.heartbeat()
    assert.equal((await x.receipt(id)).state, 'queued', 'after the reset')
  } finally { await x.h.stop() }
})

test('the sender is not told a second time: sender_told stays', async () => {
  const x = await setup()
  try {
    const id = await x.send()
    await x.failRuns(id)
    const ptr = (await x.h.call('mac', 'GET', '/v1/pointers?session=src&wait=0', undefined, hdr(x.src))).body.pointers
    assert.deepEqual(ptr.map(p => [p.kind, p.msg_id]), [['undelivered', id]])
    await x.h.call('mac', 'POST', '/v1/pointers/ack', { session: 'src', msg_id: id, kind: 'undelivered', ok: true }, hdr(x.src))
    x.clock.t += 31 * SEC
    await x.heartbeat()
    await x.failRuns(id, { wait: false })
    assert.equal((await x.receipt(id)).state, 'undelivered')
    const again = (await x.h.call('mac', 'GET', '/v1/pointers?session=src&wait=0', undefined, hdr(x.src))).body.pointers
    assert.deepEqual(again, [], 'no second undelivered notice')
  } finally { await x.h.stop() }
})

test('a message that went undelivered after a successful run (notified, unread) is not re-offered', async () => {
  const x = await setup()
  try {
    const id = await x.send()
    assert.ok((await x.poll()).some(p => p.msg_id === id))
    assert.equal((await x.ack(id, true)).body.state, 'notified')
    for (let i = 1; i < MAX_NOTIFY_RUNS; i++) {
      x.clock.t += 6 * 60_000
      assert.ok((await x.poll()).some(p => p.msg_id === id), `re-notify ${i}`)
      assert.equal((await x.ack(id, true)).status, 200)
    }
    x.clock.t += 6 * 60_000
    assert.equal((await x.receipt(id)).state, 'undelivered')
    await x.heartbeat()
    x.clock.t += 31 * SEC
    await x.heartbeat()
    assert.deepEqual(await x.poll(), [])
    const rc = await x.receipt(id)
    assert.deepEqual([rc.state, rc.last_run.outcome], ['undelivered', 'ok'])
    assert.equal(x.audit().length, 0)
  } finally { await x.h.stop() }
})

test('a message that was woken successfully once is never re-offered, even when the later re-notify runs failed', async () => {
  const x = await setup()
  try {
    const id = await x.send()
    const run = async ok => {
      x.clock.t += 4000 * SEC
      assert.ok((await x.poll()).some(p => p.msg_id === id), 'a pointer is due')
      assert.equal((await x.ack(id, ok)).status, 200)
    }
    await run(true)
    await run(false); await run(false); await run(false)
    x.clock.t += 100_000 * SEC
    await x.poll('dev', x.dev)
    const rc = await x.receipt(id)
    assert.deepEqual([rc.state, rc.last_run.outcome], ['undelivered', 'failed'])
    await x.heartbeat()
    assert.equal((await x.receipt(id)).state, 'undelivered', 'not re-queued')
    assert.equal(x.audit().length, 0)
  } finally { await x.h.stop() }
})

test('the sender is told once even when the recipient\'s heartbeat re-offers before the sender\'s ack arrives', async () => {
  const x = await setup()
  try {
    const id = await x.send()
    await x.failRuns(id)
    const spoll = () => x.h.call('mac', 'GET', '/v1/pointers?session=src&wait=0', undefined, hdr(x.src)).then(r => r.body.pointers)
    assert.deepEqual((await spoll()).map(p => p.kind), ['undelivered'])
    await x.heartbeat()                                   // re-offered: queued again, before the sender's ack
    assert.equal((await x.receipt(id)).state, 'queued')
    const sack = await x.h.call('mac', 'POST', '/v1/pointers/ack', { session: 'src', msg_id: id, kind: 'undelivered', ok: true }, hdr(x.src))
    assert.equal(sack.status, 200)
    await x.failRuns(id, { wait: false })
    assert.equal((await x.receipt(id)).state, 'undelivered')
    x.clock.t += 200 * SEC
    assert.deepEqual(await spoll(), [], 'not told a second time')
  } finally { await x.h.stop() }
})
