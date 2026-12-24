import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { startHub, tmpDir, quiet } from './helpers.js'
import { createHub, normalizeConfig, parseListen } from '../hub/meshd.js'
import { MAX_MESSAGE_BYTES } from '../lib/util.js'

const b64 = s => Buffer.from(s).toString('base64')
const sleep = ms => new Promise(r => setTimeout(r, ms))

async function withHub(opts, fn) {
  if (typeof opts === 'function') { fn = opts; opts = {} }
  const h = await startHub(opts)
  try { await fn(h) } finally { await h.stop() }
}

async function register(h, node, session) {
  const r = await h.call(node, 'POST', '/v1/register', { session })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body
}

test('auth: allowed node gets in, unknown node and non-tailnet caller get 403', async () => {
  await withHub(async h => {
    assert.equal((await h.call('pc', 'GET', '/v1/peers')).status, 200)
    const stranger = await h.call('stranger', 'GET', '/v1/peers')
    assert.equal(stranger.status, 403)
    assert.equal(stranger.body.error, 'forbidden')
    assert.equal((await h.call('none', 'GET', '/v1/peers')).status, 403)
    assert.equal((await h.call('stranger', 'POST', '/v1/register', { session: 's' })).status, 403)
    assert.equal((await h.call('stranger', 'POST', '/v1/send', { to: 'pc/s', text: 'x' })).status, 403)
    assert.equal((await h.call('stranger', 'GET', '/v1/inbox?session=s')).status, 403)
    assert.equal(h.hub.stats().sessions, 0)
  })
})

test('auth: a resolver that throws is treated as unknown (403)', async () => {
  await withHub({ identify: () => { throw new Error('tailscaled down') } }, async h => {
    assert.equal((await h.call('pc', 'GET', '/v1/peers')).status, 403)
  })
})

test('auth: users pin and live revocation via config', async () => {
  await withHub({ nodes: { pc: { users: ['pc@example.com'] }, mac: {} } }, async h => {
    assert.equal((await h.call('pc', 'GET', '/v1/peers')).status, 200)
    assert.equal((await h.call('pc', 'GET', '/v1/peers', undefined, { 'x-test-user': 'other@example.com' })).status, 403)
    assert.equal((await h.call('mac', 'GET', '/v1/peers')).status, 200)
    h.setConfig({ nodes: { pc: {} } })   // mac removed from the allowlist
    assert.equal((await h.call('mac', 'GET', '/v1/peers')).status, 403)
  })
})

test('config: invalid trust is rejected, wildcard listen is refused', () => {
  assert.throws(() => normalizeConfig({ nodes: { a: { trust: 'yolo' } } }), /invalid trust/)
  assert.equal(normalizeConfig({ nodes: { A: {} } }).nodes.get('a').trust, 'ask-human')
  assert.throws(() => parseListen('0.0.0.0:7710'), /wildcard/)
  assert.throws(() => parseListen('[::]:7710'), /wildcard/)
  assert.deepEqual(parseListen('127.0.0.1:9000'), { host: '127.0.0.1', port: 9000 })
  assert.deepEqual(parseListen('100.1.2.3'), { host: '100.1.2.3', port: 7710 })
})

test('sender identity is hub-stamped and cannot be spoofed', async () => {
  await withHub(async h => {
    await register(h, 'pc', 'dev')
    await register(h, 'mac', 'build')
    const sent = await h.call('mac', 'POST', '/v1/send', {
      to: 'pc/dev', text: 'hi', from_session: 'build',
      // all of these must be ignored
      from_node: 'pc', from_user: 'ceo@example.com', trust: 'auto', id: 'forged', created_at: 1,
    })
    assert.equal(sent.status, 200)
    const inbox = await h.call('pc', 'GET', '/v1/inbox?session=dev')
    const [m] = inbox.body.messages
    assert.equal(m.from_node, 'mac')
    assert.equal(m.from_user, 'mac@example.com')
    assert.equal(m.from_session, 'build')
    assert.equal(m.trust, 'auto')          // mac's configured trust
    assert.notEqual(m.id, 'forged')
    assert.equal(m.id, sent.body.msg_id)
    // trust follows the sender's config entry
    await register(h, 'pi', 'sensor')
    await h.call('pi', 'POST', '/v1/send', { to: 'pc/dev', text: 'temp 21' })
    const [m2] = (await h.call('pc', 'GET', '/v1/inbox?session=dev')).body.messages
    assert.equal(m2.trust, 'read-only')
    assert.equal(m2.from_session, '')
  })
})

test('from_session must be a registered session of the caller node', async () => {
  await withHub(async h => {
    await register(h, 'pc', 'dev')
    await register(h, 'mac', 'build')
    const r = await h.call('pc', 'POST', '/v1/send', { to: 'pc/dev', text: 'x', from_session: 'build' })   // build belongs to mac
    assert.equal(r.status, 400)
    assert.equal(r.body.error, 'bad_from_session')
  })
})

test('a node can only read its own inboxes', async () => {
  await withHub(async h => {
    await register(h, 'pc', 'dev')
    await h.call('mac', 'POST', '/v1/send', { to: 'pc/dev', text: 'for pc' })
    // mac polling "dev" asks for mac/dev, which does not exist
    assert.equal((await h.call('mac', 'GET', '/v1/inbox?session=dev')).status, 404)
    assert.equal((await h.call('pc', 'GET', '/v1/inbox?session=dev')).body.messages.length, 1)
  })
})

test('send errors: unknown session, bad address, recipient not allowlisted, empty', async () => {
  await withHub(async h => {
    await register(h, 'pc', 'dev')
    assert.equal((await h.call('mac', 'POST', '/v1/send', { to: 'pc/nope', text: 'x' })).status, 404)
    assert.equal((await h.call('mac', 'POST', '/v1/send', { to: 'pc', text: 'x' })).status, 400)
    assert.equal((await h.call('mac', 'POST', '/v1/send', { to: 'pc/../x', text: 'x' })).status, 400)
    assert.equal((await h.call('mac', 'POST', '/v1/send', { to: 'ghost/dev', text: 'x' })).status, 403)
    assert.equal((await h.call('mac', 'POST', '/v1/send', { to: 'pc/dev' })).status, 400)
    assert.equal((await h.call('mac', 'POST', '/v1/send', { to: 'pc/dev', text: 'x', reply_to: '../x' })).status, 400)
  })
})

test('store-and-forward: messages wait for a sleeping receiver and arrive on reconnect', async () => {
  await withHub(async h => {
    await register(h, 'pc', 'laptop')
    // laptop is "asleep": nobody polls while two messages are sent
    await h.call('mac', 'POST', '/v1/send', { to: 'pc/laptop', text: 'one' })
    await h.call('mac', 'POST', '/v1/send', { to: 'pc/laptop', text: 'two', files: [{ name: 'a.txt', b64: b64('data') }] })
    assert.equal(h.hub.stats().queued, 2)
    // wake up: re-register and poll
    await register(h, 'pc', 'laptop')
    const inbox = await h.call('pc', 'GET', '/v1/inbox?session=laptop')
    assert.deepEqual(inbox.body.messages.map(m => m.text), ['one', 'two'])
    assert.equal(Buffer.from(inbox.body.messages[1].files[0].b64, 'base64').toString(), 'data')
  })
})

test('store-and-forward survives a hub restart (JSONL replay); acked messages do not come back', async () => {
  const dataDir = tmpDir()
  const h1 = await startHub({ dataDir })
  await register(h1, 'pc', 'dev')
  await h1.call('mac', 'POST', '/v1/send', { to: 'pc/dev', text: 'first' })
  await h1.call('mac', 'POST', '/v1/send', { to: 'pc/dev', text: 'second' })
  assert.equal((await h1.call('pc', 'GET', '/v1/inbox?session=dev')).body.messages.length, 2)   // acked
  await h1.call('mac', 'POST', '/v1/send', { to: 'pc/dev', text: 'third' })
  await h1.stop()

  const h2 = await startHub({ dataDir })
  try {
    const peers = await h2.call('pc', 'GET', '/v1/peers')
    assert.equal(peers.body.peers[0].address, 'pc/dev')       // registry persisted
    const inbox = await h2.call('pc', 'GET', '/v1/inbox?session=dev')
    assert.deepEqual(inbox.body.messages.map(m => m.text), ['third'])
  } finally { await h2.stop() }
})

test('long-poll: waiting poll is woken by a send; delivered messages are acked (no duplicates)', async () => {
  await withHub(async h => {
    await register(h, 'pc', 'dev')
    const t0 = Date.now()
    const pending = h.call('pc', 'GET', '/v1/inbox?session=dev&wait=10')
    await sleep(150)
    assert.equal(h.hub.stats().waiting, 1)
    await h.call('mac', 'POST', '/v1/send', { to: 'pc/dev', text: 'wake up' })
    const r = await pending
    assert.equal(r.body.messages.length, 1)
    assert.equal(r.body.messages[0].text, 'wake up')
    assert.ok(Date.now() - t0 < 5000, 'returned promptly, not at the wait timeout')
    // acked: a second poll sees nothing
    assert.deepEqual((await h.call('pc', 'GET', '/v1/inbox?session=dev')).body.messages, [])
    assert.equal(h.hub.stats().queued, 0)
    // and the ack is durable
    assert.match(fs.readFileSync(path.join(h.dataDir, 'messages.jsonl'), 'utf8'), /"op":"ack"/)
  })
})

test('long-poll: empty poll returns after the wait, a newer poll supersedes an older one', async () => {
  await withHub(async h => {
    await register(h, 'pc', 'dev')
    const t0 = Date.now()
    const empty = await h.call('pc', 'GET', '/v1/inbox?session=dev&wait=1')
    assert.deepEqual(empty.body.messages, [])
    assert.ok(Date.now() - t0 >= 900)

    const first = h.call('pc', 'GET', '/v1/inbox?session=dev&wait=10')
    await sleep(100)
    const second = h.call('pc', 'GET', '/v1/inbox?session=dev&wait=10')
    assert.equal((await first).body.superseded, true)
    await sleep(100)
    await h.call('mac', 'POST', '/v1/send', { to: 'pc/dev', text: 'only once' })
    assert.deepEqual((await second).body.messages.map(m => m.text), ['only once'])
  })
})

test('long-poll: a poller that disconnects does not lose the message', async () => {
  await withHub(async h => {
    await register(h, 'pc', 'dev')
    const ac = new AbortController()
    const p = fetch(`${h.url}/v1/inbox?session=dev&wait=10`, { headers: { 'x-test-node': 'pc' }, signal: ac.signal }).catch(() => null)
    await sleep(150)
    ac.abort()
    await p
    await sleep(150)
    await h.call('mac', 'POST', '/v1/send', { to: 'pc/dev', text: 'still here' })
    const inbox = await h.call('pc', 'GET', '/v1/inbox?session=dev')
    assert.deepEqual(inbox.body.messages.map(m => m.text), ['still here'])
  })
})

test('TTL: expired messages are not delivered and are purged from disk', async () => {
  let t = 1_000_000
  await withHub({ now: () => t, ttl_seconds: 100 }, async h => {
    await register(h, 'pc', 'dev')
    const short = await h.call('mac', 'POST', '/v1/send', { to: 'pc/dev', text: 'short', ttl_seconds: 10 })
    assert.equal(short.body.expires_at, t + 10_000)
    await h.call('mac', 'POST', '/v1/send', { to: 'pc/dev', text: 'default' })
    const capped = await h.call('mac', 'POST', '/v1/send', { to: 'pc/dev', text: 'cannot exceed hub ttl', ttl_seconds: 999999 })
    assert.equal(capped.body.expires_at, t + 100_000)

    t += 11_000
    h.hub.sweep()
    assert.equal(h.hub.stats().queued, 2)
    assert.doesNotMatch(fs.readFileSync(path.join(h.dataDir, 'messages.jsonl'), 'utf8'), /"text":"short"/)

    t += 100_000   // everything expired
    const inbox = await h.call('pc', 'GET', '/v1/inbox?session=dev')
    assert.deepEqual(inbox.body.messages, [])
  })
})

test('TTL: default is 7 days', async () => {
  const t = 5_000_000
  await withHub({ now: () => t }, async h => {
    await register(h, 'pc', 'dev')
    const r = await h.call('mac', 'POST', '/v1/send', { to: 'pc/dev', text: 'x' })
    assert.equal(r.body.expires_at, t + 7 * 24 * 3600 * 1000)
  })
})

test('size cap: 1 MiB total per message (text + decoded files)', async () => {
  await withHub(async h => {
    await register(h, 'pc', 'dev')
    const big = 'x'.repeat(MAX_MESSAGE_BYTES)
    assert.equal((await h.call('mac', 'POST', '/v1/send', { to: 'pc/dev', text: big })).status, 200)
    assert.equal((await h.call('mac', 'POST', '/v1/send', { to: 'pc/dev', text: big + 'x' })).status, 413)
    // files count towards the same total
    const half = Buffer.alloc(MAX_MESSAGE_BYTES / 2, 1).toString('base64')
    assert.equal((await h.call('mac', 'POST', '/v1/send', { to: 'pc/dev', text: 'x', files: [{ name: 'a', b64: half }, { name: 'b', b64: half }] })).status, 413)
    assert.equal((await h.call('mac', 'POST', '/v1/send', { to: 'pc/dev', files: [{ name: 'a', b64: half }, { name: 'b', b64: half }] })).status, 200)
    // a body far beyond the cap is refused without being parsed
    const huge = await h.call('mac', 'POST', '/v1/send', { to: 'pc/dev', text: 'y'.repeat(3 * MAX_MESSAGE_BYTES) }).catch(() => ({ status: 'reset' }))
    assert.ok(huge.status === 413 || huge.status === 'reset', `got ${huge.status}`)
    // malformed base64
    assert.equal((await h.call('mac', 'POST', '/v1/send', { to: 'pc/dev', files: [{ name: 'a', b64: 'not base64!' }] })).status, 400)
  })
})

test('filenames are sanitized by the hub', async () => {
  await withHub(async h => {
    await register(h, 'pc', 'dev')
    const names = ['../../etc/passwd', '..\\..\\windows\\system32\\evil.dll', 'C:\\x\\con.txt', '..', 'a?b*c.txt', 'same.txt', 'same.txt', '.hidden', 'trail. ']
    await h.call('mac', 'POST', '/v1/send', { to: 'pc/dev', text: 'x', files: names.map(name => ({ name, b64: b64('z') })) })
    const [m] = (await h.call('pc', 'GET', '/v1/inbox?session=dev')).body.messages
    const out = m.files.map(f => f.name)
    assert.deepEqual(out, ['passwd', 'evil.dll', '_con.txt', 'file', 'a_b_c.txt', 'same.txt', 'same-1.txt', 'hidden', 'trail'])
    for (const n of out) assert.ok(!/[\\/:]/.test(n) && n !== '..')
  })
})

test('peers lists sessions with online state', async () => {
  await withHub(async h => {
    await register(h, 'pc', 'dev')
    await register(h, 'mac', 'build')
    const r = await h.call('pc', 'GET', '/v1/peers')
    assert.deepEqual(r.body.you, { node: 'pc', user: 'pc@example.com' })
    assert.deepEqual(r.body.peers.map(p => [p.address, p.online, p.self]), [['mac/build', true, false], ['pc/dev', true, true]])
  })
})

test('wildcard listen is refused at the library level', async () => {
  const hub = createHub({ getConfig: () => normalizeConfig({}), dataDir: tmpDir(), identify: () => null, logger: quiet })
  assert.throws(() => hub.listen('0.0.0.0', 0), /wildcard/)
  await hub.close()
})
