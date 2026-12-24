// Web Push: the crypto against the RFC 8291 test vector and a push client's view, VAPID, subscription
// validation, the hub endpoints, and the three triggers (a notify: true message, finished, waiting; plain messages are silent) with the push service
// mocked at the HTTP layer (a local server that records what the hub POSTs and decrypts it as the phone).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { startHub, tmpDir } from './helpers.js'
import { encryptPayload, decryptPayload, vapidHeader, loadOrCreateVapid, validateSubscription, createPush } from '../hub/push.js'
import { CHAT_SW, chatPage, CHAT_PAGE_HEADERS } from '../hub/chat.js'

const u = s => Buffer.from(s, 'base64url')
const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'read-only' } }
const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })
const sleep = ms => new Promise(r => setTimeout(r, ms))

async function reg(h, node, session, extra = {}) {
  const r = await h.call(node, 'POST', '/v1/register', { session, session_id: `sid-${node}-${session}`, ...extra })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return { ...r.body, headers: hdr(r.body) }
}

// ---- crypto ----

test('RFC 8291 appendix A test vector: the exact ciphertext, and the client decrypts it', () => {
  const uaPublic = 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4'
  const auth = 'BTBZMqHH6r4Tts7J_aSIgg'
  const body = encryptPayload('When I grow up, I want to be a watermelon', uaPublic, auth, { salt: u('DGv6ra1nlYgDCS1FRnbzlw'), privateKey: u('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw') })
  assert.equal(body.toString('base64url'), 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN')
  assert.equal(decryptPayload(body, u('q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94'), uaPublic, auth).toString(), 'When I grow up, I want to be a watermelon')
})

function phoneKeys() {
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys()
  return { priv: ecdh.getPrivateKey(), p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') }
}

test('encrypt: random keys round trip; a tampered body or wrong auth secret does not decrypt; bad keys are refused', () => {
  const k = phoneKeys()
  const body = encryptPayload('{"title":"x"}', k.p256dh, k.auth)
  assert.equal(decryptPayload(body, k.priv, k.p256dh, k.auth).toString(), '{"title":"x"}')
  assert.notDeepEqual(encryptPayload('same', k.p256dh, k.auth), encryptPayload('same', k.p256dh, k.auth), 'fresh salt and key each time')
  const bad = Buffer.from(body); bad[bad.length - 3] ^= 1
  assert.throws(() => decryptPayload(bad, k.priv, k.p256dh, k.auth))
  assert.throws(() => decryptPayload(body, k.priv, k.p256dh, crypto.randomBytes(16).toString('base64url')))
  assert.throws(() => encryptPayload('x', 'AAAA', k.auth), /p256dh/)
  assert.throws(() => encryptPayload('x', k.p256dh, 'AAAA'), /auth/)
})

test('VAPID: a verifiable ES256 JWT for the push service origin, key file created once with mode 0600', () => {
  const dir = tmpDir('mesh-vapid-')
  const file = path.join(dir, 'vapid.json')
  const v = loadOrCreateVapid(file)
  assert.equal(u(v.publicKey).length, 65)
  assert.deepEqual(loadOrCreateVapid(file), v, 'the same keys on the next start')
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600)

  const header = vapidHeader(v, 'https://web.push.apple.com/abc/def?x=1', 'mailto:me@example.com', 1_700_000_000_000)
  const m = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(header)
  assert.ok(m, header)
  assert.equal(m[4], v.publicKey)
  const claims = JSON.parse(u(m[2]))
  assert.deepEqual(claims, { aud: 'https://web.push.apple.com', exp: 1_700_000_000 + 12 * 3600, sub: 'mailto:me@example.com' })
  assert.deepEqual(JSON.parse(u(m[1])), { typ: 'JWT', alg: 'ES256' })
  const pub = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: u(v.publicKey).subarray(1, 33).toString('base64url'), y: u(v.publicKey).subarray(33).toString('base64url') }, format: 'jwk' })
  assert.equal(crypto.verify('sha256', Buffer.from(`${m[1]}.${m[2]}`), { key: pub, dsaEncoding: 'ieee-p1363' }, u(m[3])), true)
})

test('validateSubscription: https push services only, sane keys', () => {
  const k = phoneKeys()
  const sub = (endpoint, keys = { p256dh: k.p256dh, auth: k.auth }) => ({ endpoint, keys })
  assert.equal(validateSubscription(sub('https://web.push.apple.com/abc')), null)
  assert.equal(validateSubscription(sub('https://fcm.googleapis.com/fcm/send/abc')), null)
  assert.equal(validateSubscription(sub('https://updates.push.services.mozilla.com/wpush/v2/abc')), null)
  for (const bad of ['http://web.push.apple.com/abc', 'https://evil.example.com/abc', 'https://web.push.apple.com.evil.com/x', 'https://user:pw@web.push.apple.com/x', 'https://127.0.0.1/x', 'https://169.254.169.254/latest', 'not a url', '', 'https://web.push.apple.com/' + 'x'.repeat(1100)]) {
    assert.ok(validateSubscription(sub(bad)), `refused: ${bad.slice(0, 40)}`)
  }
  assert.ok(validateSubscription(sub('https://web.push.apple.com/abc', { p256dh: 'AAAA', auth: k.auth })))
  assert.ok(validateSubscription(sub('https://web.push.apple.com/abc', { p256dh: k.p256dh, auth: 'AAAA' })))
  const offCurve = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString('base64url')
  assert.ok(validateSubscription(sub('https://web.push.apple.com/abc', { p256dh: offCurve, auth: k.auth })), 'a point that is not on the curve')
  assert.ok(validateSubscription(null))
  assert.equal(validateSubscription(sub('http://127.0.0.1:1/x'), { allowInsecure: true }), null, 'the test switch')
})

// ---- the hub with a mocked push service ----

function pushService() {
  const reqs = []
  const state = { status: 201 }
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => { reqs.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks) }); res.statusCode = state.status; res.end() })
  })
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({
    reqs, state, url: `http://127.0.0.1:${server.address().port}`,
    async waitFor(n, ms = 3000) { const end = Date.now() + ms; while (reqs.length < n) { if (Date.now() > end) throw new Error(`expected ${n} push request(s), got ${reqs.length}`); await sleep(15) } },
    close: () => new Promise(r => { server.closeAllConnections(); server.close(() => r()) }),
  })))
}

// notifyOptions: the hub's coalescing window is 20 ms here (10 s in production); clock: { t } makes the hub's time controllable
async function setup({ config = {}, pushOptions = {}, notifyOptions = {}, env, clock } = {}) {
  const svc = await pushService()
  const h = await startHub({ nodes: NODES, config, ...(clock ? { now: () => clock.t } : {}), hubOptions: { pushOptions: { allowInsecure: true, ...pushOptions }, notifyOptions: { windowMs: 20, ...notifyOptions }, ...(env ? { env } : {}) } })
  const dev = await reg(h, 'pc', 'dev')
  const p = await reg(h, 'phone', 'mobile', { chat: true, poll_wait_s: 0 })
  const keys = phoneKeys()
  const subscribe = (id = 'one') => h.call('phone', 'POST', '/v1/chat/push/subscribe', { session: 'mobile', subscription: { endpoint: `${svc.url}/push/${id}`, keys: { p256dh: keys.p256dh, auth: keys.auth } } }, p.headers)
  const decrypt = r => JSON.parse(decryptPayload(r.body, keys.priv, keys.p256dh, keys.auth).toString())
  const phoneSends = text => h.call('phone', 'POST', '/v1/send', { to: 'pc/dev', text, from_session: 'mobile' }, p.headers)
  const status = (st, extra = {}) => h.call('pc', 'POST', '/v1/activity', { session: 'dev', events: [], status: st, ...extra }, dev.headers)
  const reply = (msg_id, text, extra = {}) => h.call('pc', 'POST', '/v1/reply', { session: 'dev', msg_id, text, ...extra }, dev.headers)
  const setScope = scope => h.call('phone', 'POST', '/v1/chat/push/prefs', { session: 'mobile', scope }, p.headers)
  const close = async () => { await h.stop(); await svc.close() }
  return { h, svc, dev, p, keys, subscribe, decrypt, phoneSends, status, reply, setScope, close }
}

test('endpoints: key + subscribe + unsubscribe + test need the phone token and the CSRF rules; bad subscriptions are refused', async () => {
  const x = await setup({ pushOptions: { allowInsecure: false } })
  try {
    const { h, p, dev } = x
    const key = await h.call('phone', 'GET', '/v1/chat/push/key?session=mobile', undefined, p.headers)
    assert.equal(key.status, 200)
    assert.equal(u(key.body.public_key).length, 65)
    assert.equal(key.body.subscribed, 0)
    assert.equal((await h.call('phone', 'GET', '/v1/chat/push/key?session=mobile')).status, 401)
    assert.equal((await fetch(`${h.phoneUrl}/v1/chat/push/key?session=dev`, { headers: dev.headers })).status, 404, 'an ordinary session has no push (it is no chat session of the phone)')
    assert.equal((await h.call('mac', 'GET', '/v1/chat/push/key?session=mobile', undefined, p.headers)).status, 404, 'the tailnet listener has no phone routes')

    const good = { endpoint: 'https://web.push.apple.com/abc', keys: { p256dh: x.keys.p256dh, auth: x.keys.auth } }
    for (const [what, sub] of [['http endpoint', { ...good, endpoint: 'http://web.push.apple.com/abc' }], ['unknown host', { ...good, endpoint: 'https://evil.example.com/x' }], ['loopback', { ...good, endpoint: 'https://127.0.0.1/x' }], ['no keys', { endpoint: good.endpoint }], ['no subscription', undefined]]) {
      const r = await h.call('phone', 'POST', '/v1/chat/push/subscribe', { session: 'mobile', subscription: sub }, p.headers)
      assert.equal(r.status, 400, what)
      assert.equal(r.body.error, 'bad_subscription')
    }
    assert.equal((await fetch(h.phoneUrl + '/v1/chat/push/subscribe', { method: 'POST', headers: { ...dev.headers, 'content-type': 'application/json' }, body: JSON.stringify({ session: 'dev', subscription: good }) })).status, 404)
    // an ordinary (non-chat) session of the phone node itself: found, but refused by the chat check
    const plainReg = await h.call('phone', 'POST', '/v1/register', { session: 'dev', session_id: 'sid-dev' })
    const plainHdr = { 'x-mesh-token': plainReg.body.token, 'x-mesh-session-id': plainReg.body.session_id, 'content-type': 'application/json' }
    for (const route of ['subscribe', 'unsubscribe', 'test']) {
      const r = await fetch(`${h.phoneUrl}/v1/chat/push/${route}`, { method: 'POST', headers: plainHdr, body: JSON.stringify({ session: 'dev', subscription: good, endpoint: good.endpoint }) })
      assert.equal(r.status, 403, `${route}: an ordinary phone session is no chat session`)
      assert.equal((await r.json()).error, 'not_chat')
    }
    assert.equal((await h.call('phone', 'POST', '/v1/chat/push/subscribe', { session: 'mobile', subscription: good })).status, 401)
    const plain = await fetch(h.phoneUrl + '/v1/chat/push/subscribe', { method: 'POST', headers: { ...p.headers, 'content-type': 'text/plain' }, body: JSON.stringify({ session: 'mobile', subscription: good }) })
    assert.equal(plain.status, 415, 'JSON content type required')
    const foreign = await fetch(h.phoneUrl + '/v1/chat/push/subscribe', { method: 'POST', headers: { ...p.headers, 'content-type': 'application/json', origin: 'https://evil.example.com' }, body: JSON.stringify({ session: 'mobile', subscription: good }) })
    assert.equal(foreign.status, 403)
    const cross = await fetch(h.phoneUrl + '/v1/chat/push/subscribe', { method: 'POST', headers: { ...p.headers, 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' }, body: JSON.stringify({ session: 'mobile', subscription: good }) })
    assert.equal(cross.status, 403)

    const ok = await h.call('phone', 'POST', '/v1/chat/push/subscribe', { session: 'mobile', subscription: good }, p.headers)
    assert.equal(ok.status, 200)
    assert.equal((await h.call('phone', 'GET', '/v1/chat/push/key?session=mobile', undefined, p.headers)).body.subscribed, 1)
    assert.equal((await h.call('phone', 'POST', '/v1/chat/push/subscribe', { session: 'mobile', subscription: good }, p.headers)).status, 200)
    assert.equal((await h.call('phone', 'GET', '/v1/chat/push/key?session=mobile', undefined, p.headers)).body.subscribed, 1, 'the same endpoint is not stored twice')
    assert.equal((await h.call('phone', 'POST', '/v1/chat/push/unsubscribe', { session: 'mobile', endpoint: good.endpoint }, p.headers)).body.removed, true)
    assert.equal((await h.call('phone', 'GET', '/v1/chat/push/key?session=mobile', undefined, p.headers)).body.subscribed, 0)
    assert.equal((await h.call('phone', 'POST', '/v1/chat/push/unsubscribe', { session: 'mobile', endpoint: good.endpoint }, p.headers)).body.removed, false)
  } finally { await x.close() }
})

test('state files: VAPID keys and subscriptions are written 0600, keys survive a restart, subscriptions too', async () => {
  const dataDir = tmpDir('mesh-pushstate-')
  const svc = await pushService()
  const keys = phoneKeys()
  const sub = { endpoint: `${svc.url}/p/1`, keys: { p256dh: keys.p256dh, auth: keys.auth } }
  let h = await startHub({ nodes: NODES, dataDir, hubOptions: { pushOptions: { allowInsecure: true } } })
  const p = await reg(h, 'phone', 'mobile', { chat: true, poll_wait_s: 0 })
  const k1 = (await h.call('phone', 'GET', '/v1/chat/push/key?session=mobile', undefined, p.headers)).body.public_key
  assert.equal((await h.call('phone', 'POST', '/v1/chat/push/subscribe', { session: 'mobile', subscription: sub }, p.headers)).status, 200)
  await h.stop()
  for (const f of ['vapid.json', 'push-subs.json']) {
    assert.ok(fs.existsSync(path.join(dataDir, f)), f)
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dataDir, f)).mode & 0o777, 0o600, f)
  }
  h = await startHub({ nodes: NODES, dataDir, hubOptions: { pushOptions: { allowInsecure: true } } })
  const k2 = await h.call('phone', 'GET', '/v1/chat/push/key?session=mobile', undefined, p.headers)
  assert.equal(k2.body.public_key, k1)
  assert.equal(k2.body.subscribed, 1)
  await h.stop(); await svc.close()
})

// a phone message to dev that dev has read; returns its msg_id (what a reply answers)
async function asked(x, text = 'please check the build') {
  const sent = await x.phoneSends(text)
  assert.equal(sent.status, 200)
  assert.equal((await x.h.call('pc', 'POST', '/v1/read', { session: 'dev', msg_id: sent.body.msg_id }, x.dev.headers)).status, 200)
  return sent.body.msg_id
}

test('trigger 1: a reply with notify: true -> one push, encrypted, a 100 character preview, no secrets, click opens that session', async () => {
  const x = await setup()
  try {
    assert.equal((await x.subscribe()).status, 200)
    const id = await asked(x)
    assert.equal(x.svc.reqs.length, 0, 'the phone\'s own message does not push')
    const reply = await x.reply(id, 'Build is green. ' + 'long '.repeat(60) + ' api_key=sk-abcdefghijklmnopqrstuvwx', { notify: true })
    assert.equal(reply.status, 200, JSON.stringify(reply.body))
    await x.svc.waitFor(1)
    const r = x.svc.reqs[0]
    assert.equal(r.url, '/push/one')
    assert.match(r.headers.authorization, /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]+$/)
    assert.equal(r.headers['content-encoding'], 'aes128gcm')
    assert.equal(r.headers.ttl, '3600')
    assert.ok(r.headers.topic && r.headers.topic.length <= 32)
    assert.ok(r.body.length < 1100)
    const msg = x.decrypt(r)
    assert.equal(msg.title, 'New message')
    assert.equal(msg.body, 'dev')
    assert.ok(msg.body.length <= 90)
    assert.equal(JSON.stringify(msg).includes('sk-abcdef'), false)
    assert.equal(msg.tag, 'pc/dev')
    assert.equal(msg.url, '/chat#/peer/pc%2Fdev')
    assert.deepEqual(Object.keys(msg).sort(), ['badge', 'body', 'tag', 'title', 'ts', 'url'])
  } finally { await x.close() }
})

test('a plain reply or mesh send to the phone is silent (chat thread only); notify: false too; notify must be a boolean (400 bad_notify)', async () => {
  const x = await setup()
  try {
    await x.subscribe()
    const id = await asked(x)
    assert.equal((await x.reply(id, 'status: halfway there')).status, 200)
    const send = (text, extra = {}) => x.h.call('pc', 'POST', '/v1/send', { to: 'phone/mobile', text, from_session: 'dev', ...extra }, x.dev.headers)
    const inbound = async () => (await x.h.call('phone', 'GET', '/v1/chat/thread?session=mobile&peer=pc%2Fdev', undefined, x.p.headers)).body.entries.filter(e => e.dir === 'in').map(e => e.text)
    assert.equal((await send('plain mesh send')).status, 200)
    assert.equal((await send('explicitly quiet', { notify: false })).status, 200)
    assert.equal((await send('null is the default', { notify: null })).status, 200)
    assert.deepEqual(await inbound(), ['status: halfway there', 'plain mesh send', 'explicitly quiet', 'null is the default'], 'all of them are in the chat')
    await sleep(150)
    assert.equal(x.svc.reqs.length, 0, 'no push for any of them')

    for (const bad of ['yes', 1, 'true', {}]) {
      const s = await send('x', { notify: bad })
      assert.deepEqual([s.status, s.body.error], [400, 'bad_notify'], `send ${JSON.stringify(bad)}`)
    }
    const r = await x.reply(await asked(x, 'again'), 'x', { notify: 'yes' })
    assert.deepEqual([r.status, r.body.error], [400, 'bad_notify'], 'reply')
    await sleep(100)
    assert.equal(x.svc.reqs.length, 0)
    assert.equal((await inbound()).length, 4, 'a refused message is not in the chat')

    // with notify: true the same send does push
    assert.equal((await send('need you now', { notify: true })).status, 200)
    await x.svc.waitFor(1)
    assert.deepEqual([x.decrypt(x.svc.reqs[0]).title, x.decrypt(x.svc.reqs[0]).body], ['New message', 'dev'])
  } finally { await x.close() }
})

test('trigger 2: busy -> idle after the phone sent something = "finished" once, under either scope; short terminal-only work is silent', async () => {
  for (const scope of ['all', 'mine']) {
    const clock = { t: Date.now() }
    const x = await setup({ clock })
    try {
      await x.subscribe()
      if (scope === 'mine') assert.equal((await x.setScope('mine')).status, 200)
      // terminal-only work, 5 s: nobody asked from the phone and it was short
      await x.status('busy'); clock.t += 5_000; await x.status('idle')
      await sleep(80)
      assert.equal(x.svc.reqs.length, 0, `${scope}: no push for short work the phone did not start`)

      clock.t += 300_000
      await x.h.call('pc', 'POST', '/v1/activity', { session: 'dev', events: [{ id: 'e1', t: Date.now(), k: 'assistant', text: 'All tests pass, 3 files changed' }], status: 'busy' }, x.dev.headers)
      assert.equal((await x.phoneSends('run the tests')).status, 200)
      clock.t += 5_000
      await x.status('idle')
      await x.svc.waitFor(1)
      const msg = x.decrypt(x.svc.reqs[0])
      assert.equal(msg.title, 'Finished', scope)
      assert.equal(msg.body, 'dev')
      assert.equal(msg.tag, 'pc/dev')
      // once per request: the next short busy -> idle (a status flap) says nothing
      clock.t += 300_000
      await x.status('busy'); clock.t += 5_000; await x.status('idle')
      await sleep(80)
      assert.equal(x.svc.reqs.length, 1, `${scope}: one per request from the phone`)
    } finally { await x.close() }
  }
})

test('trigger 2: min_busy -- long work pushes "finished" under scope all even if the phone never messaged, under scope mine it does not', async () => {
  const clock = { t: Date.now() }
  const x = await setup({ clock })
  try {
    await x.subscribe()
    await x.status('busy'); clock.t += 59_000; await x.status('idle')
    await sleep(80)
    assert.equal(x.svc.reqs.length, 0, '59 s is not enough')
    clock.t += 300_000
    await x.status('busy'); clock.t += 61_000; await x.status('idle')
    await x.svc.waitFor(1)
    const msg = x.decrypt(x.svc.reqs[0])
    assert.deepEqual([msg.title, msg.body, msg.url], ['Finished', 'dev', '/chat#/peer/pc%2Fdev'])
    // a flap right after is held back by the per-session gap
    await x.status('busy'); clock.t += 61_000; await x.status('idle')
    await sleep(80)
    assert.equal(x.svc.reqs.length, 1, 'at most one "finished" per session per 2 minutes')
  } finally { await x.close() }

  const m = await setup({ clock })
  try {
    await m.subscribe()
    assert.equal((await m.setScope('mine')).status, 200)
    clock.t += 300_000
    await m.status('busy'); clock.t += 600_000; await m.status('idle')
    await sleep(100)
    assert.equal(m.svc.reqs.length, 0, 'scope mine: not a session the phone messaged')
  } finally { await m.close() }

  const c = await setup({ clock, config: { push_min_busy_s: 10 } })
  try {
    await c.subscribe()
    await c.status('busy'); clock.t += 11_000; await c.status('idle')
    await c.svc.waitFor(1)
    assert.equal(c.decrypt(c.svc.reqs[0]).title, 'Finished', 'push_min_busy_s from the hub config')
  } finally { await c.close() }
})

test('trigger 2: "finished" within 90 s after a notify: true reply is suppressed (only the reply pushes); after a plain reply it is not', async () => {
  const clock = { t: Date.now() }
  const x = await setup({ clock })
  try {
    await x.subscribe()
    const id = await asked(x)
    await x.status('busy')
    clock.t += 5_000
    assert.equal((await x.reply(id, 'lint is clean', { notify: true })).status, 200)
    await x.svc.waitFor(1)
    await x.status('idle')
    await sleep(100)
    assert.equal(x.svc.reqs.length, 1, 'one push, not two')
    assert.deepEqual([x.decrypt(x.svc.reqs[0]).title, x.decrypt(x.svc.reqs[0]).body], ['New message', 'dev'])
  } finally { await x.close() }

  const y = await setup({ clock })
  try {
    await y.subscribe()
    const id = await asked(y)
    await y.status('busy')
    clock.t += 5_000
    assert.equal((await y.reply(id, 'halfway')).status, 200)
    await y.status('idle')
    await y.svc.waitFor(1)
    await sleep(100)
    assert.equal(y.svc.reqs.length, 1)
    assert.deepEqual([y.decrypt(y.svc.reqs[0]).title, y.decrypt(y.svc.reqs[0]).body], ['Finished', 'dev'], 'the plain reply was silent, the finish is what rings')
  } finally { await y.close() }
})

test('trigger 3: status "waiting" pushes "needs you" for any session (scope all), only for sessions the phone talked to (scope mine); debounced; legacy push_waiting_any_session', async () => {
  const x = await setup()
  try {
    await x.subscribe()
    await x.status('busy')
    await x.status('waiting', { waiting_for: 'input needed' })
    await x.svc.waitFor(1)
    const msg = x.decrypt(x.svc.reqs[0])
    assert.deepEqual([msg.title, msg.body, msg.url], ['Needs you', 'dev', '/chat#/peer/pc%2Fdev'], 'scope all: the phone never talked to this session')
    const s = await x.h.call('phone', 'GET', '/v1/chat/sessions?session=mobile', undefined, x.p.headers)
    assert.equal(s.body.sessions['pc/dev'].status, 'waiting')
    assert.equal(s.body.sessions['pc/dev'].waiting_for, 'input needed')

    await x.status('busy'); await x.status('waiting', { waiting_for: 'input needed' })
    await sleep(80)
    assert.equal(x.svc.reqs.length, 1, 'debounced')
    assert.equal((await x.status('idle')).status, 200)
  } finally { await x.close() }

  const m = await setup()
  try {
    await m.subscribe()
    assert.equal((await m.setScope('mine')).status, 200)
    await m.status('busy'); await m.status('waiting', { waiting_for: 'input needed' })
    await sleep(100)
    assert.equal(m.svc.reqs.length, 0, 'scope mine: the phone never talked to this session')
    await m.status('idle')
    await m.phoneSends('hello')
    await m.status('busy')
    await m.status('waiting', { waiting_for: 'input needed' })
    await m.svc.waitFor(1)
    assert.deepEqual([m.decrypt(m.svc.reqs[0]).title, m.decrypt(m.svc.reqs[0]).body], ['Needs you', 'dev'])
  } finally { await m.close() }

  const y = await setup({ config: { push_waiting_any_session: true } })
  try {
    await y.subscribe()
    assert.equal((await y.setScope('mine')).status, 200)
    await y.status('busy'); await y.status('waiting')
    await y.svc.waitFor(1)
    assert.equal(y.decrypt(y.svc.reqs[0]).body, 'dev', 'legacy alias: scope mine still hears "needs you"')
  } finally { await y.close() }
})

test('delivery: per-subscription rate limit, a gone subscription (410) is dropped, repeated failures drop it, a failing service never breaks the request', async () => {
  const x = await setup({ pushOptions: { perMinute: 3 } })
  try {
    await x.subscribe()
    for (let i = 0; i < 6; i++) {
      const id = await asked(x, `q${i}`)
      assert.equal((await x.reply(id, `a${i}`, { notify: true })).status, 200)
      await sleep(70)         // past the 20 ms window: one notification per reply
    }
    await x.svc.waitFor(3)
    await sleep(150)
    assert.equal(x.svc.reqs.length, 3, 'at most perMinute pushes')

    x.svc.state.status = 410
  } finally { await x.close() }

  const y = await setup({ pushOptions: { perMinute: 100 } })
  try {
    await y.subscribe()
    y.svc.state.status = 410
    const id = await asked(y, 'hi')
    assert.equal((await y.reply(id, 'one', { notify: true })).status, 200)
    await y.svc.waitFor(1)
    await sleep(100)
    assert.equal((await y.h.call('phone', 'GET', '/v1/chat/push/key?session=mobile', undefined, y.p.headers)).body.subscribed, 0, '410 Gone removes the subscription')
  } finally { await y.close() }

  const z = await setup({ pushOptions: { perMinute: 100 } })
  try {
    await z.subscribe()
    z.svc.state.status = 500
    for (let i = 0; i < 5; i++) {
      const id = await asked(z, `m${i}`)
      assert.equal((await z.reply(id, 'x', { notify: true })).status, 200, 'the reply itself succeeds')
      await z.svc.waitFor(i + 1)
    }
    await sleep(100)
    assert.equal((await z.h.call('phone', 'GET', '/v1/chat/push/key?session=mobile', undefined, z.p.headers)).body.subscribed, 0, 'five failures in a row drop it')
  } finally { await z.close() }
})

test('POST /v1/chat/push/test sends a test notification; MESH_PUSH=0 turns the feature off', async () => {
  const x = await setup()
  try {
    await x.subscribe()
    const r = await x.h.call('phone', 'POST', '/v1/chat/push/test', { session: 'mobile' }, x.p.headers)
    assert.equal(r.status, 200)
    assert.equal(r.body.sent, 1)
    assert.equal(x.decrypt(x.svc.reqs[0]).body, 'Notifications work')
  } finally { await x.close() }

  const off = await setup({ env: { ...process.env, MESH_PUSH: '0' } })
  try {
    const r = await off.h.call('phone', 'GET', '/v1/chat/push/key?session=mobile', undefined, off.p.headers)
    assert.deepEqual([r.status, r.body.error], [404, 'push_disabled'])
    const sent = await off.phoneSends('x')
    await off.h.call('pc', 'POST', '/v1/read', { session: 'dev', msg_id: sent.body.msg_id }, off.dev.headers)
    assert.equal((await off.h.call('pc', 'POST', '/v1/reply', { session: 'dev', msg_id: sent.body.msg_id, text: 'y' }, off.dev.headers)).status, 200)
  } finally { await off.close() }
})

test('createPush: at most five subscriptions per phone (the oldest goes); payload stays under 1 KiB', async () => {
  const dir = tmpDir('mesh-pushcap-')
  const svc = await pushService()
  const p = createPush({ dir, allowInsecure: true, perMinute: 100 })
  for (let i = 0; i < 7; i++) assert.equal(p.subscribe('n/mobile', { endpoint: `${svc.url}/p/${i}`, keys: { ...phoneKeys() } }).ok, true)
  assert.equal(p.count('n/mobile'), 5)
  // ... the stored keys must be real ones for delivery; this one only counts
  const k = phoneKeys()
  const q = createPush({ dir: tmpDir('mesh-pushbig-'), allowInsecure: true })
  q.subscribe('n/mobile', { endpoint: `${svc.url}/big`, keys: { p256dh: k.p256dh, auth: k.auth } })
  await q.notify('n/mobile', { title: 'T'.repeat(500), body: 'B'.repeat(5000), tag: 'g', url: '/chat#/peer/' + 'x'.repeat(2000) })
  await svc.waitFor(1)
  assert.ok(svc.reqs[0].body.length < 1200)
  const msg = JSON.parse(decryptPayload(svc.reqs[0].body, k.priv, k.p256dh, k.auth).toString())
  assert.ok(msg.title.length <= 60 && msg.body.length <= 100)
  await svc.close()
})

// ---- service worker and page ----

test('GET /chat/sw.js: javascript, revalidated, scope /chat, push + click handlers, no fetch handler; the page CSP allows the worker', async () => {
  const x = await setup()
  try {
    const res = await fetch(x.h.phoneUrl + '/chat/sw.js')
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type'), /^text\/javascript/)
    assert.equal(res.headers.get('cache-control'), 'no-cache')
    assert.equal(res.headers.get('service-worker-allowed'), '/chat', 'the app page /chat itself must be inside the scope')
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
    const text = await res.text()
    assert.equal(text, CHAT_SW)
    assert.match(text, /addEventListener\('push'/)
    assert.match(text, /addEventListener\('notificationclick'/)
    assert.match(text, /addEventListener\('fetch'/)      // the app shell is cached network-first (test/sw-shell.test.js)
    assert.equal((await fetch(x.h.url + '/chat/sw.js', { headers: { 'x-test-node': 'phone' } })).status, 404, 'not on the tailnet listener')
    assert.match(CHAT_PAGE_HEADERS['content-security-policy'], /worker-src 'self'/)
    assert.match(chatPage(), /\/chat\/sw\.js/)
  } finally { await x.close() }
})

// the worker's own logic: run it against a fake ServiceWorkerGlobalScope
test('service worker: shows the payload as a notification, ignores junk, a click focuses an open window or opens the session', async () => {
  const vm = await import('node:vm')
  const handlers = {}
  const shown = [], opened = [], posted = []
  let windows = []
  const self = {
    addEventListener: (t, f) => { handlers[t] = f },
    skipWaiting() {}, clients: { claim() {}, matchAll: async () => windows, openWindow: async u => { opened.push(u) } },
    registration: { showNotification: (title, opts) => { shown.push({ title, opts }); return Promise.resolve() } },
  }
  vm.runInNewContext(CHAT_SW, { self })
  const push = data => { let p; handlers.push({ data: { json: () => { if (data === 'junk') throw new Error('bad'); return data } }, waitUntil: x => { p = x } }); return p }
  await push({ title: 'dev', body: 'done', tag: 'pc/dev', url: '/chat#/peer/pc%2Fdev' })
  assert.deepEqual(JSON.parse(JSON.stringify(shown[0])), { title: 'dev', opts: { body: 'done', icon: '/chat/icon-192.png', data: { url: '/chat#/peer/pc%2Fdev' }, tag: 'pc/dev', renotify: true } })
  await push({ title: 'x'.repeat(200), body: 'b'.repeat(500), url: 'https://evil.example.com/' })
  assert.equal(shown[1].title.length, 60)
  assert.equal(shown[1].opts.body.length, 140)
  assert.equal(shown[1].opts.data.url, '/chat', 'a url outside /chat is replaced')
  await push('junk')
  assert.equal(shown[2].title, 'Mesh chat')

  const click = url => { let p; handlers.notificationclick({ notification: { close() {}, data: { url } }, waitUntil: x => { p = x } }); return p }
  await click('/chat#/peer/pc%2Fdev')
  assert.deepEqual(opened, ['/chat#/peer/pc%2Fdev'])
  windows = [{ url: 'https://pi.ts.net/chat', focus: async () => 'focused', postMessage: m => posted.push(m) }]
  await click('/chat#/peer/pc%2Fdev')
  assert.deepEqual(JSON.parse(JSON.stringify(posted)), [{ type: 'open', url: '/chat#/peer/pc%2Fdev' }])
  assert.equal(opened.length, 1, 'no second window')
  await click('//evil.example.com')
  assert.equal(posted[1].url, '/chat')
})

// ---- a notification tap with the app already open: pending target, message, focus, navigate ----

// the worker against a fake scope; `windows` is what matchAll returns, `withCaches: false` leaves the Cache API out
async function swTap({ windows = [], url, withCaches = true, openWindow = async () => {} } = {}) {
  const vm = await import('node:vm')
  const handlers = {}, written = {}, order = []
  const caches = {
    open: async name => ({ put: async (k, r) => { order.push('put'); written[`${name} ${k}`] = { body: await r.json(), type: r.headers.get('content-type') } } }),
  }
  const self = {
    addEventListener: (t, f) => { handlers[t] = f },
    skipWaiting() {}, clients: { claim() {}, matchAll: async () => { order.push('matchAll'); return windows }, openWindow },
    registration: { showNotification: async () => {} },
  }
  vm.runInNewContext(CHAT_SW, { self, Response, JSON, Date, Promise, ...(withCaches ? { caches } : {}) })
  let p
  handlers.notificationclick({ notification: { close() {}, data: { url } }, waitUntil: x => { p = x } })
  await p
  return { written, order }
}
const win = (url, extra = {}) => {
  const w = { url, posted: [], focused: 0, navigated: [], postMessage: m => w.posted.push(JSON.parse(JSON.stringify(m))), focus: async () => { w.focused += 1; return w }, navigate: async u => { w.navigated.push(u); return w }, ...extra }
  return w
}

test('service worker: SW_VERSION is set, and there is still no fetch handler', () => {
  const sw = /^'use strict';\nvar SW_VERSION = '(\d{4}-\d{2}-\d{2}-\d+)';/.exec(CHAT_SW)
  assert.equal(sw[1], /var APP_VERSION = '([^']+)'/.exec(chatPage())[1])
  assert.match(CHAT_SW, /addEventListener\('fetch'/)      // shell cache only (test/sw-shell.test.js): no respondWith for the API
})

test('service worker click: the pending target is written first, then every /chat window gets the message, one is focused, and it navigates when its url differs', async () => {
  const a = win('https://pi.ts.net/chat'), b = win('https://pi.ts.net/chat#/asks'), other = win('https://pi.ts.net/other')
  const { written, order } = await swTap({ windows: [a, b, other], url: '/chat#/peer/pc%2Fdev' })
  const w = written['mesh-pending-open /chat/pending-open']
  assert.equal(w.body.url, '/chat#/peer/pc%2Fdev')
  assert.ok(Math.abs(Date.now() - w.body.ts) < 5000)
  assert.equal(w.type, 'application/json')
  assert.equal(order[0], 'put', 'pending is written first')
  assert.ok(order.indexOf('matchAll') > 0, 'pending is written before the clients are asked (the trace copies are further puts)')
  for (const c of [a, b]) assert.deepEqual(c.posted, [{ type: 'open', url: '/chat#/peer/pc%2Fdev' }])
  assert.deepEqual(other.posted, [], 'not a /chat window')
  assert.deepEqual([a.focused, b.focused], [1, 0], 'the first window is focused')
  assert.deepEqual(a.navigated, ['/chat#/peer/pc%2Fdev'])
  assert.deepEqual(b.navigated, [])
})

test('service worker click: no navigate when the window already shows the url, none when navigate does not exist, a rejected navigate or focus is swallowed', async () => {
  const same = win('https://pi.ts.net/chat#/peer/pc%2Fdev')
  await swTap({ windows: [same], url: '/chat#/peer/pc%2Fdev' })
  assert.deepEqual([same.focused, same.navigated, same.posted.length], [1, [], 1])

  const old = win('https://pi.ts.net/chat', { navigate: undefined })
  await swTap({ windows: [old], url: '/chat#/asks' })
  assert.deepEqual([old.focused, old.posted.length], [1, 1])

  const rejects = win('https://pi.ts.net/chat', { navigate: async () => { throw new Error('not controlled') } })
  await swTap({ windows: [rejects], url: '/chat#/asks' })
  assert.equal(rejects.focused, 1)

  const bad = win('https://pi.ts.net/chat', { focus: async () => { throw new Error('no focus') } })
  await swTap({ windows: [bad], url: '/chat#/asks' })
  assert.deepEqual(bad.navigated, ['/chat#/asks'], 'a failed focus does not stop the navigate')

  const throws = win('https://pi.ts.net/chat', { postMessage: () => { throw new Error('gone') } })
  await swTap({ windows: [throws, win('https://pi.ts.net/chat#/x')], url: '/chat#/asks' })
  assert.equal(throws.focused, 1)
})

test('service worker click: a target without # (digest) never causes a full load: /chat and /chat# are the same place', async () => {
  const home = win('https://pi.ts.net/chat#'), bare = win('https://pi.ts.net/chat'), deep = win('https://pi.ts.net/chat#/peer/pc%2Fdev')
  await swTap({ windows: [home], url: '/chat' })
  await swTap({ windows: [bare], url: '/chat' })
  await swTap({ windows: [deep], url: '/chat' })
  assert.deepEqual([home.navigated, bare.navigated, deep.navigated], [[], [], ['/chat#']])
})

test('service worker click: no window opens one (the pending target is written too); an unsafe url becomes /chat; without the Cache API it still works', async () => {
  const opened = []
  const r = await swTap({ windows: [], url: '/chat#/asks', openWindow: async u => { opened.push(u) } })
  assert.deepEqual(opened, ['/chat#/asks'])
  assert.equal(r.written['mesh-pending-open /chat/pending-open'].body.url, '/chat#/asks')

  const w = win('https://pi.ts.net/chat#/asks')
  const u = await swTap({ windows: [w], url: '//evil.example.com/x' })
  assert.equal(u.written['mesh-pending-open /chat/pending-open'].body.url, '/chat')
  assert.deepEqual(w.posted, [{ type: 'open', url: '/chat' }])
  assert.deepEqual(w.navigated, ['/chat#'], 'a target without # navigates as a hash change, never a full load')

  const noCaches = win('https://pi.ts.net/chat')
  const n = await swTap({ windows: [noCaches], url: '/chat#/asks', withCaches: false })
  assert.deepEqual(n.written, {})
  assert.deepEqual([noCaches.posted.length, noCaches.focused, noCaches.navigated], [1, 1, ['/chat#/asks']])
  const opened2 = []
  await swTap({ windows: [], url: '/chat#/asks', withCaches: false, openWindow: async u => { opened2.push(u) } })
  assert.deepEqual(opened2, ['/chat#/asks'])
})
