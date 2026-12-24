// POST /v1/send idempotency_key: a retry of a send that reached the hub creates nothing (docs/DESIGN.md).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startHub } from './helpers.js'

const NODES = { pc: { trust: 'ask-human' }, mac: { trust: 'auto' } }
const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })
async function reg(h, node, session) {
  const r = await h.call(node, 'POST', '/v1/register', { session, session_id: `sid-${node}-${session}` })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return hdr(r.body)
}
const KEY = 'ob-0123456789abcdef'
const send = (h, hs, body) => h.call('pc', 'POST', '/v1/send', { to: 'mac/dst', text: 'hi', from_session: 'a', ...body }, hs)
const pointers = async (h, hs) => (await h.call('mac', 'GET', '/v1/pointers?session=dst', undefined, hs)).body.pointers
async function upload(h, hs, data, name) {
  const res = await fetch(`${h.url}/v1/upload?session=a&name=${name}`, { method: 'POST', headers: { 'x-test-node': 'pc', 'content-type': 'application/octet-stream', ...hs }, body: data })
  return (await res.json()).blob
}

test('idempotency: the same key twice makes one message, the second answer is the first one', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const a = await reg(h, 'pc', 'a'), d = await reg(h, 'mac', 'dst')
    const r1 = await send(h, a, { idempotency_key: KEY })
    const r2 = await send(h, a, { idempotency_key: KEY })
    assert.equal(r1.status, 200)
    assert.equal(r2.status, 200)
    assert.deepEqual(r2.body, r1.body)
    assert.equal((await pointers(h, d)).length, 1, 'one message in the inbox')
  } finally { await h.stop() }
})

test('idempotency: the retry is answered before the uploads are looked at (the first attempt consumed them)', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const a = await reg(h, 'pc', 'a'), d = await reg(h, 'mac', 'dst')
    const blob = await upload(h, a, Buffer.from('%PDF-1.4 x'), 'a.pdf')
    const files = [{ name: 'a.pdf', blob }]
    const r1 = await send(h, a, { idempotency_key: KEY, files })
    assert.equal(r1.status, 200, JSON.stringify(r1.body))
    assert.equal((await send(h, a, { files })).status, 400, 'without a key the consumed upload id is refused (unchanged)')
    const r2 = await send(h, a, { idempotency_key: KEY, files })
    assert.equal(r2.status, 200, JSON.stringify(r2.body))
    assert.equal(r2.body.msg_id, r1.body.msg_id)
    assert.equal((await pointers(h, d)).length, 1)
  } finally { await h.stop() }
})

test('idempotency: a key belongs to its sender (node + session)', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const a = await reg(h, 'pc', 'a'), b = await reg(h, 'pc', 'b'), d = await reg(h, 'mac', 'dst')
    const r1 = await send(h, a, { idempotency_key: KEY })
    const r2 = await send(h, b, { idempotency_key: KEY, from_session: 'b' })
    assert.notEqual(r2.body.msg_id, r1.body.msg_id, 'another session with the same key makes its own message')
    assert.equal((await pointers(h, d)).length, 2)
  } finally { await h.stop() }
})

test('idempotency: a bad key is a 400, no key behaves as before', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const a = await reg(h, 'pc', 'a'), d = await reg(h, 'mac', 'dst')
    for (const bad of ['short', 'x'.repeat(101), 'has space here', 'semi;colon-key', 42, '']) {
      const r = await send(h, a, { idempotency_key: bad })
      assert.equal(r.status, 400, String(bad))
      assert.equal(r.body.error, 'bad_idempotency_key')
    }
    assert.equal((await pointers(h, d)).length, 0, 'nothing was created')
    assert.equal((await send(h, a, {})).status, 200)
    assert.equal((await send(h, a, {})).status, 200)
    assert.equal((await pointers(h, d)).length, 2, 'without a key every send is a new message')
  } finally { await h.stop() }
})

test('idempotency: the key survives a hub restart, is not shown to the recipient, and goes with the message when it expires', async () => {
  let t = 1_000_000
  const h1 = await startHub({ nodes: NODES, now: () => t, ttl_seconds: 100 })
  const dataDir = h1.dataDir
  const a = await reg(h1, 'pc', 'a'), d = await reg(h1, 'mac', 'dst')
  const r1 = await send(h1, a, { idempotency_key: KEY })
  const ptr = await pointers(h1, d)
  const read = await h1.call('mac', 'POST', '/v1/read', { session: 'dst', msg_id: ptr[0].msg_id }, d)
  assert.equal(JSON.stringify(read.body).includes(KEY), false, 'the key is not part of what a recipient gets')
  await h1.stop()
  const h2 = await startHub({ nodes: NODES, dataDir, now: () => t, ttl_seconds: 100 })
  try {
    const r2 = await send(h2, a, { idempotency_key: KEY })
    assert.equal(r2.status, 200)
    assert.equal(r2.body.msg_id, r1.body.msg_id, 'rebuilt from the store')
    t += 200_000      // past the message TTL
    const r3 = await send(h2, a, { idempotency_key: KEY })
    assert.equal(r3.status, 200)
    assert.notEqual(r3.body.msg_id, r1.body.msg_id, 'an expired message no longer holds its key')
  } finally { await h2.stop() }
})

test('idempotency: two requests with one key in flight make one message', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const a = await reg(h, 'pc', 'a'), d = await reg(h, 'mac', 'dst')
    const rs = await Promise.all(Array.from({ length: 6 }, () => send(h, a, { idempotency_key: KEY })))
    assert.deepEqual(rs.map(r => r.status), [200, 200, 200, 200, 200, 200])
    assert.equal(new Set(rs.map(r => r.body.msg_id)).size, 1)
    assert.equal((await pointers(h, d)).length, 1)
  } finally { await h.stop() }
})
