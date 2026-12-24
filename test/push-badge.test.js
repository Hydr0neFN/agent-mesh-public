// The badge count of a push payload (hub/push.js): a non-negative integer rides in the encrypted JSON,
// anything else is left out, and the small fallback payload keeps it. Same fake push service and
// decryptPayload approach as test/push.test.js.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import http from 'node:http'
import { tmpDir } from './helpers.js'
import { createPush, decryptPayload } from '../hub/push.js'

const sleep = ms => new Promise(r => setTimeout(r, ms))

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
    reqs, url: `http://127.0.0.1:${server.address().port}`,
    async waitFor(n, ms = 3000) { const end = Date.now() + ms; while (reqs.length < n) { if (Date.now() > end) throw new Error(`expected ${n} push request(s), got ${reqs.length}`); await sleep(15) } },
    close: () => new Promise(r => { server.closeAllConnections(); server.close(() => r()) }),
  })))
}

// one push client: the last pushed notification, decrypted
async function setup() {
  const svc = await pushService()
  const keys = phoneKeys()
  const p = createPush({ dir: tmpDir('mesh-badge-'), allowInsecure: true, perMinute: 100, perHour: 1000 })
  const subscribe = () => p.subscribe('n/mobile', { endpoint: `${svc.url}/push/one`, keys: { p256dh: keys.p256dh, auth: keys.auth } })
  assert.equal(subscribe().ok, true)
  const notify = msg => p.notify('n/mobile', { title: 'dev: finished', body: 'done', tag: 'pc/dev', url: '/chat#/peer/pc%2Fdev', ...msg })
  const last = async n => { await svc.waitFor(n); return JSON.parse(decryptPayload(svc.reqs[n - 1].body, keys.priv, keys.p256dh, keys.auth).toString()) }
  return { svc, p, notify, last, close: () => svc.close() }
}

test('badge: a non-negative integer is in the payload; zero counts', async () => {
  const x = await setup()
  try {
    assert.equal((await x.notify({ badge: 7 })).sent, 1)
    const seven = await x.last(1)
    assert.equal(seven.badge, 7)
    assert.deepEqual(Object.keys(seven).sort(), ['badge', 'body', 'tag', 'title', 'ts', 'url'])
    await x.notify({ badge: 0 })
    assert.equal((await x.last(2)).badge, 0)
  } finally { await x.close() }
})

test('badge: absent for undefined, a negative number, NaN and a non-integer', async () => {
  const x = await setup()
  try {
    let n = 0
    for (const badge of [undefined, -1, NaN, 2.5, '3', null]) {
      await x.notify({ badge })
      const msg = await x.last(++n)
      assert.equal(Object.prototype.hasOwnProperty.call(msg, 'badge'), false, String(badge))
    }
  } finally { await x.close() }
})

test('badge: clamped at 999', async () => {
  const x = await setup()
  try {
    await x.notify({ badge: 1000 })
    assert.equal((await x.last(1)).badge, 999)
    await x.notify({ badge: 999 })
    assert.equal((await x.last(2)).badge, 999)
  } finally { await x.close() }
})

test('badge: kept in the small fallback payload used when the payload is over MAX_PAYLOAD_BYTES', async () => {
  const x = await setup()
  try {
    // emoji are 4 bytes each in UTF-8, so the clipped fields still pass MAX_PAYLOAD_BYTES
    const emoji = '😀'.repeat(400)
    const r = await x.notify({ title: emoji, body: emoji, tag: emoji, url: '/' + emoji, badge: 12 })
    assert.equal(r.sent, 1)
    const msg = await x.last(1)
    assert.equal(msg.badge, 12)
    assert.equal(msg.body, '')
    assert.equal(msg.url, '/chat')
  } finally { await x.close() }
})
