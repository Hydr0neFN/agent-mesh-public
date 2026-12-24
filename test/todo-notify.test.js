// The todo reminder (hub/meshd.js notifyDueTodos + hub/todos.js dueNotify): one web push per set time through the
// push path the asks use, kept across a hub restart. The push service is mocked at the HTTP layer (as test/notify-hub.test.js).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { startHub, tmpDir } from './helpers.js'
import { decryptPayload } from '../hub/push.js'
import { createTodoStore } from '../hub/todos.js'

const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' } }
const sleep = ms => new Promise(r => setTimeout(r, ms))
const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })

function phoneKeys() {
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys()
  return { priv: ecdh.getPrivateKey(), p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') }
}
function pushService() {
  const reqs = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => { reqs.push({ body: Buffer.concat(chunks) }); res.statusCode = 201; res.end() })
  })
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({
    reqs, url: `http://127.0.0.1:${server.address().port}`,
    async waitFor(n, ms = 3000) { const end = Date.now() + ms; while (reqs.length < n) { if (Date.now() > end) throw new Error(`expected ${n} push request(s), got ${reqs.length}`); await sleep(15) } },
    close: () => new Promise(r => { server.closeAllConnections(); server.close(() => r()) }),
  })))
}

const start = (dataDir, clock, logs) => startHub({ nodes: NODES, dataDir, now: () => clock.t, hubOptions: { pushOptions: { allowInsecure: true }, logger: (_tag, msg) => logs.push(msg) } })
async function registerPhone(h, svc, keys) {
  const r = await h.call('phone', 'POST', '/v1/register', { session: 'mobile', session_id: 'sid-phone-mobile', chat: true, poll_wait_s: 0 })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  const sub = await h.call('phone', 'POST', '/v1/chat/push/subscribe', { session: 'mobile', subscription: { endpoint: `${svc.url}/push/one`, keys: { p256dh: keys.p256dh, auth: keys.auth } } }, hdr(r.body))
  assert.equal(sub.status, 200, JSON.stringify(sub.body))
}
const decrypt = (r, k) => JSON.parse(decryptPayload(r.body, k.priv, k.p256dh, k.auth).toString())
const todosFile = dir => path.join(dir, 'todos.json')
const saved = dir => JSON.parse(fs.readFileSync(todosFile(dir), 'utf8')).items
const sentLines = logs => logs.filter(l => /push-todo-sent/.test(l))
const newStore = (dataDir, clock) => createTodoStore({ file: todosFile(dataDir), now: () => clock.t })

test('a due todo sends one push, once, and the sent time is stored', async () => {
  const svc = await pushService(), keys = phoneKeys(), logs = [], dataDir = tmpDir(), clock = { t: Date.now() }
  const td = newStore(dataDir, clock).add({ title: 'Call the bank', notify_at: clock.t + 120_000 })
  const h = await start(dataDir, clock, logs)
  try {
    await registerPhone(h, svc, keys)
    h.hub.notifyDueTodos()
    await sleep(60)
    assert.equal(svc.reqs.length, 0, 'not due yet')
    clock.t += 120_000
    h.hub.notifyDueTodos()
    await svc.waitFor(1)
    const msg = decrypt(svc.reqs[0], keys)
    assert.equal(msg.title, 'Todo reminder')
    assert.equal(msg.body, 'Call the bank')
    assert.equal(msg.url, `/chat#/todo/${td.id}`)
    assert.equal(sentLines(logs).length, 1)
    assert.match(sentLines(logs)[0], new RegExp(`push-todo-sent ${td.id} phones=1`))
    const sentAt = clock.t
    clock.t += 60_000
    h.hub.notifyDueTodos(); h.hub.notifyDueTodos()
    await sleep(80)
    assert.equal(svc.reqs.length, 1, 'once per set time')
    assert.equal(saved(dataDir)[0].notified_at, sentAt)
  } finally { await h.stop(); await svc.close() }
})

test('restart: a reminder that came due while the hub was down is sent once, a sent one is not sent again', async () => {
  const svc = await pushService(), keys = phoneKeys(), logs = [], dataDir = tmpDir(), clock = { t: Date.now() }
  const store = newStore(dataDir, clock)
  const overdue = store.add({ title: 'Overdue', notify_at: clock.t + 60_000 })
  const future = store.add({ title: 'Later', notify_at: clock.t + 3600_000 })
  const first = await start(dataDir, clock, logs)
  await registerPhone(first, svc, keys)
  await first.stop()                                        // the hub is down while 'Overdue' comes due
  clock.t += 120_000
  const second = await start(dataDir, clock, logs)
  try {
    second.hub.notifyDueTodos()                             // the call the hub makes by itself at start and every tick
    await svc.waitFor(1)
    assert.equal(decrypt(svc.reqs[0], keys).body, 'Overdue')
    await second.stop()
    const third = await start(dataDir, clock, logs)
    try {
      third.hub.notifyDueTodos()
      await sleep(80)
      assert.equal(svc.reqs.length, 1, 'a restart does not repeat a sent reminder')
      clock.t += 3600_000                                   // the other one is still armed after two restarts
      third.hub.notifyDueTodos()
      await svc.waitFor(2)
      assert.equal(decrypt(svc.reqs[1], keys).body, 'Later')
      assert.deepEqual(sentLines(logs).map(l => l.split(' ')[1]), [overdue.id, future.id])
    } finally { await third.stop() }
  } finally { await svc.close() }
})

test('a changed time re-arms a sent reminder; a cleared or closed todo stays silent', async () => {
  const svc = await pushService(), keys = phoneKeys(), logs = [], dataDir = tmpDir(), clock = { t: Date.now() }
  const store = newStore(dataDir, clock)
  const a = store.add({ title: 'A', notify_at: clock.t + 1000 })
  const b = store.add({ title: 'B', notify_at: clock.t + 1000 })
  const c = store.add({ title: 'C', notify_at: clock.t + 1000 })
  store.update(b.id, { notify_at: null })
  store.setStatus(c.id, 'done')
  const h = await start(dataDir, clock, logs)
  try {
    await registerPhone(h, svc, keys)
    clock.t += 2000
    h.hub.notifyDueTodos()
    await svc.waitFor(1)
    await sleep(80)
    assert.equal(svc.reqs.length, 1)
    assert.equal(decrypt(svc.reqs[0], keys).body, 'A')
    await h.stop()
    newStore(dataDir, clock).update(a.id, { notify_at: clock.t + 5000 })   // the owner picks a new time; the hub is restarted
    const again = await start(dataDir, clock, logs)
    try {
      again.hub.notifyDueTodos()
      await sleep(80)
      assert.equal(svc.reqs.length, 1, 'the new time is not due yet')
      clock.t += 5000
      again.hub.notifyDueTodos()
      await svc.waitFor(2)
      assert.equal(decrypt(svc.reqs[1], keys).body, 'A')
    } finally { await again.stop() }
  } finally { await svc.close() }
})

test('no subscribed phone: nothing is marked sent, and the reminder goes out once a phone can be told', async () => {
  const svc = await pushService(), keys = phoneKeys(), logs = [], dataDir = tmpDir(), clock = { t: Date.now() }
  newStore(dataDir, clock).add({ title: 'Wait for a phone', notify_at: clock.t + 10 })
  const h = await start(dataDir, clock, logs)
  try {
    clock.t += 1000
    h.hub.notifyDueTodos()
    assert.equal(sentLines(logs).length, 0)
    assert.equal(saved(dataDir)[0].notified_at, undefined)
    await registerPhone(h, svc, keys)
    h.hub.notifyDueTodos()
    await svc.waitFor(1)
    assert.equal(decrypt(svc.reqs[0], keys).body, 'Wait for a phone')
  } finally { await h.stop(); await svc.close() }
})
