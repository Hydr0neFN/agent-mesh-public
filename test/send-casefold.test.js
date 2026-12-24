// Case-insensitive session-name addressing: an exact name always wins; only an unknown name falls back to a
// case-insensitive match (one real name -> that one, several -> 409 ambiguous), else 404 unknown_recipient with a "did you mean" hint.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startHub } from './helpers.js'

const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'auto' } }
let n = 0
const sid = () => `aaaaaaaa-0000-4000-8000-${String(++n).padStart(12, '0')}`
async function reg(h, node, session) {
  const r = await h.call(node, 'POST', '/v1/register', { session, session_id: sid(), conversation_id: null })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return { name: session, headers: { 'x-mesh-token': r.body.token, 'x-mesh-session-id': r.body.session_id } }
}
const send = (h, s, to, text = 'hi') => h.call('mac', 'POST', '/v1/send', { to, text, from_session: 'src' }, s.headers)
const poll = async (h, s) => (await h.call('pc', 'GET', `/v1/pointers?session=${encodeURIComponent(s.name)}&wait=0`, undefined, s.headers)).body?.pointers ?? []
async function withHub(fn) {
  const h = await startHub({ nodes: NODES })
  try { await fn(h, await reg(h, 'mac', 'src')) } finally { await h.stop() }
}

test('exact name delivers to the exact name', () => withHub(async (h, src) => {
  const foo = await reg(h, 'pc', 'Foo')
  const r = await send(h, src, 'pc/Foo')
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.equal(r.body.to, 'pc/Foo')
  assert.equal((await poll(h, foo)).length, 1)
}))

test('Foo registered, send to foo -> delivered to Foo', () => withHub(async (h, src) => {
  const foo = await reg(h, 'pc', 'Foo')
  const r = await send(h, src, 'pc/foo')
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.equal(r.body.to, 'pc/Foo')
  assert.equal((await poll(h, foo)).length, 1)
}))

test('Foo and foo both live: FOO is 409 ambiguous listing both, exact foo still works', () => withHub(async (h, src) => {
  const upper = await reg(h, 'pc', 'Foo'), lower = await reg(h, 'pc', 'foo')
  const r = await send(h, src, 'pc/FOO')
  assert.equal(r.status, 409, JSON.stringify(r.body))
  assert.equal(r.body.error, 'ambiguous')
  assert.match(r.body.message, /pc\/Foo/); assert.match(r.body.message, /pc\/foo/)
  assert.deepEqual(r.body.candidates.map(c => c.name).sort(), ['pc/Foo', 'pc/foo'])
  assert.equal((await poll(h, upper)).length, 0)
  assert.equal((await poll(h, lower)).length, 0)
  const ok = await send(h, src, 'pc/foo')
  assert.equal(ok.status, 200, JSON.stringify(ok.body))
  assert.equal(ok.body.to, 'pc/foo')
  assert.equal((await poll(h, lower)).length, 1)
  assert.equal((await poll(h, upper)).length, 0)
}))

test('unknown memworker while MemoryWorker and others are live -> 404 with a did-you-mean hint', () => withHub(async (h, src) => {
  for (const name of ['MemoryWorker', 'Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon', 'Zeta']) await reg(h, 'pc', name)
  const r = await send(h, src, 'pc/memworker')
  assert.equal(r.status, 404, JSON.stringify(r.body))
  assert.equal(r.body.error, 'unknown_recipient')
  assert.match(r.body.message, /; did you mean: pc\/MemoryWorker/)
  assert.ok(r.body.candidates.map(c => c.name).includes('pc/MemoryWorker'))
  assert.ok(r.body.candidates.length <= 5)
}))

test('no close name: up to 5 live names alphabetically; no live names: no hint', () => withHub(async (h, src) => {
  const out = await send(h, src, 'pc/nobody')
  assert.equal(out.status, 404)
  assert.doesNotMatch(out.body.message, /did you mean/)
  assert.equal(out.body.candidates, undefined)
  for (const name of ['Zulu', 'Yankee', 'Xray', 'Whisky', 'Victor', 'Uniform', 'Tango']) await reg(h, 'pc', name)
  const r = await send(h, src, 'pc/qqqqqqqqqq')
  assert.equal(r.status, 404)
  assert.deepEqual(r.body.candidates.map(c => c.name), ['pc/Tango', 'pc/Uniform', 'pc/Victor', 'pc/Whisky', 'pc/Xray'])
  assert.match(r.body.message, /; did you mean: pc\/Tango, pc\/Uniform, pc\/Victor, pc\/Whisky, pc\/Xray\?$/)
}))

test('a name on another node is not a candidate', () => withHub(async (h, src) => {
  await reg(h, 'mac', 'OnlyOnMac')
  const r = await send(h, src, 'pc/onlyonmac')
  assert.equal(r.status, 404)
  assert.doesNotMatch(r.body.message, /did you mean/)
}))

test('a dormant name is matched case-insensitively', () => withHub(async (h, src) => {
  const dorm = await reg(h, 'pc', 'Sleeper')
  assert.equal((await h.call('pc', 'POST', '/v1/unregister', { session: 'Sleeper' }, dorm.headers)).status, 200)
  const r = await send(h, src, 'pc/sleeper')
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.equal(r.body.to, 'pc/Sleeper')
  if (r.status === 200) assert.equal(r.body.to, 'pc/Sleeper')
  else assert.equal(r.status, 404)
}))
