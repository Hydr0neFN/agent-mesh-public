// Identity B1, panel review findings (an outside reviewer with only the diff). Each test is the reproduction of one finding, written
// before any fix:
//   F1  v1 messages whose recipient name has no session record in sessions.json (migration)
//   F2  merge / name-change moves a conversation out of the table before its message patches reach the log: a lost log flush strands them
//   F3  a message without to_conv is visible to every later holder of the name
//   F4  asks of a taken-over conversation when the conversation is dropped
// Self-contained: an in-process hub on a fake clock over a data dir (harness as test/identity-b1-review3.test.js).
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
  const x = { t: o.t ?? T0, dataDir: o.dataDir ?? tmp('mesh-b1panel-') }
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
const read = (x, who, msgId, session) => x.h.call('pc', 'POST', '/v1/read', { session, msg_id: msgId }, hdr(who))

// run fn while the first append to messages.jsonl throws once (the log flush after both saves); -> a copy of the data dir as it was left
async function failFlush(x, fn) {
  const app = fs.appendFileSync
  let armed = true
  fs.appendFileSync = function (f, ...rest) { if (armed && String(f).endsWith('messages.jsonl')) { armed = false; throw new Error('CRASH') } return app.call(this, f, ...rest) }
  try { await fn() } finally { fs.appendFileSync = app }
  assert.equal(armed, false, 'messages.jsonl was never appended')
  const snap = tmp('mesh-b1panel-snap-')
  fs.cpSync(x.dataDir, snap, { recursive: true })
  return snap
}

test('repro: heal re-runs on a later start and re-attributes messages of a NEW holder of the folded name', async () => {
  await withHub(async x => {
    const fb = await register(x, { session: 'fb', session_id: 'sid-X', conversation_id: null })
    await sendTo(x, 'pc/fb', 'queued for the fallback name')
    x.t += 1000
    const proj = await register(x, { session: 'proj', session_id: 'sid-X', conversation_id: null }, 'pc', hdr(fb))
    const snap = await failFlush(x, async () => {
      const r = await x.h.call('pc', 'POST', '/v1/merge', { session: 'proj', from: 'fb', from_token: fb.token }, hdr(proj))
      assert.equal(r.status, 500)
    })
    await over(x, snap)
    x.t += 1000
    let b = await register(x, { session: 'proj', session_id: 'sid-X', conversation_id: proj.conversation_id, resume_token: proj.resume_token }, 'pc', hdr(proj))
    const fb2 = await register(x, { session: 'fb', session_id: 'sid-Y', conversation_id: null })
    const dst = await register(x, { session: 'dst', session_id: 'sid-dst' }, 'mac')
    const sent = await x.h.call('pc', 'POST', '/v1/send', { to: 'mac/dst', text: 'from the NEW fb', from_session: 'fb' }, hdr(fb2))
    assert.equal(sent.status, 200, JSON.stringify(sent.body))
    console.log('folded conv still in table:', !!x.convs()[fb.conversation_id], 'followed_by', x.convs()[fb.conversation_id]?.followed_by === proj.conversation_id)
    x.t += 25 * 3600_000
    b = await register(x, { session: 'proj', session_id: 'sid-X', conversation_id: b.conversation_id, resume_token: b.resume_token }, 'pc', hdr(b))
    x.h.hub.sweep()
    assert.equal(x.json('sessions.json')['pc/fb'], undefined, 'new fb swept')
    console.log('before restart from_session =', x.msgs().get(sent.body.msg_id).from_session)
    await x.restart()
    console.log('after restart from_session =', x.msgs().get(sent.body.msg_id).from_session)
    assert.equal(x.msgs().get(sent.body.msg_id).from_session, 'fb', 'a message the NEW fb (sid-Y) sent was re-attributed to proj')
    assert.equal(dst.session_id, 'sid-dst')
  })
})

// A merge whose log flush is lost leaves the folded row with followed_by. A NEW holder of the old name registers before the next
// start, and its own flush (the merge's still queued address patches) is lost too, so a start happens while that holder holds the
// name and the folded row still exists. The row must not keep followed_by: once the holder is swept (nobody holds the name), the
// next start would fold the row and re-attribute the messages the new holder sent.
test('heal: a start under a DIFFERENT holder of the folded name clears followed_by, so a later fold cannot re-attribute its messages', async () => {
  await withHub(async x => {
    const fb = await register(x, { session: 'fb', session_id: 'sid-X', conversation_id: null })
    await sendTo(x, 'pc/fb', 'queued for the fallback name')
    x.t += 1000
    const proj = await register(x, { session: 'proj', session_id: 'sid-X', conversation_id: null }, 'pc', hdr(fb))
    await failFlush(x, async () => {
      const r = await x.h.call('pc', 'POST', '/v1/merge', { session: 'proj', from: 'fb', from_token: fb.token }, hdr(proj))
      assert.equal(r.status, 500)
    })
    // The new holder's registration re-flushes the merge's queued address patches: lose that flush as well. Both files are saved
    // before the log, so 'pc/fb' is held by the new conversation while the folded row still carries followed_by.
    x.t += 1000
    await failFlush(x, async () => {
      const r = await x.reg('pc', { session: 'fb', session_id: 'sid-Y', conversation_id: null })
      assert.equal(r.status, 500)
    })
    assert.equal(x.json('sessions.json')['pc/fb'].session_id, 'sid-Y')
    assert.equal(x.convs()[fb.conversation_id].followed_by, proj.conversation_id, 'precondition: the folded row still folds into proj')
    await x.restart()      // a start while sid-Y holds 'pc/fb' and the folded row still exists
    const row = x.convs()[fb.conversation_id]
    assert.ok(row, 'the folded row is still in the table')
    assert.equal(row.followed_by, undefined, 'a start under another holder left the folded row folding into proj')
    // Age the new holder out; nobody holds the old name now. It registers again (a fresh conversation, same name and session id)
    // and sends: the next start must not fold the row over that message.
    x.t += 25 * 3600_000
    await register(x, { session: 'proj', session_id: 'sid-X', conversation_id: proj.conversation_id, resume_token: proj.resume_token }, 'pc', hdr(proj))
    x.h.hub.sweep()
    assert.equal(x.json('sessions.json')['pc/fb'], undefined, 'new fb swept')
    const fb2 = await register(x, { session: 'fb', session_id: 'sid-Y', conversation_id: null })
    const dst = await register(x, { session: 'dst', session_id: 'sid-dst' }, 'mac')
    const sent = await x.h.call('pc', 'POST', '/v1/send', { to: 'mac/dst', text: 'from the NEW fb', from_session: 'fb' }, hdr(fb2))
    assert.equal(sent.status, 200, JSON.stringify(sent.body))
    x.t += 25 * 3600_000
    await register(x, { session: 'proj', session_id: 'sid-X', conversation_id: proj.conversation_id, resume_token: proj.resume_token }, 'pc', hdr(proj))
    x.h.hub.sweep()
    assert.equal(x.json('sessions.json')['pc/fb'], undefined, 'the second fb holder swept')
    await x.restart()
    assert.equal(x.msgs().get(sent.body.msg_id).from_session, 'fb', 'a message the NEW fb (sid-Y) sent was re-attributed to proj')
    assert.equal(dst.session_id, 'sid-dst')
  })
})

// second check: a legacy message (written by a pre-B1 hub: no to_conv) to the folded name. The merge itself patches it to the replacement
// (to_session + to_conv); when that patch is lost with the log flush, the heal must do the same, or the NEW holder of the old name gets it.
test('second check: a message without to_conv to the folded name follows the replacement after a lost merge flush', async () => {
  await withHub(async x => {
    const fb = await register(x, { session: 'fb', session_id: 'sid-X', conversation_id: null })
    const id = await sendTo(x, 'pc/fb', 'legacy message for fb')
    await x.stop()
    const lf = x.file('messages.jsonl')
    fs.writeFileSync(lf, fs.readFileSync(lf, 'utf8').split('\n').filter(Boolean).map(l => {
      const r = JSON.parse(l)
      if (r.op === 'msg' && r.msg.id === id) delete r.msg.to_conv
      return JSON.stringify(r)
    }).join('\n') + '\n')
    await x.restart()
    assert.equal(x.msgs().get(id).to_conv, undefined, 'precondition: no to_conv')
    x.t += 1000
    const proj = await register(x, { session: 'proj', session_id: 'sid-X', conversation_id: null }, 'pc', hdr(fb))
    const snap = await failFlush(x, async () => {
      const r = await x.h.call('pc', 'POST', '/v1/merge', { session: 'proj', from: 'fb', from_token: fb.token }, hdr(proj))
      assert.equal(r.status, 500)
    })
    await over(x, snap)
    x.t += 1000
    await register(x, { session: 'proj', session_id: 'sid-X', conversation_id: proj.conversation_id, resume_token: proj.resume_token }, 'pc', hdr(proj))
    const m = x.msgs().get(id)
    console.log('msg after heal:', m.to_session, m.to_conv)
    const fb2 = await register(x, { session: 'fb', session_id: 'sid-Y', conversation_id: null })
    const r = await read(x, fb2, id, 'fb')
    console.log('new fb read status', r.status)
    assert.notEqual(r.status, 200, 'the NEW fb (sid-Y) can read a message that belonged to the merged fb')
    assert.equal(m.to_session, 'proj')
  })
})

// round 2 (opus): an ordinary re-registration chain (same name, A -> B -> C) is not a fold: the heal must keep A's followed_by, which
// resolveTarget follows to the live holder
test('heal keeps followed_by of an ordinary same-name re-registration chain across a restart', async () => {
  await withHub(async x => {
    const a = await register(x, { session: 'a', session_id: 'sid-1', conversation_id: null })
    x.t += 3600_000
    const b = await register(x, { session: 'a', session_id: 'sid-2', conversation_id: null })
    x.t += 3600_000
    const c = await register(x, { session: 'a', session_id: 'sid-3', conversation_id: null })
    assert.equal(x.convs()[a.conversation_id].followed_by, b.conversation_id)
    await x.restart()
    assert.equal(x.convs()[a.conversation_id].followed_by, b.conversation_id, 'A still follows B')
    assert.ok(c)
  })
})
