// Hub delivery honesty: `notified` means handed to the inbox, not read (receipt note, mesh_status note);
// a repeated pointer is suppressed while the session recorded no activity since the handoff; one unread
// notice per message after unread_notice_min, with the likely reason. No real claude, no network.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { startHub, tmpDir } from './helpers.js'
import { decryptPayload } from '../hub/push.js'
import { messageDue, receiptFor, DEFAULT_RENOTIFY_MS, QUIET_MAX_MS } from '../hub/delivery.js'
import { normalizeConfig } from '../hub/meshd.js'

const MIN = 60_000
const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'read-only' } }
const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })
const sleep = ms => new Promise(r => setTimeout(r, ms))

async function reg(h, node, session, extra = {}) {
  const r = await h.call(node, 'POST', '/v1/register', { session, session_id: `sid-${node}-${session}`, ...extra })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body
}

// ---- (a) pure ----

test('messageDue quiet: notified and due is suppressed; queued and a fresh epoch are not; the default is unchanged', () => {
  const base = { state: 'notified', notified_at: 1000, notify_count: 1, expires_at: 1e12, renotify_ms: 5000 }
  const t = 1000 + 5000
  assert.equal(messageDue(base, t, null, 'h', undefined, true), false, 'notified, due, quiet')
  assert.equal(messageDue(base, t, null, 'h', undefined, false), true, 'notified, due, not quiet')
  assert.equal(messageDue(base, t, null, 'h', undefined), true, 'default quiet = false')
  assert.equal(messageDue({ ...base, state: 'queued' }, t, null, 'h', undefined, true), true, 'a queued message is always due')
  const fresh = { ...base, notified_epoch: 1, run_epoch: 1 }
  assert.equal(messageDue(fresh, t, null, 'h', 2, true), true, 'a fresh epoch is announced once more')
  assert.equal(messageDue({ ...base, notify_count: 0 }, 1000 + DEFAULT_RENOTIFY_MS - 1, null, 'h', undefined, true), false, 'not due by time')
})

test('messageDue quiet holds back the renotify only for QUIET_MAX_MS; then the normal path (renotify, undelivered) resumes', () => {
  const base = { state: 'notified', notified_at: 1000, notify_count: 1, expires_at: 1e12, renotify_ms: 5000 }
  assert.equal(messageDue(base, 1000 + QUIET_MAX_MS - 1, null, 'h', undefined, true), false, 'inside the window')
  assert.equal(messageDue(base, 1000 + QUIET_MAX_MS, null, 'h', undefined, true), true, 'window over: due again')
})

test('receiptFor: the note goes only with notified; last_run keeps its shape', () => {
  const base = { id: 'm1', to_node: 'pc', to_session: 'dev', created_at: 1, expires_at: 2, notified_at: 5, last_run: { at: 5, outcome: 'ok' } }
  const n = receiptFor({ ...base, state: 'notified' })
  assert.equal(n.note, 'handed to the session inbox, not read yet')
  assert.deepEqual(n.last_run, { at: 5, outcome: 'ok' })
  for (const state of ['queued', 'read', 'undelivered', 'expired']) {
    assert.ok(!('note' in receiptFor({ ...base, state })), state)
  }
})

// ---- (b) repeated pointers collapse ----

test('a notified message is not re-handed while the session recorded no activity since the handoff; new activity or no feed behaves as before', async () => {
  const clock = { t: Date.parse('2026-10-24T09:00:00Z') }
  const h = await startHub({ nodes: { pc: { trust: 'ask-human' }, mac: { trust: 'read-only' } }, now: () => clock.t })
  try {
    const dev = await reg(h, 'pc', 'dev')
    const other = await reg(h, 'pc', 'other')
    const src = await reg(h, 'mac', 'src')
    const send = to => h.call('mac', 'POST', '/v1/send', { to, text: 'x', from_session: 'src' }, hdr(src))
    const poll = (s, r) => h.call('pc', 'GET', `/v1/pointers?session=${s}&wait=0`, undefined, hdr(r)).then(x => x.body.pointers)
    const ack = (id, s, r) => h.call('pc', 'POST', '/v1/pointers/ack', { session: s, msg_id: id, kind: 'message', ok: true }, hdr(r))
    const activity = (s, r, body) => h.call('pc', 'POST', '/v1/activity', { session: s, ...body }, hdr(r))
    const handoff = async (to, s, r) => {
      const id = (await send(to)).body.msg_id
      assert.ok((await poll(s, r)).some(p => p.msg_id === id), 'first pointer')
      assert.equal((await ack(id, s, r)).status, 200)
      return id
    }

    // dev: one event before the handoff and a fresh status at the renotify check
    await activity('dev', dev, { events: [{ id: 'e1', t: clock.t - 5 * 60_000, k: 'user', text: 'hello' }], status: 'idle' })
    const quietId = await handoff('pc/dev', 'dev', dev)
    const plainId = await handoff('pc/other', 'other', other)   // no activity feed at all

    clock.t += DEFAULT_RENOTIFY_MS + 1000
    await activity('dev', dev, { events: [], status: 'idle' })   // the heartbeat keeps the status fresh; no new activity
    assert.deepEqual(await poll('dev', dev), [], 'no second pointer: the session ran no turn since the handoff')
    assert.ok((await poll('other', other)).some(p => p.msg_id === plainId), 'no feed: the old renotify behaviour')

    await activity('dev', dev, { events: [{ id: 'e2', t: clock.t, k: 'assistant', text: 'working' }], status: 'idle' })
    assert.ok((await poll('dev', dev)).some(p => p.msg_id === quietId), 'activity after the handoff: re-handed')
  } finally { await h.stop() }
})

// ---- (c) unread notice ----

function phoneKeys() {
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys()
  return { priv: ecdh.getPrivateKey(), p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') }
}

function pushService() {
  const reqs = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => { reqs.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks) }); res.statusCode = 201; res.end() })
  })
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({
    reqs,
    url: `http://127.0.0.1:${server.address().port}`,
    async waitFor(n, ms = 3000) { const end = Date.now() + ms; while (reqs.length < n) { if (Date.now() > end) throw new Error(`expected ${n} push request(s), got ${reqs.length}`); await sleep(15) } },
    close: () => new Promise(r => { server.closeAllConnections(); server.close(() => r()) }),
  })))
}

async function setup({ windowMs = 20, logger } = {}) {
  const clock = { t: Date.parse('2026-10-24T09:00:00Z') }
  const svc = await pushService()
  const keys = phoneKeys()
  const dataDir = tmpDir('mesh-unread-')
  const hubOptions = { pushOptions: { allowInsecure: true }, notifyOptions: { windowMs }, ...(logger ? { logger } : {}) }
  const start = () => startHub({ nodes: NODES, now: () => clock.t, dataDir, hubOptions })
  let h = await start()
  const dev = await reg(h, 'pc', 'dev')
  const src = await reg(h, 'mac', 'src')
  const p = await reg(h, 'phone', 'mobile', { chat: true, poll_wait_s: 0 })
  const sub = await h.call('phone', 'POST', '/v1/chat/push/subscribe', { session: 'mobile', subscription: { endpoint: `${svc.url}/push/one`, keys: { p256dh: keys.p256dh, auth: keys.auth } } }, hdr(p))
  assert.equal(sub.status, 200, JSON.stringify(sub.body))
  const send = async (text = 'x') => (await h.call('mac', 'POST', '/v1/send', { to: 'pc/dev', text, from_session: 'src' }, hdr(src))).body.msg_id
  const poll = () => h.call('pc', 'GET', '/v1/pointers?session=dev&wait=0', undefined, hdr(dev)).then(x => x.body.pointers)
  const ack = id => h.call('pc', 'POST', '/v1/pointers/ack', { session: 'dev', msg_id: id, kind: 'message', ok: true }, hdr(dev))
  const activity = body => h.call('pc', 'POST', '/v1/activity', { session: 'dev', ...body }, hdr(dev))
  // one message, handed over (ack ok) at `clock.t`
  const handoff = async () => {
    const id = await send()
    assert.ok((await poll()).some(x => x.msg_id === id))
    assert.equal((await ack(id)).status, 200)
    return id
  }
  const notices = () => svc.reqs.map(r => JSON.parse(decryptPayload(r.body, keys.priv, keys.p256dh, keys.auth).toString()))
  const restart = async () => { await h.stop(); h = await start() }
  const close = async () => { await h.stop(); await svc.close() }
  return { clock, svc, dataDir, dev, src, p, handoff, send, poll, ack, activity, notices, restart, close, get hub() { return h.hub }, get h() { return h } }
}

test('unread notice: a limited recipient gets exactly one notice with the reset time, not a second one on the next sweep', async () => {
  const x = await setup()
  try {
    const id = await x.handoff()
    x.clock.t += 11 * MIN
    const resets = x.clock.t + 3600_000
    assert.equal((await x.activity({ events: [], status: 'limited', limit_resets_at: resets })).status, 200)
    x.hub.sweep()
    await x.svc.waitFor(1)
    await sleep(100)
    assert.equal(x.svc.reqs.length, 1, 'one notice')
    const msg = x.notices()[0]
    assert.equal(msg.title, 'Message unread')
    assert.match(msg.body, new RegExp(`^dev - from mac/src: paused by the usage limit until \\d\\d:\\d\\d UTC$`))

    x.clock.t += 5 * MIN
    x.hub.sweep()
    await sleep(100)
    assert.equal(x.svc.reqs.length, 1, 'unread_notice_at: at most one notice per message')
  } finally { await x.close() }
})

test('unread notice: busy names the running turn and when it began', async () => {
  const x = await setup()
  try {
    const id = await x.handoff()
    x.clock.t += 11 * MIN
    assert.equal((await x.activity({ events: [], status: 'busy' })).status, 200)
    x.hub.sweep()
    await x.svc.waitFor(1)
    assert.match(x.notices()[0].body, new RegExp(`^dev - from mac/src: busy: still running a turn since \\d\\d:\\d\\d UTC$`))
  } finally { await x.close() }
})

test('unread notice: idle says so; one sweep is logged; the mark persists across a restart and no second notice goes out', async () => {
  const lines = []
  const x = await setup({ logger: (_who, m) => lines.push(m) })
  try {
    const id = await x.handoff()
    x.clock.t += 11 * MIN
    assert.equal((await x.activity({ events: [], status: 'idle' })).status, 200)
    x.hub.sweep()
    await x.svc.waitFor(1)
    const msg = x.notices()[0]
    assert.match(msg.body, new RegExp(`^dev - from mac/src: idle but did not read it `), 'the push body is cut at PREVIEW_CHARS')
    assert.ok(lines.some(l => l === `unread-notice ${id} pc/dev: idle but did not read it (held, or the model ignored the pointer)`), lines.join(' | '))

    // the mark is in the log before the restart, so the loaded record carries it
    const log = fs.readFileSync(path.join(x.dataDir, 'messages.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
    const marked = r => (r.op === 'set' ? r.patch?.unread_notice_at : r.msg?.unread_notice_at)
    assert.ok(log.some(r => (r.id === id || r.msg?.id === id) && typeof marked(r) === 'number'), 'unread_notice_at persisted')

    await x.restart()
    x.clock.t += 11 * MIN
    x.hub.sweep()
    await sleep(100)
    assert.equal(x.svc.reqs.length, 1, 'no second notice after the restart')
  } finally { await x.close() }
})

test('unread notice: a message that was read is not noticed', async () => {
  const x = await setup()
  try {
    const id = await x.handoff()
    const read = await x.h.call('pc', 'POST', '/v1/read', { session: 'dev', msg_id: id }, hdr(x.dev))
    assert.equal(read.status, 200, JSON.stringify(read.body))
    x.clock.t += 11 * MIN
    x.hub.sweep()
    await sleep(120)
    assert.equal(x.svc.reqs.length, 0)
  } finally { await x.close() }
})

// ---- (d) mesh_status note ----

test('the status receipt of a notified message carries the honest note (what mesh_status passes through)', async () => {
  const clock = { t: Date.parse('2026-10-24T09:00:00Z') }
  const h = await startHub({ nodes: { pc: { trust: 'ask-human' }, mac: { trust: 'read-only' } }, now: () => clock.t })
  try {
    const dev = await reg(h, 'pc', 'dev')
    const src = await reg(h, 'mac', 'src')
    const id = (await h.call('mac', 'POST', '/v1/send', { to: 'pc/dev', text: 'x', from_session: 'src' }, hdr(src))).body.msg_id
    assert.ok((await h.call('pc', 'GET', '/v1/pointers?session=dev&wait=0', undefined, hdr(dev))).body.pointers.some(p => p.msg_id === id))
    await h.call('pc', 'POST', '/v1/pointers/ack', { session: 'dev', msg_id: id, kind: 'message', ok: true }, hdr(dev))
    const rc = (await h.call('mac', 'GET', `/v1/status?session=src&msg_id=${id}`, undefined, hdr(src))).body
    assert.deepEqual([rc.state, rc.note], ['notified', 'handed to the session inbox, not read yet'])
    assert.deepEqual(rc.last_run, { at: clock.t, outcome: 'ok' })
  } finally { await h.stop() }
})

test('normalizeConfig: unread_notice_min defaults to 10; a number (also 0) is kept; anything else falls back', () => {
  assert.equal(normalizeConfig({ nodes: {} }, {}).unread_notice_min, 10)
  assert.equal(normalizeConfig({ nodes: {}, unread_notice_min: 0 }, {}).unread_notice_min, 0)
  assert.equal(normalizeConfig({ nodes: {}, unread_notice_min: 3 }, {}).unread_notice_min, 3)
  assert.equal(normalizeConfig({ nodes: {}, unread_notice_min: '3' }, {}).unread_notice_min, 10)
})
