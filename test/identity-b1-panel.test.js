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

// ---- F2 ---------------------------------------------------------------------------------------------------------------

test('F2: merge of the fallback name into the primary name, the log flush is lost after both saves: the fallback\'s queued message still reaches the primary after the restart', async () => {
  await withHub(async x => {
    const fb = await register(x, { session: 'fb', session_id: 'sid-X', conversation_id: null })
    const msg = await sendTo(x, 'pc/fb', 'queued for the fallback name')
    x.t += 1000
    const proj = await register(x, { session: 'proj', session_id: 'sid-X', conversation_id: null }, 'pc', hdr(fb))
    const snap = await failFlush(x, async () => {
      const r = await x.h.call('pc', 'POST', '/v1/merge', { session: 'proj', from: 'fb', from_token: fb.token }, hdr(proj))
      assert.equal(r.status, 500, JSON.stringify(r.body))
    })
    await over(x, snap)
    x.t += 1000
    assert.equal(x.json('sessions.json')['pc/fb'], undefined, 'the saves went through: the fallback record is gone')
    const b = await register(x, { session: 'proj', session_id: 'sid-X', conversation_id: proj.conversation_id, resume_token: proj.resume_token }, 'pc', hdr(proj))
    const rd = await read(x, b, msg, 'proj')
    assert.equal(rd.status, 200, `the message queued for the fallback is lost: ${JSON.stringify(rd.body)}`)
  })
})

test('F2 control: the same merge without a lost flush delivers the fallback\'s queued message to the primary, also after a restart', async () => {
  await withHub(async x => {
    const fb = await register(x, { session: 'fb', session_id: 'sid-X', conversation_id: null })
    const msg = await sendTo(x, 'pc/fb', 'queued for the fallback name')
    x.t += 1000
    const proj = await register(x, { session: 'proj', session_id: 'sid-X', conversation_id: null }, 'pc', hdr(fb))
    const r = await x.h.call('pc', 'POST', '/v1/merge', { session: 'proj', from: 'fb', from_token: fb.token }, hdr(proj))
    assert.equal(r.status, 200, JSON.stringify(r.body))
    await x.restart()
    x.t += 1000
    const b = await register(x, { session: 'proj', session_id: 'sid-X', conversation_id: proj.conversation_id, resume_token: proj.resume_token }, 'pc', hdr(proj))
    assert.equal((await read(x, b, msg, 'proj')).status, 200)
  })
})

test('F2 (open item of the previous round): an accepted claim with a name change, the log flush is lost after both saves: the retry reads the message queued under the old name', async () => {
  await withHub(async x => {
    const a = await register(x, { session: 'dev', session_id: 'sid-A', conversation_id: null })
    const msg = await sendTo(x, 'pc/dev', 'queued for dev')
    x.t += 60_000
    const claim = { session: 'dev2', session_id: 'sid-B', conversation_id: a.conversation_id, resume_token: a.resume_token, previous_session_id: 'sid-A', supersede: true }
    const snap = await failFlush(x, async () => { const r = await x.reg('pc', claim); assert.equal(r.status, 500, JSON.stringify(r.body)) })
    await over(x, snap)
    assert.equal(x.json('sessions.json')['pc/dev'], undefined, 'the saves went through: the old name record is gone')
    x.t += 5 * 60_000
    const b = await register(x, claim)
    assert.equal(b.conversation_id, a.conversation_id)
    const rd = await read(x, b, msg, 'dev2')
    assert.equal(rd.status, 200, `the message queued under the old name is lost: ${JSON.stringify(rd.body)}`)
  })
})

test('F2: the same lost flush also loses the from_session patch: the primary can still ask for the status of a message the fallback sent', async () => {
  await withHub(async x => {
    const fb = await register(x, { session: 'fb', session_id: 'sid-X', conversation_id: null })
    const dst = await register(x, { session: 'dst', session_id: 'sid-dst' }, 'mac')
    const sent = await x.h.call('pc', 'POST', '/v1/send', { to: 'mac/dst', text: 'sent by the fallback', from_session: 'fb' }, hdr(fb))
    assert.equal(sent.status, 200, JSON.stringify(sent.body))
    x.t += 1000
    const proj = await register(x, { session: 'proj', session_id: 'sid-X', conversation_id: null }, 'pc', hdr(fb))
    const snap = await failFlush(x, async () => {
      const r = await x.h.call('pc', 'POST', '/v1/merge', { session: 'proj', from: 'fb', from_token: fb.token }, hdr(proj))
      assert.equal(r.status, 500, JSON.stringify(r.body))
    })
    await over(x, snap)
    x.t += 1000
    const b = await register(x, { session: 'proj', session_id: 'sid-X', conversation_id: proj.conversation_id, resume_token: proj.resume_token }, 'pc', hdr(proj))
    const st = await x.h.call('pc', 'GET', `/v1/status?session=proj&msg_id=${sent.body.msg_id}`, undefined, hdr(b))
    assert.equal(st.status, 200, JSON.stringify(st.body))
    assert.equal(dst.session_id, 'sid-dst')
  })
})

test('F2: the flush went through but the process died before the folded conversation left the table: nothing is lost and the next start is quiet', async () => {
  await withHub(async x => {
    const fb = await register(x, { session: 'fb', session_id: 'sid-X', conversation_id: null })
    const msg = await sendTo(x, 'pc/fb', 'queued for the fallback name')
    x.t += 1000
    const proj = await register(x, { session: 'proj', session_id: 'sid-X', conversation_id: null }, 'pc', hdr(fb))
    // the second save of conversations.json (after the flush) dies
    const ren = fs.renameSync
    let n = 0
    fs.renameSync = (a, b) => { if (String(b).endsWith('conversations.json') && ++n === 2) throw new Error('CRASH'); return ren(a, b) }
    try {
      const r = await x.h.call('pc', 'POST', '/v1/merge', { session: 'proj', from: 'fb', from_token: fb.token }, hdr(proj))
      assert.equal(r.status, 500, JSON.stringify(r.body))
    } finally { fs.renameSync = ren }
    assert.equal(n, 2, 'conversations.json was saved twice')
    const snap = tmp('mesh-b1panel-snap-')
    fs.cpSync(x.dataDir, snap, { recursive: true })
    await over(x, snap)
    await x.restart()
    x.t += 1000
    const b = await register(x, { session: 'proj', session_id: 'sid-X', conversation_id: proj.conversation_id, resume_token: proj.resume_token }, 'pc', hdr(proj))
    assert.equal((await read(x, b, msg, 'proj')).status, 200)
  })
})

// ---- F1 / F3: characterisation (not bugs: they pin the v1 meaning "a message is queued by NAME") ---------------------------

// A v1 data dir: one session record (pc/other), one message for it, one for pc/gone whose record left the registry (the v1 sweep drops a
// session after session_ttl_hours and keeps its queued messages until they expire; v1 refused a send to a name it had no record for, and
// a rename re-addressed every message of the old name, so this is the only way a v1 log holds a message for a name without a record).
function v1Dir() {
  const dir = tmp('mesh-b1panel-v1-')
  const mk = (id, to) => JSON.stringify({ op: 'msg', msg: { id, from_node: 'mac', from_user: 'u', from_session: 'src', to_node: 'pc', to_session: to, trust: 'auto', text: `for ${to}`, files: [], reply_to: '', size: 3, created_at: T0 - 1000, expires_at: T0 + DAY, state: 'queued', notify_count: 0 } }) + '\n'
  fs.writeFileSync(path.join(dir, 'sessions.json'), JSON.stringify({ 'pc/other': { node: 'pc', session: 'other', user: 'pc@example.com', mode: 'mcp', session_id: 'sid-o', token_hash: 'x'.repeat(64), registered_at: T0 - 5000, last_seen: T0 - 5000, offline: true } }))
  fs.writeFileSync(path.join(dir, 'messages.jsonl'), mk('m-other', 'other') + mk('m-gone', 'gone'))
  return dir
}

test('F1: a v1 message for a name without a session record stays name-addressed (v1 meaning) and reaches whoever registers the name; one for a recorded name gets its conversation', async () => {
  await withHub(async x => {
    const dir = v1Dir()
    await x.stop()
    x.dataDir = dir
    x.opts.dataDir = dir
    await x.restart()
    const m = x.msgs()
    assert.ok(m.get('m-other').to_conv, 'a recorded name: addressed to its conversation')
    assert.equal(m.get('m-gone').to_conv, undefined, 'no record, no conversation: stays queued by name, as v1 did')
    const g = await register(x, { session: 'gone', session_id: 'sid-g', conversation_id: null })
    assert.equal((await read(x, g, 'm-gone', 'gone')).status, 200, 'the next holder of the name reads it, as in v1')
  })
})

test('F3: an unaddressed (by name) message is never visible to a session of ANOTHER name', async () => {
  await withHub(async x => {
    const dir = v1Dir()
    await x.stop()
    x.dataDir = dir
    x.opts.dataDir = dir
    await x.restart()
    const o = await register(x, { session: 'other', session_id: 'sid-o', conversation_id: null })
    const g = await register(x, { session: 'gone', session_id: 'sid-g', conversation_id: null })
    assert.equal((await read(x, o, 'm-gone', 'other')).status, 404, 'another name cannot read it')
    assert.equal((await read(x, g, 'm-other', 'gone')).status, 404, 'nor the other way round')
    assert.equal((await read(x, g, 'm-gone', 'gone')).status, 200)
  })
})

// ---- F4 ---------------------------------------------------------------------------------------------------------------

const postAsk = async (x, who, session, key) => {
  const r = await x.h.call('pc', 'POST', '/v1/asks', { session, question: `question ${key}?`, dedupe_key: key, options: ['x', 'y'], project: '/work/a' }, hdr(who))
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body.ask_id
}
const askStatus = async (x, who, id, session) => {
  const g = await x.h.call('pc', 'GET', `/v1/asks/get?session=${session}&ask_id=${id}`, undefined, hdr(who))
  return g.status === 200 ? (g.body.status ?? g.body.ask?.status) : `HTTP ${g.status}`
}

test('F4: the ask of a conversation that was taken over (epoch 2) expires when that conversation is dropped as dormant (not only by its TTL)', async () => {
  await withHub(async x => {
    const a = await register(x, { session: 'dev', session_id: 'sid-A', conversation_id: null })
    const ask = await postAsk(x, a, 'dev', 'k1')
    x.t += 60_000
    const b = await register(x, { session: 'dev', session_id: 'sid-B', conversation_id: a.conversation_id, resume_token: a.resume_token, previous_session_id: 'sid-A', supersede: true })
    assert.equal(b.lease.epoch, 2)
    assert.equal(await askStatus(x, b, ask, 'dev'), 'open', 'the ask followed the takeover')
    assert.equal((await x.h.call('pc', 'POST', '/v1/unregister', { session: 'dev' }, hdr(b))).status, 200)
    x.t += 8 * DAY
    const other = await register(x, { session: 'other', session_id: 'sid-O', conversation_id: null })       // a registration runs the dormant rule
    assert.equal(x.convs()[a.conversation_id], undefined, 'the dormant conversation was dropped')
    assert.ok(other.token)
    const log = fs.readFileSync(x.file('asks.jsonl'), 'utf8')
    assert.match(log, /conversation_dropped/, `the ask is still open, nothing expired it:\n${log.slice(-600)}`)
    assert.ok(log.includes(ask))
  }, { config: { asks_ttl_hours: 720 } })
})
