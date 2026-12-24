// Identity B1, review round 3 (hub side), written before the fixes:
//   F1  a session id that registers again after its own unregister keeps the conversation alive (the lease end is cleared: the hub
//       must not drop the LIVE conversation 7 days later, asks and resume token with it)
//   F2  an older hub merged the fallback name into the primary name on a migrated dir (the fallback record is gone, the primary record
//       has no conversation_id, the messages say to_session = primary but to_conv = the fallback's conversation): on start the
//       conversation of the same session id is renamed and re-attached, the messages stay readable
//   F3  the deferred address patches of an ordinary re-registration are lost when the log flush fails after both saves: the start heals
//       it, but never moves the messages of an orphan whose claim was refused
//   F4  a promoted replica whose sessions.json is NEWER than its conversations.json keeps the token hash (the record being ahead is
//       not the crash case): a token-less claim is refused, the real successor with T2 + [T1] resumes
// Self-contained: an in-process hub on a fake clock over a data dir (harness as test/identity-b1-review2-hub.test.js).
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { startHub, tmpDir } from './helpers.js'

const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'auto' } }
const T0 = Date.parse('2026-10-23T10:00:00Z')
const DAY = 86_400_000
const HOUR = 3_600_000
// asks live 30 days (the default 24 h would expire them by TTL inside the 8 days these tests watch)
const LONG_ASKS = { config: { asks_ttl_hours: 720 } }
const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })

const dirs = []
const tmp = prefix => { const d = tmpDir(prefix); dirs.push(d); return d }
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }) })

async function newHub(o = {}) {
  const x = { t: o.t ?? T0, dataDir: o.dataDir ?? tmp('mesh-b1r3-') }
  x.opts = { nodes: NODES, now: () => x.t, ttl_seconds: 88200, dataDir: x.dataDir, ...(o.config ? { config: o.config } : {}) }
  const wire = async () => {
    x.h = await startHub(x.opts)
    x.reg = (node, body, headers) => x.h.call(node, 'POST', '/v1/register', body, headers)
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
  await wire()
  return x
}
async function withHub(fn, o) {
  const x = await newHub(o)
  try { await fn(x) } finally { await x.stop() }
}
// another hub instance over a directory (a snapshot, a replica), same clock
async function over(x, dir) {
  await x.stop()
  x.dataDir = dir
  x.opts.dataDir = dir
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
const poll = (x, who, session = 'dev') => x.h.call('pc', 'GET', `/v1/pointers?session=${session}&wait=0`, undefined, hdr(who))
const postAsk = async (x, who, key) => {
  const r = await x.h.call('pc', 'POST', '/v1/asks', { session: 'dev', question: `question ${key}?`, dedupe_key: key, options: ['x', 'y'], project: '/work/a' }, hdr(who))
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body.ask_id
}
const askStatus = async (x, who, id, session = 'dev') => {
  const g = await x.h.call('pc', 'GET', `/v1/asks/get?session=${session}&ask_id=${id}`, undefined, hdr(who))
  return g.status === 200 ? (g.body.status ?? g.body.ask?.status) : `HTTP ${g.status}`
}
const appendMsgPatch = (x, id, patch) => fs.appendFileSync(x.file('messages.jsonl'), JSON.stringify({ op: 'set', id, patch }) + '\n')

// ---- F1 ---------------------------------------------------------------------------------------------------------------

// sid-A registers, posts an ask, closes cleanly (unregister), and `claude --resume` registers the SAME session id again
async function reRegisterAfterUnregister(x) {
  const a = await register(x, { session: 'dev', session_id: 'sid-A', conversation_id: null, poll_wait_s: 25 })
  const ask = await postAsk(x, a, 'k1')
  assert.equal((await unregister(x, a)).status, 200)
  assert.notEqual(x.conv(a.conversation_id).lease_ended_at, null, 'the unregister ended the lease')
  x.t += 60_000
  const a2 = await register(x, { session: 'dev', session_id: 'sid-A', conversation_id: a.conversation_id, resume_token: a.resume_token, poll_wait_s: 25 })
  return { a, a2, ask }
}

test('F1: the same session id registering again after its own unregister clears the lease end; epoch and token stay', async () => {
  await withHub(async x => {
    const { a, a2 } = await reRegisterAfterUnregister(x)
    assert.equal(a2.conversation_id, a.conversation_id)
    assert.equal(a2.lease.epoch, a.lease.epoch, 'the epoch does not change')
    assert.equal(a2.resume_token, undefined, 'no token is handed out or rotated')
    assert.equal(x.conv(a.conversation_id).lease_ended_at, null, 'the lease is running again')
    const hash = x.conv(a.conversation_id).token_hash
    x.t += 60_000
    const succ = await register(x, { session: 'dev', session_id: 'sid-A2', conversation_id: a.conversation_id, resume_token: a.resume_token, previous_session_id: 'sid-A', supersede: true })
    assert.equal(succ.conversation_id, a.conversation_id, 'the original token still proves succession')
    assert.notEqual(x.conv(a.conversation_id).token_hash, hash)
  })
})

test('F1: a live session that re-registered after its unregister is not dropped 7 days later; its ask stays open', async () => {
  await withHub(async x => {
    const { a, a2, ask } = await reRegisterAfterUnregister(x)
    for (let i = 0; i < 8 * 24; i++) { x.t += HOUR; assert.equal((await poll(x, a2)).status, 200) }
    x.h.hub.sweep()
    assert.ok(x.conv(a.conversation_id), 'the live conversation is still there')
    assert.equal(x.conv(a.conversation_id).lease_ended_at, null)
    assert.equal(await askStatus(x, a2, ask), 'open')
    // the next registration of the id does not drop it either
    const a3 = await register(x, { session: 'dev', session_id: 'sid-A', conversation_id: a.conversation_id, resume_token: a.resume_token }, 'pc', hdr(a2))
    assert.equal(a3.conversation_id, a.conversation_id)
  }, LONG_ASKS)
})

test('F1: after a restart the re-registered conversation counts as live: its ask stays on its lease', async () => {
  await withHub(async x => {
    const { a, a2, ask } = await reRegisterAfterUnregister(x)
    await x.restart()
    assert.equal(x.conv(a.conversation_id).lease_ended_at, null)
    x.t += 8 * DAY
    assert.equal((await poll(x, a2)).status, 200)
    assert.equal(await askStatus(x, a2, ask), 'open')
    assert.ok(x.conv(a.conversation_id))
  }, LONG_ASKS)
})

// ---- F2 ---------------------------------------------------------------------------------------------------------------

// sid-X registered the fallback name `fb` (a conversation, a message queued for it); an older hub then ran on the directory, sid-X
// registered `proj` and merged `fb` into it: the fb record is gone, the proj record has no conversation_id, the message says
// to_session = proj (and still to_conv = fb's conversation), conversations.json is untouched.
async function oldHubMerged(x, names = ['fb']) {
  const regs = []
  for (const n of names) regs.push(await register(x, { session: n, session_id: 'sid-X', conversation_id: null }))
  const msgs = []
  for (const n of names) msgs.push(await sendTo(x, `pc/${n}`, `queued for ${n}`))
  await x.stop()
  const s = x.json('sessions.json')
  const proj = { ...s[`pc/${names[0]}`], session: 'proj' }
  delete proj.conversation_id
  delete proj.epoch
  delete proj.local_address
  for (const n of names) delete s[`pc/${n}`]
  s['pc/proj'] = proj
  fs.writeFileSync(x.file('sessions.json'), JSON.stringify(s, null, 2))
  for (const m of msgs) appendMsgPatch(x, m, { to_session: 'proj' })
  return { regs, msgs, session: regs[0] }
}

test('F2: old-code merge of the fallback into the primary name: the primary reads the message queued for the fallback', async () => {
  await withHub(async x => {
    const { regs, msgs, session } = await oldHubMerged(x)
    await x.restart()
    const peers = (await x.h.call('pc', 'GET', '/v1/peers')).body.peers
    const proj = peers.find(p => p.address === 'pc/proj')
    assert.equal(proj.conversation_id, regs[0].conversation_id, 'the conversation of the session id leads the primary name (no new, tokenless one)')
    assert.equal(x.conv(regs[0].conversation_id).name, 'proj')
    assert.equal(Object.values(x.convs()).filter(c => c.node === 'pc' && c.lease.session_id === 'sid-X').length, 1)
    x.t += 1000
    const b = await register(x, { session: 'proj', session_id: 'sid-X' }, 'pc', hdr(session))
    assert.equal(b.conversation_id, regs[0].conversation_id)
    const rd = await read(x, b, msgs[0], 'proj')
    assert.equal(rd.status, 200, JSON.stringify(rd.body))
    const pt = await poll(x, b, 'proj')
    assert.equal(pt.status, 200)
  })
})

test('F2: the resume token the client holds for the fallback conversation still resumes it under the primary name', async () => {
  await withHub(async x => {
    const { regs } = await oldHubMerged(x)
    await x.restart()
    x.t += 120_000
    const r = await register(x, { session: 'proj', session_id: 'sid-X2', conversation_id: regs[0].conversation_id, resume_token: regs[0].resume_token, previous_session_id: 'sid-X', supersede: true })
    assert.equal(r.conversation_id, regs[0].conversation_id)
  })
})

test('F2: two conversations of the session id merged into one name: all their messages reach the name, the others\' leases end', async () => {
  await withHub(async x => {
    const { regs, msgs, session } = await oldHubMerged(x, ['fb', 'fb2'])
    await x.restart()
    x.t += 1000
    const b = await register(x, { session: 'proj', session_id: 'sid-X' }, 'pc', hdr(session))
    const keep = b.conversation_id
    assert.ok(regs.some(r => r.conversation_id === keep), 'one of the existing conversations leads the name')
    for (const m of msgs) {
      const rd = await read(x, b, m, 'proj')
      assert.equal(rd.status, 200, `${m}: ${JSON.stringify(rd.body)}`)
      assert.equal(x.msgs().get(m).to_conv, keep)
    }
    for (const r of regs) if (r.conversation_id !== keep) assert.notEqual(x.conv(r.conversation_id).lease_ended_at, null, 'the other conversation has no open lease')
  })
})

test('F2: a record that has no conversation_id and whose session id leads no conversation still gets a new tokenless one', async () => {
  await withHub(async x => {
    const a = await register(x, { session: 'fb', session_id: 'sid-X', conversation_id: null })
    await x.stop()
    const s = x.json('sessions.json')
    s['pc/proj'] = { ...s['pc/fb'], session: 'proj', session_id: 'sid-OTHER' }
    delete s['pc/proj'].conversation_id
    fs.writeFileSync(x.file('sessions.json'), JSON.stringify(s, null, 2))
    await x.restart()
    const proj = x.json('sessions.json')['pc/proj']
    assert.ok(proj.conversation_id && proj.conversation_id !== a.conversation_id)
    assert.equal(x.conv(a.conversation_id).name, 'fb', 'the other session\'s conversation keeps its name')
  })
})

// ---- F3 ---------------------------------------------------------------------------------------------------------------

// run fn while the first append to messages.jsonl throws once (the log flush after both saves)
async function failFlush(x, fn) {
  const app = fs.appendFileSync
  let armed = true
  fs.appendFileSync = function (f, ...rest) { if (armed && String(f).endsWith('messages.jsonl')) { armed = false; throw new Error('CRASH') } return app.call(this, f, ...rest) }
  try { await fn() } finally { fs.appendFileSync = app }
  assert.equal(armed, false, 'messages.jsonl was never appended')
  const snap = tmp('mesh-b1r3-snap-')
  fs.cpSync(x.dataDir, snap, { recursive: true })
  return snap
}

test('F3: the log flush of an ordinary re-registration fails after both saves: the start re-addresses the name\'s messages to the new conversation', async () => {
  await withHub(async x => {
    const a = await register(x, { session: 'dev', session_id: 'sid-A', conversation_id: null })
    const m1 = await sendTo(x, 'pc/dev', 'queued for dev')
    const m2 = await sendTo(x, 'pc/dev', 'read for dev')
    assert.equal((await read(x, a, m2)).status, 200)
    assert.equal((await unregister(x, a)).status, 200)
    x.t += 120_000
    const body = { session: 'dev', session_id: 'sid-A2', conversation_id: null }
    const snap = await failFlush(x, async () => { const r = await x.reg('pc', body); assert.equal(r.status, 500, JSON.stringify(r.body)) })
    await over(x, snap)
    const rec = x.json('sessions.json')['pc/dev']
    assert.notEqual(rec.conversation_id, a.conversation_id, 'the saves went through: a new conversation leads the record')
    assert.equal(x.msgs().get(m1).to_conv, rec.conversation_id, 'the queued message follows the name')
    assert.equal(x.msgs().get(m2).to_conv, rec.conversation_id, 'so does the read one')
    x.t += 5 * 60_000                                        // (the lost response left the record live; the client retries once it is not)
    const b = await register(x, body)
    assert.equal(b.conversation_id, rec.conversation_id)
    const rd = await read(x, b, m1)
    assert.equal(rd.status, 200, JSON.stringify(rd.body))
  })
})

test('F3: the orphan of a REFUSED claim keeps its messages across restarts (they are not moved to the conversation that holds the name)', async () => {
  await withHub(async x => {
    const a = await register(x, { session: 'dev', session_id: 'sid-A', conversation_id: null })
    const msg = await sendTo(x, 'pc/dev', 'queued for the first conversation')
    assert.equal((await unregister(x, a)).status, 200)
    x.t += 120_000
    // an intruder names the conversation with a wrong token: refused, it gets a conversation of its own (nothing is inherited)
    const r = await x.reg('pc', { session: 'dev', session_id: 'sid-E', conversation_id: a.conversation_id, resume_token: 'Z'.repeat(43), previous_session_id: 'sid-A', supersede: true })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.notEqual(r.body.conversation_id, a.conversation_id)
    assert.equal(x.msgs().get(msg).to_conv, a.conversation_id)
    await x.restart()
    await x.restart()
    assert.equal(x.msgs().get(msg).to_conv, a.conversation_id, 'still addressed to the conversation it was sent to')
    assert.equal((await read(x, r.body, msg)).status, 404, 'the intruder cannot read it')
  })
})

// ---- F4 ---------------------------------------------------------------------------------------------------------------

test('F4: a replica whose sessions.json is newer than its conversations.json keeps the token hash: a token-less claim is refused, the successor with T2 + [T1] resumes', async () => {
  await withHub(async x => {
    const a = await register(x, { session: 'dev', session_id: 'sid-1', conversation_id: null })
    x.t += 1000
    const b = await register(x, { session: 'dev', session_id: 'sid-2', conversation_id: a.conversation_id, resume_token: a.resume_token, previous_session_id: 'sid-1', supersede: true })
    assert.equal(b.lease.epoch, 2)
    const replica = tmp('mesh-b1r3-replica-')
    fs.cpSync(x.dataDir, replica, { recursive: true })                // rsync reaches conversations.json here ...
    x.t += 1000
    const c = await register(x, { session: 'dev', session_id: 'sid-3', conversation_id: a.conversation_id, resume_token: b.resume_token, previous_session_id: 'sid-2', supersede: true })
    assert.equal(c.lease.epoch, 3)
    for (const f of ['messages.jsonl', 'sessions.json']) fs.copyFileSync(x.file(f), path.join(replica, f))     // ... and the rest after takeover 2
    await over(x, replica)
    const cj = x.conv(a.conversation_id)
    assert.equal(cj.lease.session_id, 'sid-3', 'the conversation follows the record')
    assert.ok(cj.token_hash, 'the token hash is kept (the record is ahead, nothing to take back)')
    x.t += 60_000
    const evil = await x.reg('pc', { session: 'dev', session_id: 'sid-evil', conversation_id: a.conversation_id, previous_session_id: 'sid-3', supersede: true })
    assert.equal(evil.body?.conversation_id === a.conversation_id, false, `a token-less claim is refused: ${JSON.stringify(evil.body)}`)
    x.t += 60_000
    const legit = await x.reg('pc', { session: 'dev', session_id: 'sid-4', conversation_id: a.conversation_id, resume_token: c.resume_token, resume_tokens_prev: [b.resume_token], previous_session_id: 'sid-3', supersede: true })
    assert.equal(legit.status, 200, JSON.stringify(legit.body))
    assert.equal(legit.body.conversation_id, a.conversation_id, 'the real successor resumes the conversation')
  })
})

test('F4: the same for a conversation that never had a token (the transition): the replica keeps the first token\'s hash, a proof-only claim is refused', async () => {
  await withHub(async x => {
    const a = await register(x, { session: 'dev', session_id: 'sid-1' })            // a client from before B1: a tokenless conversation
    assert.equal(a.resume_token, undefined)
    x.t += 1000
    const b = await register(x, { session: 'dev', session_id: 'sid-2', conversation_id: null, previous_session_id: 'sid-1', supersede: true })
    assert.ok(b.resume_token, 'the transition takeover hands out the first token')
    assert.equal(b.conversation_id, a.conversation_id)
    const replica = tmp('mesh-b1r3-replica-')
    fs.cpSync(x.dataDir, replica, { recursive: true })
    x.t += 1000
    const c = await register(x, { session: 'dev', session_id: 'sid-3', conversation_id: a.conversation_id, resume_token: b.resume_token, previous_session_id: 'sid-2', supersede: true })
    for (const f of ['messages.jsonl', 'sessions.json']) fs.copyFileSync(x.file(f), path.join(replica, f))
    await over(x, replica)
    assert.ok(x.conv(a.conversation_id).token_hash, 'the conversation does not go back to tokenless')
    x.t += 60_000
    const evil = await x.reg('pc', { session: 'dev', session_id: 'sid-evil', conversation_id: a.conversation_id, previous_session_id: 'sid-3', supersede: true })
    assert.equal(evil.body?.conversation_id === a.conversation_id, false, `the A2 proof alone is refused: ${JSON.stringify(evil.body)}`)
    x.t += 60_000
    const legit = await x.reg('pc', { session: 'dev', session_id: 'sid-4', conversation_id: a.conversation_id, resume_token: c.resume_token, resume_tokens_prev: [b.resume_token], previous_session_id: 'sid-3', supersede: true })
    assert.equal(legit.body?.conversation_id, a.conversation_id, JSON.stringify(legit.body))
  })
})
