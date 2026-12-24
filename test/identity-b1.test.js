// Identity Phase B, sub-phase B1, hub level (checklist rows 1, 2, 2b.7, 3, 4, 6), written from the test plan
// the test plan before the implementation: every test here is red on 137f2d9.
// The title of each test starts with "B1 ..."; the plan row id is in a `// row x.y` comment above it.
// Cross-node transfer was removed by the owner (rows 2b.1-2b.6, 2b.8, 2b.9 are not written); 2b.7 is kept.
// Rows 5 and the replica rows are in identity-b1-migration.test.js, the MCP flow rows in identity-b1-flow.test.js.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { startHub, tmpDir } from './helpers.js'
import * as meshd from '../hub/meshd.js'
import { DEFAULT_RENOTIFY_MS, MAX_NOTIFY_RUNS } from '../hub/delivery.js'

// ---- shared fixtures (plan "Shared fixtures") ----------------------------------------------------------------

const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'auto' } }
const T0 = Date.parse('2026-10-23T10:00:00Z')
const H = 3600_000
const UUID7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const TOKEN = /^[A-Za-z0-9_-]{43,}$/               // >= 32 random bytes, base64url
const NEVER_ISSUED = '0192d1a0-0000-7000-8000-000000000000'
const REASONS = ['bad_token', 'unknown_conversation', 'predecessor_mismatch', 'no_proof', 'no_token', 'other_node', 'bad_transfer', 'moved']
const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })
const ts48 = id => parseInt(id.replace(/-/g, '').slice(0, 12), 16)   // UUIDv7 unix-ms prefix
const reasonsIn = result => REASONS.filter(r => new RegExp(`(?<![a-z_])${r}(?![a-z_])`).test(String(result)))

const dirs = []
const tmp = () => { const d = tmpDir('mesh-b1-'); dirs.push(d); return d }
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }) })
const allFiles = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? allFiles(path.join(dir, e.name)) : [path.join(dir, e.name)])
const readAll = dir => allFiles(dir).map(f => fs.readFileSync(f, 'utf8')).join('\n')
const lineCount = f => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).length : 0)

// A hub on a fake clock: x.t is the clock, x.h the hub (plan: startHub({ nodes, now: clock, ttl_seconds: 88200 })).
async function newHub(o = {}) {
  const x = { t: o.t ?? T0, lines: [] }
  x.hubOpts = { nodes: NODES, now: () => x.t, ttl_seconds: 88200, hubOptions: { logger: (tag, m) => x.lines.push(`${tag} ${m}`) }, ...o.hub }
  x.h = await startHub(x.hubOpts)
  x.reg = (node, body, headers) => x.h.call(node, 'POST', '/v1/register', body, headers)
  x.audit = () => x.h.hub.audit.list(100).reverse()                // oldest first (as test/control.test.js)
  x.ptrs = (node, session, who) => x.h.call(node, 'GET', `/v1/pointers?session=${session}&wait=0`, undefined, hdr(who))
  x.read = (node, session, who, id) => x.h.call(node, 'POST', '/v1/read', { session, msg_id: id }, hdr(who))
  x.peers = async () => (await x.h.call('pc', 'GET', '/v1/peers')).body.peers
  x.peer = async addr => (await x.peers()).find(p => p.address === addr)
  x.stop = async () => { if (!x.stopped) { x.stopped = true; await x.h.stop() } }
  return x
}
async function withHub(fn, o) {
  const x = await newHub(o)
  try { await fn(x) } finally { await x.stop() }
}
// Base conversation "A" on pc/dev (B1-aware: conversation_id null)
async function base(x, extra = {}) {
  const r = await x.reg('pc', { session: 'dev', session_id: 'sid-A', conversation_id: null, local_address: 'uds://./pipe/LOCAL/cc-A', ...extra })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.match(String(r.body.conversation_id), UUID7, 'register returns a hub-issued UUIDv7 conversation_id')
  assert.match(String(r.body.resume_token), TOKEN, 'register returns a resume_token')
  x.a = r.body; x.convA = r.body.conversation_id; x.tokA = r.body.resume_token
  return x
}
// A valid same-node claim body for "B"
const claimB = (x, extra = {}) => ({ session: 'dev', session_id: 'sid-B', conversation_id: x.convA, resume_token: x.tokA, previous_session_id: 'sid-A', supersede: true, local_address: 'uds://./pipe/LOCAL/cc-B', ...extra })
async function claim(x, extra) {
  const b = await x.reg('pc', claimB(x, extra))
  assert.equal(b.status, 200, JSON.stringify(b.body))
  x.b = b.body; x.tokB = b.body.resume_token
  return b.body
}
async function srcSession(x) {
  const r = await x.reg('mac', { session: 'src', session_id: 'sid-src' })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  x.src = r.body
  return r.body
}
// mac/src sends to a pc session; returns the msg id
async function send(x, text, to = 'pc/dev') {
  if (!x.src) await srcSession(x)
  const r = await x.h.call('mac', 'POST', '/v1/send', { to, text, from_session: 'src' }, hdr(x.src))
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body.msg_id
}
const receipt = async (x, id) => (await x.h.call('mac', 'GET', `/v1/status?session=src&msg_id=${id}`, undefined, hdr(x.src))).body
async function phone(x) {
  const r = await x.reg('phone', { session: 'mobile', session_id: 'sid-phone', chat: true, poll_wait_s: 0 })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  x.p = r.body
  return r.body
}
const phoneAsks = async x => (await x.h.call('phone', 'GET', '/v1/chat/asks?session=mobile', undefined, hdr(x.p))).body.asks
const askOf = (x, who, key, extra = {}) => x.h.call('pc', 'POST', '/v1/asks', { session: 'dev', question: `question ${key}?`, dedupe_key: key, options: ['x', 'y'], project: '/work/a', ...extra }, hdr(who))
async function postAsk(x, who, key) {
  const r = await askOf(x, who, key)
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body.ask_id
}
async function answerAsk(x, id) {
  const r = await x.h.call('phone', 'POST', '/v1/chat/asks/answer', { session: 'mobile', ask_id: id, option: 0 }, hdr(x.p))
  assert.equal(r.status, 200, JSON.stringify(r.body))
}
const getAsk = (x, who, id, session = 'dev', node = 'pc') => x.h.call(node, 'GET', `/v1/asks/get?session=${session}&ask_id=${id}&project=%2Fwork%2Fa`, undefined, hdr(who))
const listAsks = (x, who, session = 'dev', node = 'pc') => x.h.call(node, 'GET', `/v1/asks?session=${session}&scope=session`, undefined, hdr(who))
const lastAudit = x => x.audit().at(-1)
function assertRefused(x, reason, target = 'pc/dev') {
  const e = lastAudit(x)
  assert.ok(e, 'an audit entry was written')
  assert.equal(e.action, 'identity.resume_refused', `last audit entry: ${JSON.stringify(e)}`)
  assert.equal(e.target, target)
  assert.deepEqual(reasonsIn(e.result), [reason], `audit result: ${e.result}`)
}
// "silent" holder: the fake clock passes the A2 FRESH_MS (45 s) with no calls from the holder
const goSilent = x => { x.t += 46_000 }
// "offline": advance 60 s per step until /v1/peers shows the address offline (at most 60 steps)
async function goOffline(x, addr) {
  for (let i = 0; i < 60; i++) {
    if ((await x.peer(addr))?.online === false) return
    x.t += 60_000
  }
  assert.equal((await x.peer(addr))?.online, false, `${addr} went offline`)
}

// ---- row 1: conversation_id + resume_token ---------------------------------------------------------------------

// row 1.1
test('B1 register: a new session gets a hub-issued UUIDv7 conversation_id and a random resume_token', async () => {
  await withHub(async x => {
    const r = await x.reg('pc', { session: 'dev', session_id: 'sid-A', conversation_id: null })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.match(String(r.body.conversation_id), UUID7, 'register returns a conversation_id')
    assert.equal(ts48(r.body.conversation_id), T0, 'the UUIDv7 time prefix is the hub clock')
    assert.match(String(r.body.resume_token), TOKEN, 'register returns a resume_token')
    assert.deepEqual(r.body.lease, { session_id: 'sid-A', epoch: 1, local_address: null })
  })
})

// row 1.2
test('B1 register: ids and tokens are unique per session; the same session_id re-registering keeps its conversation and gets no new token', async () => {
  await withHub(async x => {
    const a = (await x.reg('pc', { session: 'dev', session_id: 'sid-A', conversation_id: null })).body
    const o = (await x.reg('pc', { session: 'ops', session_id: 'sid-O', conversation_id: null })).body
    assert.match(String(a.conversation_id), UUID7, 'register returns a conversation_id')
    assert.match(String(o.conversation_id), UUID7)
    assert.notEqual(a.conversation_id, o.conversation_id)
    assert.match(String(a.resume_token), TOKEN)
    assert.match(String(o.resume_token), TOKEN)
    assert.notEqual(a.resume_token, o.resume_token)
    const again = await x.reg('pc', { session: 'dev', session_id: 'sid-A' }, hdr(a))
    assert.equal(again.status, 200, JSON.stringify(again.body))
    assert.equal(again.body.conversation_id, a.conversation_id)
    assert.equal('resume_token' in again.body, false, 'no new token on a plain re-register')
    assert.equal(again.body.lease?.epoch, 1)
  })
})

// row 1.3
test('B1 register: the hub stores only a hash of the resume_token, never the token', async () => {
  const dataDir = tmp()
  const x = await newHub({ hub: { dataDir } })
  try {
    await base(x)
    await send(x, 'one message')
    await x.stop()
    const all = readAll(dataDir)
    assert.ok(!all.includes(x.tokA), 'the token is nowhere in the data dir')
    assert.ok(fs.readFileSync(path.join(dataDir, 'sessions.json'), 'utf8').includes(x.convA), 'sessions.json carries the conversation_id')
  } finally { await x.stop() }
})

// row 1.4
test('B1 register: a malformed conversation_id or resume_token is a 400', async () => {
  await withHub(async x => {
    const bad = [
      ...[123, '', 'x'.repeat(101), {}].map(v => ({ conversation_id: v })),
      { conversation_id: null, resume_token: 5 },
    ]
    for (const extra of bad) {
      const r = await x.reg('pc', { session: 'dev', session_id: 'sid-X', ...extra })
      assert.equal(r.status, 400, `${JSON.stringify(extra)}: ${JSON.stringify(r.body)}`)
      assert.equal(r.body.error, 'bad_request', JSON.stringify(extra))
    }
    assert.equal(await x.peer('pc/dev'), undefined, 'nothing was registered')
  })
})

// ---- row 2: proof of succession (same node) --------------------------------------------------------------------

// row 2.1
test('B1 succession: same node + valid token + previous_session_id = lease holder + supersede -> the conversation continues with epoch 2', async () => {
  await withHub(async x => {
    await base(x); await phone(x)
    const m1 = await send(x, 'm1')
    const askBefore = (await phoneAsks(x)).map(a => a.ask_id)
    const b = await x.reg('pc', claimB(x))
    assert.equal(b.status, 200, JSON.stringify(b.body))
    assert.equal(b.body.conversation_id, x.convA)
    assert.deepEqual(b.body.lease, { session_id: 'sid-B', epoch: 2, local_address: 'uds://./pipe/LOCAL/cc-B' })
    assert.match(String(b.body.resume_token), TOKEN, 'the takeover issues a new token')
    assert.notEqual(b.body.resume_token, x.tokA)
    assert.ok((await x.ptrs('pc', 'dev', b.body)).body.pointers.some(p => p.msg_id === m1), 'B gets the unread message')
    assert.deepEqual((await phoneAsks(x)).map(a => a.ask_id), askBefore, 'same node: no phone ask')
  })
})

// row 2.2
test('B1 succession: a silent (not live) holder is succeeded without supersede', async () => {
  await withHub(async x => {
    await base(x)
    goSilent(x)
    const b = await x.reg('pc', claimB(x, { supersede: undefined }))
    assert.equal(b.status, 200, JSON.stringify(b.body))
    assert.equal(b.body.conversation_id, x.convA)
    assert.equal(b.body.lease?.epoch, 2)
  })
})

// row 2.3
test('B1 succession refused: bad token / foreign token / unknown conversation / predecessor mismatch / no token -> new conversation, nothing inherited, audited', async () => {
  const cases = [
    ['a bad token', { resume_token: 'A'.repeat(43) }, 'bad_token'],
    ['a foreign token', c => ({ resume_token: c.tokC }), 'bad_token'],
    ['an unknown conversation', { conversation_id: NEVER_ISSUED }, 'unknown_conversation'],
    ['a predecessor mismatch', { previous_session_id: 'sid-X' }, 'predecessor_mismatch'],
    ['no token', { resume_token: undefined }, 'no_token'],
  ]
  for (const [what, spec, reason] of cases) {
    await withHub(async x => {
      await base(x)
      const c = (await x.reg('pc', { session: 'ops', session_id: 'sid-C', conversation_id: null })).body
      x.tokC = c.resume_token
      const m1 = await send(x, 'm1')
      const k1 = await postAsk(x, x.a, 'k1')
      goSilent(x)
      const b = await x.reg('pc', claimB(x, typeof spec === 'function' ? spec(x) : spec))
      assert.equal(b.status, 200, `${what}: ${JSON.stringify(b.body)}`)
      assert.match(String(b.body.conversation_id), UUID7, `${what}: a new conversation_id`)
      assert.notEqual(b.body.conversation_id, x.convA, `${what}: nothing is inherited`)
      assert.equal(b.body.lease?.epoch, 1, what)
      assert.ok(!(await x.ptrs('pc', 'dev', b.body)).body.pointers.some(p => p.msg_id === m1), `${what}: m1 not inherited`)
      assert.ok(!(await listAsks(x, b.body)).body.asks.some(a => a.ask_id === k1), `${what}: k1 not inherited`)
      assertRefused(x, reason)
      // A's conversation unchanged (lead's resolution): the refused claimant took the free name as a NEW conversation; it goes
      // silent, then a valid claim for the ORIGINAL conversation from a fresh session id still succeeds with the next epoch
      goSilent(x)
      const r = await x.reg('pc', { session: 'dev', session_id: 'sid-R', conversation_id: x.convA, resume_token: x.tokA, previous_session_id: 'sid-A', local_address: 'uds://./pipe/LOCAL/cc-R' })
      assert.equal(r.status, 200, `${what}: ${JSON.stringify(r.body)}`)
      assert.equal(r.body.conversation_id, x.convA, `${what}: the refused claim changed nothing of A's conversation`)
      assert.equal(r.body.lease?.epoch, 2, what)
    })
  }
})

// row 2.4
test('B1 succession refused: a live holder without supersede (no lineage proof) keeps the name and the conversation', async () => {
  await withHub(async x => {
    await base(x)
    const r = await x.reg('pc', claimB(x, { supersede: undefined }))
    assert.equal(r.status, 409, JSON.stringify(r.body))
    assert.equal(r.body.error, 'name_taken')
    assertRefused(x, 'no_proof')
    assert.equal((await x.ptrs('pc', 'dev', x.a)).status, 200)
    const row = await x.peer('pc/dev')
    assert.equal(row.session_id, 'sid-A')
    assert.equal(row.epoch, 1, 'peers rows carry the epoch')
  })
})

// row 2.5
test('B1 succession: the old token is invalid after a takeover (rotation)', async () => {
  await withHub(async x => {
    await base(x)
    await claim(x)
    const stale = await x.reg('pc', { session: 'dev', session_id: 'sid-C', conversation_id: x.convA, resume_token: x.tokA, previous_session_id: 'sid-B', supersede: true })
    assert.equal(stale.status, 409, JSON.stringify(stale.body))
    assert.equal(stale.body.error, 'name_taken')
    assertRefused(x, 'bad_token')
    const ok = await x.reg('pc', { session: 'dev', session_id: 'sid-C', conversation_id: x.convA, resume_token: x.tokB, previous_session_id: 'sid-B', supersede: true })
    assert.equal(ok.status, 200, JSON.stringify(ok.body))
    assert.equal(ok.body.conversation_id, x.convA)
    assert.equal(ok.body.lease?.epoch, 3)
  })
})

// row 2.9
test('B1 transition: a conversation registered by a pre-B1 MCP (no conversation_id key) gets no token and accepts the A2 proof once', async () => {
  await withHub(async x => {
    const l = (await x.reg('pc', { session: 'dev', session_id: 'sid-L', derived: true, renotify_ms: 300000, poll_wait_s: 0 })).body
    assert.match(String(l.conversation_id), UUID7, 'a pre-B1 register still gets a conversation_id')
    assert.equal('resume_token' in l, false, 'but no resume_token')
    const m1 = await send(x, 'm1')
    const b = await x.reg('pc', { session: 'dev', session_id: 'sid-B', conversation_id: null, previous_session_id: 'sid-L', supersede: true })
    assert.equal(b.status, 200, JSON.stringify(b.body))
    assert.equal(b.body.conversation_id, l.conversation_id)
    assert.equal(b.body.lease?.epoch, 2)
    assert.match(String(b.body.resume_token), TOKEN, 'the one-time transition issues a token')
    assert.ok((await x.ptrs('pc', 'dev', b.body)).body.pointers.some(p => p.msg_id === m1), 'B gets the unread message')
    const c = await x.reg('pc', { session: 'dev', session_id: 'sid-C', previous_session_id: 'sid-B', supersede: true })
    assert.equal(c.status, 409, JSON.stringify(c.body))
    assert.equal(c.body.error, 'name_taken')
    assertRefused(x, 'no_token')
    const row = await x.peer('pc/dev')
    assert.deepEqual([row.session_id, row.epoch], ['sid-B', 2])
  })
})

// row 2.10
test('B1 transition: the one-time A2 proof is same-node only and never posts a phone ask', async () => {
  await withHub(async x => {
    await phone(x)
    const l = (await x.reg('pc', { session: 'dev', session_id: 'sid-L', derived: true, renotify_ms: 300000, poll_wait_s: 0 })).body
    assert.match(String(l.conversation_id), UUID7, 'a conversation_id exists')
    const m = await x.reg('mac', { session: 'dev', session_id: 'sid-M', conversation_id: null, previous_session_id: 'sid-L', supersede: true })
    assert.equal(m.status, 200, JSON.stringify(m.body))
    assert.equal(m.body.address, 'mac/dev')
    assert.match(String(m.body.conversation_id), UUID7)
    assert.notEqual(m.body.conversation_id, l.conversation_id)
    assert.deepEqual(await phoneAsks(x), [], 'no phone ask')
    const b = await x.reg('pc', { session: 'dev', session_id: 'sid-B', conversation_id: null, previous_session_id: 'sid-L', supersede: true })
    assert.equal(b.status, 200, JSON.stringify(b.body))
    assert.equal(b.body.conversation_id, l.conversation_id, 'the transition was not used up by the other node')
  })
})

// ---- row 2b.7: another node never inherits --------------------------------------------------------------------

// row 2b.7
test('B1 cross-node: a claimant on another node without the phone flow never inherits, even with the resume token and an offline holder', async () => {
  await withHub(async x => {
    await base(x); await phone(x)
    const m1 = await send(x, 'm1')
    const kO = await postAsk(x, x.a, 'kO')
    await goOffline(x, 'pc/dev')
    const askBefore = (await phoneAsks(x)).map(a => a.ask_id)
    const m = await x.reg('mac', { session: 'dev', session_id: 'sid-M', conversation_id: x.convA, resume_token: x.tokA, previous_session_id: 'sid-A', supersede: true })
    assert.equal(m.status, 200, JSON.stringify(m.body))
    assert.equal(m.body.address, 'mac/dev')
    assert.match(String(m.body.conversation_id), UUID7)
    assert.notEqual(m.body.conversation_id, x.convA)
    assert.notEqual((await x.read('mac', 'dev', m.body, m1)).status, 200, 'sid-M cannot read m1')
    assert.ok(!(await listAsks(x, m.body, 'dev', 'mac')).body.asks.some(a => a.ask_id === kO), 'no kO')
    assert.deepEqual((await phoneAsks(x)).map(a => a.ask_id), askBefore, 'no phone ask')
    assertRefused(x, 'other_node', 'mac/dev')
    const back = await x.reg('pc', claimB(x, { supersede: undefined }))
    assert.equal(back.status, 200, JSON.stringify(back.body))
    assert.equal(back.body.conversation_id, x.convA, 'A can still resume on its own node')
  })
})

// ---- row 3: lease + fencing ------------------------------------------------------------------------------------

// row 3.1
test('B1 lease: each takeover bumps the epoch; peers show conversation_id and epoch', async () => {
  await withHub(async x => {
    await base(x)
    assert.equal(x.a.lease?.epoch, 1)
    const b = await claim(x)
    assert.equal(b.lease?.epoch, 2)
    const c = await x.reg('pc', { session: 'dev', session_id: 'sid-C', conversation_id: x.convA, resume_token: x.tokB, previous_session_id: 'sid-B', supersede: true })
    assert.equal(c.status, 200, JSON.stringify(c.body))
    assert.equal(c.body.lease?.epoch, 3)
    const row = await x.peer('pc/dev')
    assert.deepEqual({ session_id: row.session_id, conversation_id: row.conversation_id, epoch: row.epoch }, { session_id: 'sid-C', conversation_id: x.convA, epoch: 3 })
  })
})

// row 3.2
test('B1 lease: a fork (a second claimant naming the old holder after a takeover) gets a new conversation', async () => {
  await withHub(async x => {
    await base(x)
    await claim(x)
    goSilent(x)
    const f = await x.reg('pc', { session: 'dev', session_id: 'sid-F', conversation_id: x.convA, resume_token: x.tokA, previous_session_id: 'sid-A' })
    assert.equal(f.status, 200, JSON.stringify(f.body))
    assert.match(String(f.body.conversation_id), UUID7)
    assert.notEqual(f.body.conversation_id, x.convA)
    const e = lastAudit(x)
    assert.equal(e?.action, 'identity.resume_refused', JSON.stringify(e))
    const rs = reasonsIn(e.result)
    assert.ok(rs.length === 1 && ['predecessor_mismatch', 'bad_token'].includes(rs[0]), `audit result: ${e.result}`)
    // lease of convA still sid-B epoch 2 (lead's resolution): F took the free name as a NEW conversation; it goes silent, then a
    // valid claim for convA naming the lease holder B (token tokB) from a fresh session id gets epoch 3 = 2 + 1
    goSilent(x)
    const r = await x.reg('pc', { session: 'dev', session_id: 'sid-R', conversation_id: x.convA, resume_token: x.tokB, previous_session_id: 'sid-B', local_address: 'uds://./pipe/LOCAL/cc-R' })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(r.body.conversation_id, x.convA, 'the refused fork changed nothing of the lease or token of convA')
    assert.equal(r.body.lease?.epoch, 3)
  })
})

// row 3.3
test('B1 fencing: the superseded process gets no new deliveries and is told who superseded it', async () => {
  await withHub(async x => {
    await base(x)
    const k1 = await postAsk(x, x.a, 'k1')
    const b = await claim(x)
    const m2 = await send(x, 'm2')
    const old = await x.ptrs('pc', 'dev', x.a)
    assert.equal(old.status, 409, JSON.stringify(old.body))
    assert.equal(old.body.error, 'superseded')
    assert.equal(old.body.superseded_by, 'sid-B', 'the superseded process is told who superseded it')
    assert.ok((await x.ptrs('pc', 'dev', b)).body.pointers.some(p => p.msg_id === m2), 'B gets m2')
    const ask = await getAsk(x, x.a, k1)
    assert.equal(ask.status, 409, JSON.stringify(ask.body))
    assert.equal(ask.body.error, 'superseded')
  })
})

// row 3.4
test('B1 fencing: consume, withdraw, mark read, ack, ask_post, send and reply of the superseded process are refused with stale_epoch and change nothing', async () => {
  await withHub(async x => {
    await base(x); await phone(x)
    const k1 = await postAsk(x, x.a, 'k1')
    const k2 = await postAsk(x, x.a, 'k2')
    await answerAsk(x, k2)
    const m1 = await send(x, 'm1 text')
    const b = await claim(x)
    const A = hdr(x.a)
    const calls = {
      consume: () => x.h.call('pc', 'POST', '/v1/asks/consume', { session: 'dev', ask_id: k2 }, A),
      withdraw: () => x.h.call('pc', 'POST', '/v1/asks/withdraw', { session: 'dev', ask_id: k1 }, A),
      read: () => x.h.call('pc', 'POST', '/v1/read', { session: 'dev', msg_id: m1 }, A),
      ack: () => x.h.call('pc', 'POST', '/v1/pointers/ack', { session: 'dev', msg_id: m1, kind: 'message', ok: true }, A),
      ask_post: () => askOf(x, x.a, 'k9', { question: 'a new question from the old process?' }),
      send: () => x.h.call('pc', 'POST', '/v1/send', { to: 'mac/src', text: 'x', from_session: 'dev' }, A),
      reply: () => x.h.call('pc', 'POST', '/v1/reply', { session: 'dev', msg_id: m1, text: 'r' }, A),
    }
    for (const [name, call] of Object.entries(calls)) {
      const r = await call()
      assert.equal(r.status, 409, `${name}: ${JSON.stringify(r.body)}`)
      assert.equal(r.body.error, 'stale_epoch', `${name}: ${JSON.stringify(r.body)}`)
      assert.equal(r.body.superseded_by, 'sid-B', name)
    }
    assert.equal((await getAsk(x, b, k2)).body.status, 'answered', 'k2 still answered')
    assert.equal((await getAsk(x, b, k1)).body.status, 'open', 'k1 still open')
    const read = await x.read('pc', 'dev', b, m1)
    assert.equal(read.status, 200, JSON.stringify(read.body))
    assert.equal(read.body.message.text, 'm1 text')
    assert.ok(!JSON.stringify((await listAsks(x, b)).body.asks).includes('a new question from the old process?'), 'no k9 ask')
    assert.equal((await x.ptrs('mac', 'src', x.src)).body.pointers.length, 0, 'mac/src received nothing')
  })
})

// row 3.5
test('B1 fencing: the superseded process cannot regain the lease with its old credentials', async () => {
  await withHub(async x => {
    await base(x)
    const b = await claim(x)
    const back = await x.reg('pc', { session: 'dev', session_id: 'sid-A', conversation_id: x.convA, resume_token: x.tokA, previous_session_id: 'sid-B', supersede: true }, hdr(x.a))
    assert.equal(back.status, 409, JSON.stringify(back.body))
    assert.equal(back.body.error, 'name_taken')
    assertRefused(x, 'bad_token')
    const again = await x.reg('pc', { session: 'dev', session_id: 'sid-B' }, hdr(b))
    assert.equal(again.status, 200, JSON.stringify(again.body))
    assert.equal(again.body.lease?.session_id, 'sid-B')
    assert.equal(again.body.lease?.epoch, 2)
  })
})

// row 3.6
test('B1 fencing survives a hub restart', async () => {
  const dataDir = tmp()
  const x = await newHub({ hub: { dataDir } })
  let y
  try {
    await base(x); await phone(x)
    const k2 = await postAsk(x, x.a, 'k2')
    await answerAsk(x, k2)
    const b = await claim(x)
    await x.stop()
    y = await newHub({ t: x.t, hub: { dataDir } })
    const stale = await y.h.call('pc', 'POST', '/v1/asks/consume', { session: 'dev', ask_id: k2 }, hdr(x.a))
    assert.equal(stale.status, 409, JSON.stringify(stale.body))
    assert.equal(stale.body.error, 'stale_epoch')
    const again = await y.reg('pc', { session: 'dev', session_id: 'sid-B' }, hdr(b))
    assert.equal(again.status, 200, JSON.stringify(again.body))
    assert.equal(again.body.conversation_id, x.convA)
    assert.equal(again.body.lease?.epoch, 2)
  } finally { await x.stop(); await y?.stop() }
})

// ---- row 4: inheritance ----------------------------------------------------------------------------------------

// Setup (plan "withInheritance"): phase 1 at T0, phase 2 25 h later.
async function inheritance(x) {
  await phone(x)
  await base(x)
  const ids = {}
  ids.mE = await send(x, 'mE text')
  ids.kX = await postAsk(x, x.a, 'kX')
  x.t = T0 + 25 * H
  assert.equal((await receipt(x, ids.mE)).state, 'expired', 'sanity: mE expired')
  const re = await x.reg('mac', { session: 'src', session_id: 'sid-src' }, hdr(x.src))
  assert.equal(re.status, 200, JSON.stringify(re.body))
  x.src = re.body
  assert.equal((await getAsk(x, x.a, ids.kX)).body.status, 'expired', 'sanity: kX expired')
  // phase 2: A registers again (same conversation)
  const again = await x.reg('pc', { session: 'dev', session_id: 'sid-A' }, hdr(x.a))
  assert.equal(again.status, 200, JSON.stringify(again.body))
  assert.equal(again.body.conversation_id, x.convA)
  x.a = again.body
  const A = () => hdr(x.a)
  ids.mQ = await send(x, 'mQ text')
  ids.mN = await send(x, 'mN text')
  await x.ptrs('pc', 'dev', x.a)
  assert.equal((await x.h.call('pc', 'POST', '/v1/pointers/ack', { session: 'dev', msg_id: ids.mN, kind: 'message', ok: true }, A())).status, 200)
  ids.mU = await send(x, 'mU text')
  let undelivered = false
  for (let i = 0; i < MAX_NOTIFY_RUNS + 1 && !undelivered; i++) {
    await x.ptrs('pc', 'dev', x.a)
    await x.h.call('pc', 'POST', '/v1/pointers/ack', { session: 'dev', msg_id: ids.mU, kind: 'message', ok: false }, A())
    undelivered = (await receipt(x, ids.mU)).state === 'undelivered'
    if (!undelivered) x.t += DEFAULT_RENOTIFY_MS
  }
  assert.ok(undelivered, 'sanity: mU reached undelivered')
  ids.mR = await send(x, 'mR text')
  assert.equal((await x.read('pc', 'dev', x.a, ids.mR)).status, 200)
  ids.kO = await postAsk(x, x.a, 'kO')
  ids.kA = await postAsk(x, x.a, 'kA'); await answerAsk(x, ids.kA)
  ids.kC = await postAsk(x, x.a, 'kC'); await answerAsk(x, ids.kC)
  assert.equal((await x.h.call('pc', 'POST', '/v1/asks/consume', { session: 'dev', ask_id: ids.kC }, A())).status, 200)
  ids.kW = await postAsk(x, x.a, 'kW')
  assert.equal((await x.h.call('pc', 'POST', '/v1/asks/withdraw', { session: 'dev', ask_id: ids.kW }, A())).status, 200)
  ids.readMR = (await x.read('pc', 'dev', x.a, ids.mR)).status
  ids.readME = (await x.read('pc', 'dev', x.a, ids.mE)).status
  return ids
}

// row 4.1
test('B1 inheritance: unread messages (queued, notified, undelivered) move to the new lease; read and expired do not', async () => {
  await withHub(async x => {
    const ids = await inheritance(x)
    const b = await claim(x)
    const ptr = (await x.ptrs('pc', 'dev', b)).body.pointers.map(p => p.msg_id)
    assert.ok(ptr.includes(ids.mQ), 'ptrs(B) includes mQ')
    assert.ok(!ptr.includes(ids.mR) && !ptr.includes(ids.mE), 'ptrs(B) excludes mR and mE')
    for (const [k, text] of [['mQ', 'mQ text'], ['mN', 'mN text'], ['mU', 'mU text']]) {
      const r = await x.read('pc', 'dev', b, ids[k])
      assert.equal(r.status, 200, `${k}: ${JSON.stringify(r.body)}`)
      assert.equal(r.body.message.text, text, k)
    }
    assert.equal((await x.read('pc', 'dev', b, ids.mR)).status, ids.readMR, 'mR as for A')
    assert.equal((await x.read('pc', 'dev', b, ids.mE)).status, ids.readME, 'mE as for A')
    assert.equal((await receipt(x, ids.mR)).state, 'read')
    assert.equal((await receipt(x, ids.mE)).state, 'expired')
  })
})

// row 4.2
test('B1 inheritance: open and answered asks move and stay usable; consumed, withdrawn, expired stay as they were', async () => {
  await withHub(async x => {
    const ids = await inheritance(x)
    const b = await claim(x)
    const list = (await listAsks(x, b)).body.asks
    assert.deepEqual(Object.fromEntries(list.map(a => [a.ask_id, a.status])), { [ids.kO]: 'open', [ids.kA]: 'answered' })
    assert.equal((await getAsk(x, b, ids.kC)).body.status, 'consumed')
    assert.equal((await getAsk(x, b, ids.kW)).body.status, 'withdrawn')
    assert.equal((await getAsk(x, b, ids.kX)).body.status, 'expired')
    const c = await x.h.call('pc', 'POST', '/v1/asks/consume', { session: 'dev', ask_id: ids.kA }, hdr(b))
    assert.deepEqual([c.status, c.body.status], [200, 'consumed'])
    const w = await x.h.call('pc', 'POST', '/v1/asks/withdraw', { session: 'dev', ask_id: ids.kO }, hdr(b))
    assert.deepEqual([w.status, w.body.status], [200, 'withdrawn'])
  })
})

// row 4.3
test('B1 inheritance: the move is one log op per store and survives a restart', async () => {
  const dataDir = tmp()
  const x = await newHub({ hub: { dataDir } })
  let y
  try {
    const ids = await inheritance(x)
    const msgs = path.join(dataDir, 'messages.jsonl'), asks = path.join(dataDir, 'asks.jsonl')
    const before = [lineCount(msgs), lineCount(asks)]
    const b = await claim(x)
    const after = [lineCount(msgs), lineCount(asks)]
    assert.ok(after[0] - before[0] <= 1 && after[1] - before[1] <= 1, `each store grew by at most one line: ${before} -> ${after}`)
    await x.stop()
    y = await newHub({ t: x.t, hub: { dataDir } })
    const again = await y.reg('pc', { session: 'dev', session_id: 'sid-B' }, hdr(b))
    assert.equal(again.status, 200, JSON.stringify(again.body))
    assert.equal((await y.read('pc', 'dev', again.body, ids.mQ)).status, 200, 'B reads mQ after the restart')
    const list = (await listAsks(y, again.body)).body.asks
    assert.deepEqual(list.map(a => a.ask_id).sort(), [ids.kO, ids.kA].sort())
    const stale = await y.h.call('pc', 'POST', '/v1/asks/consume', { session: 'dev', ask_id: ids.kA }, hdr(x.a))
    assert.equal(stale.status, 409, JSON.stringify(stale.body))
    assert.equal(stale.body.error, 'stale_epoch')
  } finally { await x.stop(); await y?.stop() }
})

// row 4.4
test('B1 inheritance: a moved ask still expires on its TTL', async () => {
  await withHub(async x => {
    const ids = await inheritance(x)
    const b = await claim(x)
    assert.equal((await getAsk(x, b, ids.kO)).body.status, 'open', 'inherited, not yet expired')
    assert.equal((await x.ptrs('pc', 'dev', b)).status, 200)
    x.t += 24 * H + 1000
    assert.equal((await getAsk(x, b, ids.kO)).body.status, 'expired')
  })
})

// row 4.5
test('B1 dormancy: unregister ends only the lease; asks stay, unread messages stay queued, a later resume inherits them', async () => {
  await withHub(async x => {
    const ids = await inheritance(x)
    const w = (await x.reg('pc', { session: 'watch', session_id: 'sid-W', conversation_id: null })).body
    const un = await x.h.call('pc', 'POST', '/v1/unregister', { session: 'dev' }, hdr(x.a))
    assert.equal(un.status, 200, JSON.stringify(un.body))
    assert.equal((await getAsk(x, w, ids.kO, 'watch')).body.status, 'open')
    assert.equal((await getAsk(x, w, ids.kA, 'watch')).body.status, 'answered')
    const mD = await send(x, 'mD text')
    assert.equal((await receipt(x, mD)).state, 'queued')
    assert.equal((await x.peer('pc/dev')).online, false)
    x.t += 3600_000
    const b = await x.reg('pc', claimB(x, { supersede: undefined }))
    assert.equal(b.status, 200, JSON.stringify(b.body))
    assert.equal(b.body.conversation_id, x.convA)
    assert.equal(b.body.lease?.epoch, 2)
    assert.equal((await x.read('pc', 'dev', b.body, ids.mQ)).status, 200, 'B reads mQ')
    assert.equal((await x.read('pc', 'dev', b.body, mD)).status, 200, 'B reads mD')
    assert.deepEqual((await listAsks(x, b.body)).body.asks.map(a => a.ask_id).sort(), [ids.kO, ids.kA].sort())
    assert.deepEqual(x.audit().filter(e => e.action === 'ask.expire' && e.result === 'session_gone'), [], 'no session_gone expiry')
  })
})

// row 4.6
test('B1 dormancy: a dormant conversation is dropped DORMANT_CONVERSATION_MS after its last lease ended, not before', async () => {
  assert.equal(meshd.DORMANT_CONVERSATION_MS, 604800000, 'hub/meshd.js exports DORMANT_CONVERSATION_MS = 7 days')
  const DORM = meshd.DORMANT_CONVERSATION_MS
  const run = async (delta, check) => withHub(async x => {
    await base(x)
    const tU = x.t
    assert.equal((await x.h.call('pc', 'POST', '/v1/unregister', { session: 'dev' }, hdr(x.a))).status, 200)
    x.t = tU + DORM + delta
    const b = await x.reg('pc', claimB(x, { supersede: undefined }))
    assert.equal(b.status, 200, JSON.stringify(b.body))
    check(x, b.body)
  })
  await run(-1000, (x, b) => assert.equal(b.conversation_id, x.convA, 'not yet dropped'))
  await run(1000, (x, b) => {
    assert.notEqual(b.conversation_id, x.convA, 'dropped')
    assertRefused(x, 'unknown_conversation')
  })
})

// row 4.7 is in test/asks.test.js and test/phone-asks.test.js (the updated existing tests)

// ---- row 6: back-compat ----------------------------------------------------------------------------------------

// row 6.1
test('B1 back-compat: a client without conversation fields is assigned one and name-addressed sends keep working', async () => {
  await withHub(async x => {
    await srcSession(x)
    const r = await x.reg('pc', { session: 'dev', session_id: 'sid-L', derived: true, renotify_ms: 300000, poll_wait_s: 0 })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.match(String(r.body.conversation_id), UUID7, 'a conversation_id is assigned')
    assert.equal('resume_token' in r.body, false)
    const id = await send(x, 'hello old client')
    assert.ok((await x.ptrs('pc', 'dev', r.body)).body.pointers.some(p => p.msg_id === id))
    const read = await x.read('pc', 'dev', r.body, id)
    assert.equal(read.status, 200, JSON.stringify(read.body))
    assert.equal(read.body.message.text, 'hello old client')
    assert.equal((await receipt(x, id)).state, 'read')
  })
})
