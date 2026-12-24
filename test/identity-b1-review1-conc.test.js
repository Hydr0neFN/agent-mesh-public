// Identity B1, review round 1 (concurrency / crash / roll-forward findings A-E), written before the fixes:
//   A  roll forward after a rollback: the old hub rebuilt the session record without conversation_id; the start-up repair must
//      re-attach the conversation that already leads this session, not create a second one (the old messages carry the old to_conv)
//   B  one register carries every known token: resume_token (newest) + resume_tokens_prev (<= 5); the hub accepts the claim when any
//      of them matches the stored hash. A refused explicit-name claim on a free name no longer ends in a NEW conversation.
//   C  lost takeover response: the same session id re-registers with a stale token -> the hub rotates and returns a fresh resume_token
//   D  crash in the middle of a takeover: name record, lease and asks agree again after the restart; the asks `rebind` op is
//      appended only after conversations.json and sessions.json are saved
//   E  a refused claim judges the name holder's liveness by the ordinary rule (55 s), only an accepted one by the 45 s rule
// Self-contained: an in-process hub on a fake clock (harness as test/identity-b1.test.js), one MCP flow test for B.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { startHub, tmpDir } from './helpers.js'
import { startMesh, startSession, until } from './acceptance/helpers.js'
import { writeLineage } from '../lib/lineage.js'

const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'auto' } }
const T0 = Date.parse('2026-10-23T10:00:00Z')
const NEVER_ISSUED = '0192d1a0-0000-7000-8000-000000000000'
const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })

const dirs = []
const tmp = prefix => { const d = tmpDir(prefix); dirs.push(d); return d }
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }) })

// A hub on a fake clock over a data dir; restart() starts a new hub process over the same files.
async function newHub(o = {}) {
  const x = { t: o.t ?? T0, dataDir: o.dataDir ?? tmp('mesh-b1r1-') }
  x.opts = { nodes: NODES, now: () => x.t, ttl_seconds: 88200, dataDir: x.dataDir }
  const wire = async () => {
    x.h = await startHub(x.opts)
    x.reg = (node, body, headers) => x.h.call(node, 'POST', '/v1/register', body, headers)
    x.peers = async () => (await x.h.call('pc', 'GET', '/v1/peers')).body.peers
    x.peer = async addr => (await x.peers()).find(p => p.address === addr)
    x.audit = () => x.h.hub.audit.list(100).reverse()
    x.ptrs = (node, session, who) => x.h.call(node, 'GET', `/v1/pointers?session=${session}&wait=0`, undefined, hdr(who))
    x.stopped = false
  }
  x.stop = async () => { if (!x.stopped) { x.stopped = true; await x.h.stop() } }
  x.restart = async () => { await x.stop(); await wire() }
  x.file = name => path.join(x.dataDir, name)
  x.json = name => JSON.parse(fs.readFileSync(x.file(name), 'utf8'))
  x.conv = id => x.json('conversations.json').conversations[id]
  await wire()
  return x
}
async function withHub(fn, o) {
  const x = await newHub(o)
  try { await fn(x) } finally { await x.stop() }
}
const A = { session: 'dev', session_id: 'sid-A', conversation_id: null, poll_wait_s: 25 }
async function baseA(x, extra = {}) {
  const r = await x.reg('pc', { ...A, ...extra })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  x.a = r.body
  return r.body
}
const claimB = (a, extra = {}) => ({ session: 'dev', session_id: 'sid-B', conversation_id: a.conversation_id, resume_token: a.resume_token, previous_session_id: 'sid-A', supersede: true, poll_wait_s: 25, ...extra })
async function sendTo(x, text) {
  if (!x.src) { const r = await x.reg('mac', { session: 'src', session_id: 'sid-src' }); assert.equal(r.status, 200); x.src = r.body }
  const r = await x.h.call('mac', 'POST', '/v1/send', { to: 'pc/dev', text, from_session: 'src' }, hdr(x.src))
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body.msg_id
}
async function phone(x) {
  const r = await x.reg('phone', { session: 'mobile', session_id: 'sid-phone', chat: true, poll_wait_s: 0 })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  x.p = r.body
}
const postAsk = async (x, who, key) => {
  const r = await x.h.call('pc', 'POST', '/v1/asks', { session: 'dev', question: `question ${key}?`, dedupe_key: key, options: ['x', 'y'], project: '/work/a' }, hdr(who))
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body.ask_id
}
const answerAsk = async (x, id) => {
  const r = await x.h.call('phone', 'POST', '/v1/chat/asks/answer', { session: 'mobile', ask_id: id, option: 0 }, hdr(x.p))
  assert.equal(r.status, 200, JSON.stringify(r.body))
}
const lastAudit = x => x.audit().at(-1)

// ---- A: roll forward after a rollback -----------------------------------------------------------------------------

// What the old hub (3ead35a) leaves behind when the session re-registers: the record without conversation_id.
function dropConversationId(x, key) {
  const s = x.json('sessions.json')
  delete s[key].conversation_id
  fs.writeFileSync(x.file('sessions.json'), JSON.stringify(s, null, 2))
}

test('B1 review A: a session record without conversation_id gets its existing conversation back (same node, name, lease), not a second one; queued messages stay reachable', async () => {
  await withHub(async x => {
    const a = await baseA(x)
    const msg = await sendTo(x, 'queued for the conversation')
    await x.stop()
    dropConversationId(x, 'pc/dev')
    await x.restart()
    const peer = await x.peer('pc/dev')
    assert.equal(peer.conversation_id, a.conversation_id, 'the record points at the conversation that already leads this session')
    assert.equal(Object.values(x.json('conversations.json').conversations).filter(c => c.name === 'dev').length, 1, 'no second conversation of pc/dev was created')
    assert.equal(x.json('sessions.json')['pc/dev'].conversation_id, a.conversation_id)
    const p = await x.ptrs('pc', 'dev', a)
    assert.equal(p.status, 200)
    assert.deepEqual(p.body.pointers.map(q => q.msg_id), [msg], 'the old message (to_conv = the old conversation) is still addressed to the holder')
    // and the resume proof of the conversation still works (token kept)
    const b = await x.reg('pc', claimB(a))
    assert.equal(b.status, 200, JSON.stringify(b.body))
    assert.equal(b.body.conversation_id, a.conversation_id)
  })
})

test('B1 review A: a record that was offline stays offline with its lease ended (dormant) when its conversation is re-attached', async () => {
  await withHub(async x => {
    const a = await baseA(x)
    const un = await x.h.call('pc', 'POST', '/v1/unregister', { session: 'dev' }, hdr(a))
    assert.equal(un.status, 200)
    const endedAt = x.conv(a.conversation_id).lease_ended_at
    assert.ok(endedAt !== null, 'unregister ended the lease')
    await x.stop()
    dropConversationId(x, 'pc/dev')
    await x.restart()
    assert.equal(x.json('sessions.json')['pc/dev'].conversation_id, a.conversation_id)
    assert.equal(Object.keys(x.json('conversations.json').conversations).length, 1)
    assert.ok(x.conv(a.conversation_id).lease_ended_at !== null, 'still dormant')
  })
})

test('B1 review A: a conversation led by another session id is not re-attached (a new tokenless one is created, the other one untouched)', async () => {
  await withHub(async x => {
    const a = await baseA(x)
    await x.stop()
    const s = x.json('sessions.json')
    delete s['pc/dev'].conversation_id
    s['pc/dev'].session_id = 'sid-OTHER'
    fs.writeFileSync(x.file('sessions.json'), JSON.stringify(s, null, 2))
    await x.restart()
    const peer = await x.peer('pc/dev')
    assert.notEqual(peer.conversation_id, a.conversation_id)
    assert.equal(Object.keys(x.json('conversations.json').conversations).length, 2)
    assert.equal(x.conv(a.conversation_id).lease.session_id, 'sid-A', 'the other conversation is untouched')
  })
})

// ---- B: all known tokens in one register ---------------------------------------------------------------------------

async function twoGenerations(x) {
  const a = await baseA(x)
  const b = (await x.reg('pc', claimB(a))).body       // takeover: the token rotates, A's token no longer matches the hub's hash
  assert.ok(b.resume_token && b.resume_token !== a.resume_token)
  return { a, b }
}

test('B1 review B: the claim is valid when ANY of resume_token / resume_tokens_prev matches the stored hash (a replica that only knows an earlier token)', async () => {
  const primary = tmp('mesh-b1r1-p-'), replica = tmp('mesh-b1r1-r-')
  const x = await newHub({ dataDir: primary })
  try {
    const a = await baseA(x)
    fs.cpSync(primary, replica, { recursive: true })              // the replica was taken before the succession
    x.t += 1000
    const b = (await x.reg('pc', claimB(a))).body
    await x.stop()
    x.t += 60_000
    const y = await newHub({ dataDir: replica, t: x.t })
    try {
      // B's lineage: newest token T2, earlier T1 (the replica only knows T1). Explicit name (derived: false), one request.
      const r = await y.reg('pc', { session: 'dev', session_id: 'sid-B', derived: false, conversation_id: a.conversation_id, resume_token: b.resume_token, resume_tokens_prev: [a.resume_token], previous_session_id: 'sid-A' })
      assert.equal(r.status, 200, JSON.stringify(r.body))
      assert.equal(r.body.conversation_id, a.conversation_id, 'the same conversation, not a new one')
      assert.equal(r.body.lease.session_id, 'sid-B')
      assert.ok(r.body.resume_token && r.body.resume_token !== a.resume_token && r.body.resume_token !== b.resume_token, 'a fresh token is issued')
    } finally { await y.stop() }
  } finally { await x.stop() }
})

test('B1 review B: a rotated token never matches the CURRENT hash (resume_tokens_prev does not weaken the proof); an empty list changes nothing', async () => {
  await withHub(async x => {
    const { a, b } = await twoGenerations(x)
    x.t += 120_000                                               // B offline: the name is free, only the proof can fail
    const stale = await x.reg('pc', { session: 'dev', session_id: 'sid-C', conversation_id: a.conversation_id, resume_token: a.resume_token, resume_tokens_prev: [a.resume_token, 'x'.repeat(43)], previous_session_id: 'sid-B', supersede: true })
    assert.equal(stale.status, 200, JSON.stringify(stale.body))
    assert.notEqual(stale.body.conversation_id, a.conversation_id, 'the rotated token continues nothing: a conversation of its own')
    assert.equal(x.audit().filter(e => e.action === 'identity.resume_refused').at(-1)?.result, 'bad_token')
    assert.equal(x.conv(a.conversation_id).lease.session_id, 'sid-B', 'the conversation did not move')
    assert.ok(b.resume_token)
  })
  await withHub(async x => {
    const { b } = await twoGenerations(x)
    x.t += 120_000
    // the current token still works, with an empty list
    const ok = await x.reg('pc', { session: 'dev', session_id: 'sid-D', conversation_id: b.conversation_id, resume_token: b.resume_token, resume_tokens_prev: [], previous_session_id: 'sid-B', supersede: true })
    assert.equal(ok.status, 200, JSON.stringify(ok.body))
    assert.equal(ok.body.conversation_id, b.conversation_id)
  })
})

test('B1 review B: resume_tokens_prev must be an array of at most 5 strings of 1 to 200 characters (400 bad_request otherwise); null is absent', async () => {
  await withHub(async x => {
    const a = await baseA(x)
    const bad = ['x', 7, {}, [1], [''], ['y'.repeat(201)], ['a', 'b', 'c', 'd', 'e', 'f'], [null], [['t']]]
    for (const v of bad) {
      const r = await x.reg('pc', claimB(a, { resume_tokens_prev: v }))
      assert.equal(r.status, 400, `${JSON.stringify(v).slice(0, 40)} -> ${r.status} ${JSON.stringify(r.body)}`)
      assert.equal(r.body.error, 'bad_request')
    }
    const five = ['a', 'b', 'c', 'd', 'e']
    assert.equal((await x.reg('pc', claimB(a, { session_id: 'sid-B1', resume_tokens_prev: five, supersede: true }))).status, 200, 'five are fine')
    assert.equal((await x.reg('pc', { ...A, session: 'ops', session_id: 'sid-O', resume_tokens_prev: null })).status, 200, 'null is absent')
  })
})

test('B1 review B: a conversation without a token accepts no token at all, earlier ones included', async () => {
  await withHub(async x => {
    const a = await baseA(x, { conversation_id: undefined })        // a client from before B1: a tokenless conversation
    assert.equal(a.resume_token, undefined)
    const r = await x.reg('pc', { session: 'dev', session_id: 'sid-B', conversation_id: a.conversation_id, resume_tokens_prev: ['x'.repeat(43)], previous_session_id: 'sid-A', supersede: true })
    assert.equal(r.status, 409, JSON.stringify(r.body))             // refused (live holder) -> the name is busy
    assert.equal(x.audit().filter(e => e.action === 'identity.resume_refused').at(-1)?.result, 'bad_token')
  })
})

test('B1 review B (MCP flow): an explicit-name session whose newest token is unknown to the hub but an earlier one matches resumes the SAME conversation, in one register', { timeout: 120000 }, async () => {
  const m = await startMesh({ pages: false })
  const home = tmp('mesh-b1r1-home-')
  const cfg = tmp('mesh-b1r1-cfg-')
  const sidA = randomUUID(), sidB = randomUUID()
  let s
  try {
    const call = (method, p, body, h) => m.call('pc', method, p, body, h)
    const a = (await call('POST', '/v1/register', { session: 'xname', session_id: sidA, conversation_id: null, derived: false })).body
    assert.ok(a.resume_token, 'A has a conversation and a token')
    assert.equal((await call('POST', '/v1/unregister', { session: 'xname' }, hdr(a))).status, 200)
    // B's lineage record: newest token the hub does not know (a rotation it never saw), the hub's token as the earlier one
    writeLineage(home, 'xname', { session_id: sidB, pid: process.pid, cwd: process.cwd(), predecessor: sidA, conversation_id: a.conversation_id, resume_token: 'N'.repeat(43), resume_tokens_prev: [a.resume_token] })
    s = await startSession({ hubUrls: m.nodeUrl('pc'), home, session: 'xname', sessionId: sidB, env: { CLAUDE_CONFIG_DIR: cfg } })
    const peer = await until(async () => (await m.call('mac', 'GET', '/v1/peers')).body.peers.find(p => p.address === 'pc/xname' && p.session_id === sidB), 'B registered as pc/xname', 30000)
    assert.equal(peer.conversation_id, a.conversation_id, 'the same conversation (a new one would mean the earlier token was never tried)')
    const rec = await until(() => { try { const r = JSON.parse(fs.readFileSync(path.join(home, 'sessions', 'xname.json'), 'utf8')); return r.session_id === sidB && r.conversation_id === a.conversation_id && r.resume_token !== 'N'.repeat(43) && r } catch { return false } }, 'lineage record follows the conversation')
    assert.ok(rec.resume_token && rec.resume_token !== 'N'.repeat(43), 'the hub issued a fresh token')
    assert.ok([...(rec.resume_tokens_prev ?? [])].includes(a.resume_token), 'the history keeps the earlier tokens')
  } finally {
    if (s) await s.close().catch(() => {})
    await m.stop().catch(() => {})
    for (const d of [home, cfg]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 })
  }
})

// ---- C: lost takeover response -------------------------------------------------------------------------------------

test('B1 review C: B\'s claim succeeded but B never saw the response; B re-registers with the same session id and the old token -> a fresh resume_token, and a later restart with it resumes', async () => {
  await withHub(async x => {
    const a = await baseA(x)
    const body = claimB(a)
    assert.equal((await x.reg('pc', body)).status, 200)             // the response is "lost"
    x.t += 60_000                                                   // B is not online any more
    const again = await x.reg('pc', body)                           // B retries with what its lineage has (A's token)
    assert.equal(again.status, 200, JSON.stringify(again.body))
    assert.equal(again.body.conversation_id, a.conversation_id)
    assert.equal(again.body.lease.epoch, 2, 'no new epoch: it is the same lease')
    assert.ok(again.body.resume_token && again.body.resume_token !== a.resume_token, 'a fresh token comes back so the client has a valid one')
    x.t += 60_000
    const restart = await x.reg('pc', { session: 'dev', session_id: 'sid-B2', conversation_id: a.conversation_id, resume_token: again.body.resume_token, previous_session_id: 'sid-B', supersede: true })
    assert.equal(restart.status, 200, JSON.stringify(restart.body))
    assert.equal(restart.body.conversation_id, a.conversation_id, 'the restart resumed the conversation with the token it was given')
  })
})

test('B1 review C: no token is issued when the presented one matches, for a client from before B1, or for a stale token on a live holder without the session token', async () => {
  await withHub(async x => {
    const a = await baseA(x)
    x.t += 60_000
    const same = await x.reg('pc', { ...A, conversation_id: a.conversation_id, resume_token: a.resume_token })
    assert.equal(same.status, 200)
    assert.equal(same.body.resume_token, undefined, 'the matching token stays valid, nothing is rotated')
    const legacy = await x.reg('pc', { session: 'dev', session_id: 'sid-A' }, hdr(same.body))
    assert.equal(legacy.status, 200)
    assert.equal(legacy.body.resume_token, undefined, 'a client without the conversation fields gets none')
    // a live holder re-registered by the public session id alone is still refused
    const imp = await x.reg('pc', { ...A, conversation_id: a.conversation_id, resume_token: 'Z'.repeat(43) })
    assert.equal(imp.status, 409, JSON.stringify(imp.body))
    assert.equal(x.conv(a.conversation_id).epoch, 1)
  })
})

test('B1 review C: the token that was rotated is the only change: it is accepted once and the old one stops working', async () => {
  await withHub(async x => {
    const a = await baseA(x)
    await x.reg('pc', claimB(a))
    x.t += 60_000
    const again = (await x.reg('pc', claimB(a))).body
    x.t += 60_000
    const old = await x.reg('pc', { session: 'dev', session_id: 'sid-C', conversation_id: a.conversation_id, resume_token: a.resume_token, previous_session_id: 'sid-B', supersede: true })
    assert.notEqual(old.body.conversation_id, a.conversation_id, 'the superseded token continues nothing')
    assert.ok(again.resume_token)
  })
})

// ---- D: crash in the middle of a takeover ---------------------------------------------------------------------------

// A holds pc/dev with an open ask the owner already answered; the takeover by B runs; then the files are put back the way a
// crash after (or before) the individual writes leaves them.
async function crashScenario(x, { keep }) {
  await phone(x)
  const a = await baseA(x)
  const ask = await postAsk(x, a, 'k1')
  await answerAsk(x, ask)
  const snap = Object.fromEntries(['sessions.json', 'conversations.json', 'asks.jsonl'].map(f => [f, fs.readFileSync(x.file(f), 'utf8')]))
  const b = (await x.reg('pc', claimB(a))).body
  assert.equal(b.lease.epoch, 2)
  await x.stop()
  for (const f of ['sessions.json', 'conversations.json', 'asks.jsonl']) if (!keep.includes(f)) fs.writeFileSync(x.file(f), snap[f])
  await x.restart()
  return { a, b, ask }
}

test('B1 review D: crash after conversations.json, before sessions.json: the record is authoritative; A keeps its lease, its ask and can unregister', async () => {
  await withHub(async x => {
    const { a, ask } = await crashScenario(x, { keep: ['conversations.json', 'asks.jsonl'] })
    const c = x.conv(a.conversation_id)
    assert.equal(c.lease.session_id, 'sid-A', 'the lease follows the record')
    assert.equal(c.epoch, 2, 'the epoch never goes back')
    assert.equal((await x.peer('pc/dev')).session_id, 'sid-A')
    assert.equal((await x.ptrs('pc', 'dev', a)).status, 200)
    const cons = await x.h.call('pc', 'POST', '/v1/asks/consume', { session: 'dev', ask_id: ask }, hdr(a))
    assert.equal(cons.status, 200, `A consumes its own ask: ${JSON.stringify(cons.body)}`)
    const un = await x.h.call('pc', 'POST', '/v1/unregister', { session: 'dev' }, hdr(a))
    assert.equal(un.status, 200)
    assert.ok(x.conv(a.conversation_id).lease_ended_at !== null, 'the conversation went dormant')
  })
})

test('B1 review D: crash before both files (the asks log kept its rebind op): everything is A\'s again, the ask included', async () => {
  await withHub(async x => {
    const { a, ask } = await crashScenario(x, { keep: ['asks.jsonl'] })
    const c = x.conv(a.conversation_id)
    assert.equal(c.lease.session_id, 'sid-A')
    assert.equal(c.epoch, 1)
    assert.equal((await x.peer('pc/dev')).session_id, 'sid-A')
    const cons = await x.h.call('pc', 'POST', '/v1/asks/consume', { session: 'dev', ask_id: ask }, hdr(a))
    assert.equal(cons.status, 200, `A consumes its own ask: ${JSON.stringify(cons.body)}`)
    const un = await x.h.call('pc', 'POST', '/v1/unregister', { session: 'dev' }, hdr(a))
    assert.equal(un.status, 200)
    assert.ok(x.conv(a.conversation_id).lease_ended_at !== null)
    // the restart is idempotent: nothing moves on a second start
    await x.restart()
    assert.equal(x.conv(a.conversation_id).lease.session_id, 'sid-A')
  })
})

test('B1 review D: the asks rebind op is appended only after conversations.json and sessions.json are saved', async () => {
  await withHub(async x => {
    const a = await baseA(x)
    await postAsk(x, a, 'k1')
    // sessions.json cannot be written (a directory in its place): the takeover fails after the lease moved in memory
    fs.renameSync(x.file('sessions.json'), x.file('sessions.json.bak'))
    fs.mkdirSync(x.file('sessions.json'))
    const r = await x.reg('pc', claimB(a))
    assert.notEqual(r.status, 200, 'the register failed on the save')
    const rebinds = fs.readFileSync(x.file('asks.jsonl'), 'utf8').split('\n').filter(l => l.includes('"op":"rebind"'))
    assert.deepEqual(rebinds, [], 'no rebind op was logged before the state was durable')
    fs.rmSync(x.file('sessions.json'), { recursive: true, force: true })
    fs.renameSync(x.file('sessions.json.bak'), x.file('sessions.json'))
  })
})

test('B1 review D: a rebind that did reach the log is applied once and replaying it again changes nothing (restart twice)', async () => {
  await withHub(async x => {
    await phone(x)
    const a = await baseA(x)
    const ask = await postAsk(x, a, 'k1')
    const b = (await x.reg('pc', claimB(a))).body
    await x.restart()
    await x.restart()
    const g = await x.h.call('pc', 'GET', `/v1/asks/get?session=dev&ask_id=${ask}&project=%2Fwork%2Fa`, undefined, hdr({ session_id: 'sid-B', token: b.token }))
    assert.equal(g.status, 200)
    await answerAsk(x, ask)
    const cons = await x.h.call('pc', 'POST', '/v1/asks/consume', { session: 'dev', ask_id: ask }, hdr({ session_id: 'sid-B', token: b.token }))
    assert.equal(cons.status, 200, JSON.stringify(cons.body))
  })
})

// ---- E: a refused claim does not shorten the holder's liveness window -------------------------------------------------

test('B1 review E: a bogus conversation_id does not take the name from a holder the hub still calls online (45-55 s); a VALID claim keeps the 46 s rule', { todo: 'blocked: the fix turns 3 existing identity-b1.test.js tests red (see the handoff)' }, async () => {
  await withHub(async x => {
    const a = await baseA(x)
    x.t += 46_000
    const bogus = await x.reg('pc', { session: 'dev', session_id: 'sid-X', conversation_id: NEVER_ISSUED })
    assert.equal(bogus.status, 409, JSON.stringify(bogus.body))
    assert.equal(bogus.body.error, 'name_taken')
    assert.equal((await x.ptrs('pc', 'dev', a)).status, 200, 'A still holds the name')
    assert.equal((await x.peer('pc/dev')).session_id, 'sid-A')
    // the valid claim at 46 s: the holder is silent for the succession rule
    const ok = await x.reg('pc', claimB(a))
    assert.equal(ok.status, 200, JSON.stringify(ok.body))
    assert.equal(ok.body.conversation_id, a.conversation_id)
  })
})

test('B1 review E: a claim with a wrong token (refused) on a name whose holder is within 55 s is name_taken too', { todo: 'blocked: the fix turns 3 existing identity-b1.test.js tests red (see the handoff)' }, async () => {
  await withHub(async x => {
    const a = await baseA(x)
    x.t += 46_000
    const r = await x.reg('pc', claimB(a, { resume_token: 'W'.repeat(43) }))
    assert.equal(r.status, 409, JSON.stringify(r.body))
    assert.equal(lastAudit(x).result, 'bad_token')
    assert.equal((await x.peer('pc/dev')).session_id, 'sid-A')
  })
})
