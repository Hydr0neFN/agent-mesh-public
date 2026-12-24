// Identity B1, review round 2 (hub side), written before the fixes:
//   H1  start-up repair, record without conversation_id and no conversation matching its session id (an older hub ran on the migrated
//       dir and the session restarted with a NEW session id): the name's messages and asks follow the new conversation, the old
//       conversation's lease ends
//   H2  the messages.jsonl patches of a registration (and of a name change / merge) are appended only after conversations.json and
//       sessions.json are saved; a pending message addressed to a conversation nobody knows follows the name's holder on start
//   H3  crash in an accepted takeover (sessions.json not written): the reconcile moves the lease back AND the token with it, so the
//       client's retry with its own token resumes
//   H5  the lost-takeover-response rotation needs the PREVIOUS resume token (prev_token_hash): a credential-less or wrong-token register
//       with a (public) session id gets no resume_token and rotates nothing
//   H6  a conversation no session record points to and whose lease never ended gets its lease ended on start
// Self-contained: an in-process hub on a fake clock over a data dir (harness as test/identity-b1-review1-conc.test.js).
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { startHub, tmpDir } from './helpers.js'

const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'auto' } }
const T0 = Date.parse('2026-10-23T10:00:00Z')
const DAY = 86_400_000
const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })

const dirs = []
const tmp = prefix => { const d = tmpDir(prefix); dirs.push(d); return d }
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }) })

async function newHub(o = {}) {
  const x = { t: o.t ?? T0, dataDir: o.dataDir ?? tmp('mesh-b1r2-') }
  x.opts = { nodes: NODES, now: () => x.t, ttl_seconds: 88200, dataDir: x.dataDir }
  const wire = async () => {
    x.h = await startHub(x.opts)
    x.reg = (node, body, headers) => x.h.call(node, 'POST', '/v1/register', body, headers)
    x.peers = async () => (await x.h.call('pc', 'GET', '/v1/peers')).body.peers
    x.peer = async addr => (await x.peers()).find(p => p.address === addr)
    x.stopped = false
  }
  x.stop = async () => { if (!x.stopped) { x.stopped = true; await x.h.stop() } }
  x.restart = async () => { await x.stop(); await wire() }
  x.file = name => path.join(x.dataDir, name)
  x.json = name => JSON.parse(fs.readFileSync(x.file(name), 'utf8'))
  x.convs = () => x.json('conversations.json').conversations
  x.conv = id => x.convs()[id]
  // the message records as messages.jsonl replays them
  x.msgs = () => {
    const out = new Map()
    for (const l of fs.readFileSync(x.file('messages.jsonl'), 'utf8').split('\n').filter(Boolean)) {
      const r = JSON.parse(l)
      if (r.op === 'msg') out.set(r.msg.id, { ...r.msg })
      else if (r.op === 'set' && out.get(r.id)) Object.assign(out.get(r.id), r.patch)
    }
    return out
  }
  // run fn while the rename of a file whose name ends in `crashAt` throws once (the process "dies" there); -> the data dir as it was
  // left, copied to a fresh directory
  x.crashAt = async (crashAt, fn) => {
    const ren = fs.renameSync
    let armed = true
    fs.renameSync = (a, b) => { if (armed && String(b).endsWith(crashAt)) { armed = false; throw new Error('CRASH') } return ren(a, b) }
    try { await fn() } finally { fs.renameSync = ren }
    assert.equal(armed, false, `${crashAt} was never written`)
    const snap = tmp('mesh-b1r2-snap-')
    fs.cpSync(x.dataDir, snap, { recursive: true })
    return snap
  }
  await wire()
  return x
}
async function withHub(fn, o) {
  const x = await newHub(o)
  try { await fn(x) } finally { await x.stop() }
}
// a hub over a crashed disk: another instance over the snapshot, same clock
async function over(x, snap) {
  await x.stop()
  x.dataDir = snap
  x.opts.dataDir = snap
  await x.restart()
}
async function register(x, body, node = 'pc', headers) {
  const r = await x.reg(node, body, headers)
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body
}
async function sendTo(x, to, text) {
  if (!x.src) x.src = await register(x, { session: 'src', session_id: 'sid-src' }, 'mac')
  const r = await x.h.call('mac', 'POST', '/v1/send', { to, text, from_session: 'src' }, hdr(x.src))
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body.msg_id
}
const read = (x, who, msgId, session = 'dev') => x.h.call('pc', 'POST', '/v1/read', { session, msg_id: msgId }, hdr(who))
const unregister = (x, who, session = 'dev') => x.h.call('pc', 'POST', '/v1/unregister', { session }, hdr(who))
const postAsk = async (x, who, key) => {
  const r = await x.h.call('pc', 'POST', '/v1/asks', { session: 'dev', question: `question ${key}?`, dedupe_key: key, options: ['x', 'y'], project: '/work/a' }, hdr(who))
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body.ask_id
}
const appendMsgPatch = (x, id, patch) => fs.appendFileSync(x.file('messages.jsonl'), JSON.stringify({ op: 'set', id, patch }) + '\n')

// ---- H1 ---------------------------------------------------------------------------------------------------------------

test('H1: record without conversation_id, new session id, no conversation matches: the name\'s messages and asks follow the new conversation; the old conversation\'s lease ends', async () => {
  await withHub(async x => {
    const a = await register(x, { session: 'dev', session_id: 'sid-A', conversation_id: null, poll_wait_s: 25 })
    const msg = await sendTo(x, 'pc/dev', 'queued for dev')
    const ask = await postAsk(x, a, 'k1')
    await unregister(x, a)
    await x.stop()
    // what an older hub leaves when the session restarts with a new session id: the record, without conversation_id
    const s = x.json('sessions.json')
    delete s['pc/dev'].conversation_id
    s['pc/dev'].session_id = 'sid-A2'
    fs.writeFileSync(x.file('sessions.json'), JSON.stringify(s, null, 2))
    await x.restart()
    const peer = await x.peer('pc/dev')
    assert.ok(peer.conversation_id && peer.conversation_id !== a.conversation_id, 'a new conversation leads the record')
    assert.notEqual(x.conv(a.conversation_id).lease_ended_at, null, 'the old conversation is not lease-open any more')
    assert.equal(x.conv(peer.conversation_id).lease.session_id, 'sid-A2')
    x.t += 120_000
    const b = await register(x, { session: 'dev', session_id: 'sid-A2', conversation_id: peer.conversation_id })
    assert.equal(b.conversation_id, peer.conversation_id)
    const rd = await read(x, b, msg)
    assert.equal(rd.status, 200, `the name's message is readable after the restart: ${JSON.stringify(rd.body)}`)
    const g = await x.h.call('pc', 'GET', `/v1/asks/get?session=dev&ask_id=${ask}`, undefined, hdr(b))
    assert.equal(g.status, 200, `the name's ask follows the new conversation: ${JSON.stringify(g.body)}`)
    assert.equal(x.msgs().get(msg).to_conv, peer.conversation_id)
  })
})

// ---- H2 ---------------------------------------------------------------------------------------------------------------

// A offline (clean close), a message queued for it; sid-A2 registers the name again (an ordinary registration: no claim).
async function ordinaryReRegistration(x) {
  const a = await register(x, { session: 'dev', session_id: 'sid-A', conversation_id: null })
  const msg = await sendTo(x, 'pc/dev', 'queued for dev')
  assert.equal((await unregister(x, a)).status, 200)
  x.t += 120_000
  return { a, msg, body: { session: 'dev', session_id: 'sid-A2', conversation_id: null } }
}

for (const crashAt of ['conversations.json', 'sessions.json']) {
  test(`H2: crash in an ordinary re-registration (rename of ${crashAt} fails): the name's message still reaches the name after the restart`, async () => {
    await withHub(async x => {
      const { a, msg, body } = await ordinaryReRegistration(x)
      const snap = await x.crashAt(crashAt, async () => { const r = await x.reg('pc', body); assert.equal(r.status, 500, JSON.stringify(r.body)) })
      await over(x, snap)
      assert.equal(x.msgs().get(msg).to_conv, a.conversation_id, 'the disk still says the conversation the record names')
      const b = await register(x, body)
      const rd = await read(x, b, msg)
      assert.equal(rd.status, 200, `readable after the retry: ${JSON.stringify(rd.body)}`)
    })
  })
}

test('H2: the patches are on disk once the register returned (not lost by the deferral)', async () => {
  await withHub(async x => {
    const { msg, body } = await ordinaryReRegistration(x)
    const b = await register(x, body)
    assert.equal(x.msgs().get(msg).to_conv, b.conversation_id)
    await x.restart()
    assert.equal((await read(x, b, msg)).status, 200)
  })
})

test('H2: crash in a takeover with a name change (sessions.json not written): the message still addresses the old name', async () => {
  await withHub(async x => {
    const a = await register(x, { session: 'dev', session_id: 'sid-A', conversation_id: null })
    const msg = await sendTo(x, 'pc/dev', 'queued for dev')
    x.t += 60_000
    const claim = { session: 'dev2', session_id: 'sid-B', conversation_id: a.conversation_id, resume_token: a.resume_token, previous_session_id: 'sid-A', supersede: true }
    const snap = await x.crashAt('sessions.json', async () => { const r = await x.reg('pc', claim); assert.equal(r.status, 500, JSON.stringify(r.body)) })
    await over(x, snap)
    assert.equal(x.msgs().get(msg).to_session, 'dev', 'the name change never reached the log')
    const again = await register(x, { session: 'dev', session_id: 'sid-A', conversation_id: a.conversation_id, resume_token: a.resume_token }, 'pc', hdr(a))
    const rd = await read(x, again, msg)
    assert.equal(rd.status, 200, JSON.stringify(rd.body))
  })
})

test('H2: a pending message whose conversation nobody knows follows the conversation that holds the name on start', async () => {
  await withHub(async x => {
    const a = await register(x, { session: 'dev', session_id: 'sid-A', conversation_id: null })
    const msg = await sendTo(x, 'pc/dev', 'queued for dev')
    await x.stop()
    appendMsgPatch(x, msg, { to_conv: '0192d1a0-0000-7000-8000-00000000dead' })
    await x.restart()
    assert.equal(x.msgs().get(msg).to_conv, a.conversation_id, 're-addressed on disk')
    const rd = await read(x, a, msg)
    assert.equal(rd.status, 200, JSON.stringify(rd.body))
  })
})

// ---- H3 ---------------------------------------------------------------------------------------------------------------

test('H3: crash in an accepted takeover (sessions.json not written): the lease goes back with its token; the client\'s retry resumes the conversation and reads the message', async () => {
  await withHub(async x => {
    const a = await register(x, { session: 'dev', session_id: 'sid-1', conversation_id: null })
    const msg = await sendTo(x, 'pc/dev', 'queued for dev')
    x.t += 60_000
    const body = { session: 'dev', session_id: 'sid-2', conversation_id: a.conversation_id, resume_token: a.resume_token, previous_session_id: 'sid-1' }
    const snap = await x.crashAt('sessions.json', async () => { const r = await x.reg('pc', body); assert.equal(r.status, 500, JSON.stringify(r.body)) })
    await over(x, snap)
    x.t += 5_000
    const retry = await x.reg('pc', body)                  // the client retries what it sent
    assert.equal(retry.status, 200, JSON.stringify(retry.body))
    assert.equal(retry.body.conversation_id, a.conversation_id, 'same conversation, not a new one')
    assert.ok(retry.body.resume_token && retry.body.resume_token !== a.resume_token)
    const rd = await read(x, retry.body, msg)
    assert.equal(rd.status, 200, JSON.stringify(rd.body))
  })
})

test('H3: the same crash in the transition takeover of a conversation that never had a token: the lease goes back tokenless, the retry with the same proof resumes it', async () => {
  await withHub(async x => {
    const a = await register(x, { session: 'dev', session_id: 'sid-1' })          // a client from before B1: a tokenless conversation
    assert.equal(a.resume_token, undefined)
    const msg = await sendTo(x, 'pc/dev', 'queued for dev')
    x.t += 60_000
    const body = { session: 'dev', session_id: 'sid-2', conversation_id: null, previous_session_id: 'sid-1', supersede: true }
    const snap = await x.crashAt('sessions.json', async () => { const r = await x.reg('pc', body); assert.equal(r.status, 500, JSON.stringify(r.body)) })
    await over(x, snap)
    assert.equal(x.conv(a.conversation_id).token_hash, null, 'the token nobody received is gone')
    assert.equal(x.conv(a.conversation_id).token_issued, false)
    x.t += 5_000
    const retry = await x.reg('pc', body)
    assert.equal(retry.status, 200, JSON.stringify(retry.body))
    assert.equal(retry.body.conversation_id, a.conversation_id, 'same conversation, not a new one')
    assert.equal((await read(x, retry.body, msg)).status, 200)
  })
})

// ---- H5 ---------------------------------------------------------------------------------------------------------------

test('H5: a same-session-id register without credentials (the id is public in /v1/peers) gets no resume_token and rotates nothing', async () => {
  await withHub(async x => {
    const a = await register(x, { session: 'dev', session_id: 'sid-A', conversation_id: null, poll_wait_s: 25 })
    x.t += 60_000                                            // the holder is offline
    const hash = x.conv(a.conversation_id).token_hash
    const sid = (await x.peer('pc/dev')).session_id
    const intruder = await register(x, { session: 'dev', session_id: sid, conversation_id: null })
    assert.equal(intruder.resume_token, undefined, 'no resume_token without a credential')
    assert.equal(x.conv(a.conversation_id).token_hash, hash, 'nothing rotated')
    x.t += 60_000                                            // (the intruder's own record is not live any more either)
    const wrong = await register(x, { session: 'dev', session_id: sid, conversation_id: a.conversation_id, resume_token: 'Z'.repeat(43), resume_tokens_prev: ['Y'.repeat(43)] })
    assert.equal(wrong.resume_token, undefined, 'a wrong token gets none either')
    assert.equal(x.conv(a.conversation_id).token_hash, hash)
    // the owner's real successor still resumes with the token it holds
    const own = await register(x, { session: 'dev', session_id: 'sid-A2', conversation_id: a.conversation_id, resume_token: a.resume_token, previous_session_id: 'sid-A', supersede: true })
    assert.equal(own.conversation_id, a.conversation_id)
  })
})

test('H5: the lost takeover response still works (retry with the old token rotates once); a replay of the old token afterwards rotates nothing', async () => {
  await withHub(async x => {
    const a = await register(x, { session: 'dev', session_id: 'sid-A', conversation_id: null, poll_wait_s: 25 })
    const claim = { session: 'dev', session_id: 'sid-B', conversation_id: a.conversation_id, resume_token: a.resume_token, previous_session_id: 'sid-A', supersede: true, poll_wait_s: 25 }
    assert.equal((await x.reg('pc', claim)).status, 200)    // the response is lost
    x.t += 60_000
    const again = await register(x, claim)
    assert.ok(again.resume_token && again.resume_token !== a.resume_token, 'a working token comes back')
    const hash = x.conv(a.conversation_id).token_hash
    x.t += 60_000
    const replay = await register(x, claim)
    assert.equal(replay.resume_token, undefined, 'the previous-token credential is spent by the rotation')
    assert.equal(x.conv(a.conversation_id).token_hash, hash)
    x.t += 60_000
    const restart = await register(x, { session: 'dev', session_id: 'sid-B2', conversation_id: a.conversation_id, resume_token: again.resume_token, previous_session_id: 'sid-B', supersede: true })
    assert.equal(restart.conversation_id, a.conversation_id, 'the client resumes with the token it was handed')
  })
})

test('H5: the previous token works only for the session id that took the lease', async () => {
  await withHub(async x => {
    const a = await register(x, { session: 'dev', session_id: 'sid-A', conversation_id: null, poll_wait_s: 25 })
    const claim = { session: 'dev', session_id: 'sid-B', conversation_id: a.conversation_id, resume_token: a.resume_token, previous_session_id: 'sid-A', supersede: true }
    await register(x, claim)
    x.t += 60_000
    const hash = x.conv(a.conversation_id).token_hash
    // the old holder's id with the token it knew: not the session id that took the lease
    const old = await x.reg('pc', { session: 'dev', session_id: 'sid-A', conversation_id: a.conversation_id, resume_token: a.resume_token })
    assert.notEqual(old.body?.conversation_id, a.conversation_id, 'the superseded token continues nothing')
    assert.equal(x.conv(a.conversation_id).token_hash, hash)
  })
})

// ---- H6 ---------------------------------------------------------------------------------------------------------------

test('H6: crash between the two writes of a NEW registration: the conversation no record points to gets its lease ended, and is dropped when dormant', async () => {
  await withHub(async x => {
    const a = await register(x, { session: 'dev', session_id: 'sid-A', conversation_id: null })
    const sessSnap = fs.readFileSync(x.file('sessions.json'), 'utf8')
    const o = await register(x, { session: 'other', session_id: 'sid-X', conversation_id: null })
    await x.stop()
    fs.writeFileSync(x.file('sessions.json'), sessSnap)
    await x.restart()
    assert.notEqual(x.conv(o.conversation_id)?.lease_ended_at ?? null, null, 'the lease of the orphan ended')
    assert.equal(x.conv(a.conversation_id).lease_ended_at, null, 'the referenced conversation is untouched')
    x.t += 30 * DAY
    await x.h.call('pc', 'POST', '/v1/register', { session: 'zzz', session_id: 'sid-Z', conversation_id: null })
    assert.equal(x.conv(o.conversation_id), undefined, 'dropped by the dormant rules')
  })
})

test('H6: an unreferenced open conversation that messages address, with a record holding its name: the messages follow the record\'s conversation and its lease ends', async () => {
  await withHub(async x => {
    const a = await register(x, { session: 'dev', session_id: 'sid-A', conversation_id: null })
    const msg = await sendTo(x, 'pc/dev', 'queued for dev')
    assert.equal((await unregister(x, a)).status, 200)
    await x.stop()
    // what an older hub's crashed re-registration leaves: the new conversation saved (open lease), the messages addressed to it, the record unchanged
    const junk = '0192d1a0-0000-7000-8000-00000000beef'
    const cj = x.json('conversations.json')
    cj.conversations[junk] = { id: junk, node: 'pc', name: 'dev', created_at: T0 + 1, token_hash: null, token_issued: false, epoch: 1, lease: { session_id: 'sid-A2', local_address: null }, lease_ended_at: null }
    fs.writeFileSync(x.file('conversations.json'), JSON.stringify(cj, null, 2))
    appendMsgPatch(x, msg, { to_conv: junk })
    await x.restart()
    assert.notEqual(x.conv(junk).lease_ended_at, null)
    assert.equal(x.msgs().get(msg).to_conv, a.conversation_id)
    x.t += 120_000
    const b = await register(x, { session: 'dev', session_id: 'sid-A', conversation_id: a.conversation_id, resume_token: a.resume_token })
    assert.equal((await read(x, b, msg)).status, 200)
  })
})
