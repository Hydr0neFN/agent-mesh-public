// A renamed session keeps its phone history (conversation, chat, activity, tasks, mute, old links).
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startMesh, startSession, until } from './acceptance/helpers.js'
import { startHub, tmpDir, DEFAULT_NODES } from './helpers.js'

const NODES = { ...DEFAULT_NODES, phone: { trust: 'auto' } }
const tmpDirs = []
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }) })
const makeTmp = prefix => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); tmpDirs.push(d); return d }

const hdr = (token, sid) => ({ 'x-mesh-token': token, 'x-mesh-session-id': sid })
async function reg(h, node, session, sid, extra = {}) {
  const r = await h.call(node, 'POST', '/v1/register', { session, session_id: sid, conversation_id: null, ...extra })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return { ...r.body, name: session, headers: hdr(r.body.token, sid) }
}
const phoneReg = h => reg(h, 'phone', 'mobile', 'web-phone', { chat: true, poll_wait_s: 0 })
const ok = async p => { const r = await p; assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body }
const phoneGet = (h, p, route, peer, extra = '') => ok(h.call('phone', 'GET', `${route}?session=mobile${peer ? `&peer=${encodeURIComponent(peer)}` : ''}${extra}`, undefined, p.headers))
const thread = async (h, p, peer) => (await phoneGet(h, p, '/v1/chat/thread', peer)).entries.map(e => e.text)
const phoneSend = (h, p, to, text) => ok(h.call('phone', 'POST', '/v1/send', { to, text, from_session: 'mobile' }, p.headers))

// ---- 1: the MCP client -------------------------------------------------------------------------------

test('1: a renamed MCP session continues its own conversation; the phone thread keeps the history', async () => {
  const m = await startMesh({ pages: false, nodes: NODES })
  const home = makeTmp('rn-home-'), cfg = makeTmp('rn-cfg-')
  fs.mkdirSync(path.join(cfg, 'sessions'), { recursive: true })
  const title = name => fs.writeFileSync(path.join(cfg, 'sessions', 'reg.json'), JSON.stringify({ sessionId: 'sid-ren-1', nameSource: 'user', name }))
  let s
  try {
    const p = await phoneReg(m)
    const names = async () => (await m.call('mac', 'GET', '/v1/peers')).body.peers.filter(x => x.node === 'pc').map(x => x.session)
    title('alpha')
    s = await startSession({ hubUrls: m.nodeUrl('pc'), home, sessionId: 'sid-ren-1', env: { CLAUDE_CONFIG_DIR: cfg } })
    await until(async () => (await names()).includes('alpha'), 'alpha registered')
    await phoneSend(m, p, 'pc/alpha', 'before')
    await s.ok('mesh_send', { to: 'phone/mobile', text: 'alpha-says' })
    const conversations = () => JSON.parse(fs.readFileSync(path.join(m.dataDir, 'conversations.json'), 'utf8'))
    const idOf = async name => (await m.call('mac', 'GET', '/v1/peers')).body.peers.find(x => x.node === 'pc' && x.session === name)?.conversation_id
    const conv = await idOf('alpha')
    assert.ok(conv)
    title('beta')
    await until(async () => { const n = await names(); return n.includes('beta') && !n.includes('alpha') }, 'renamed to beta', 30000, 500)
    await s.ok('mesh_send', { to: 'phone/mobile', text: 'beta-says' })
    assert.deepEqual(await thread(m, p, 'pc/beta'), ['before', 'alpha-says', 'beta-says'])
    assert.equal(JSON.stringify(conversations()).split('sid-ren-1').length - 1, 1, 'one conversation for the session id')
    assert.equal(await idOf('beta'), conv, 'the client claimed its own conversation: the new name did not get a new one that was merged later')
  } finally {
    await s?.close()
    await m.stop()
  }
})

test('3: the same session id back under another name after a restart is the same thread; another session id is not', async () => {
  const m = await startMesh({ pages: false, nodes: NODES })
  const home = makeTmp('rs-home-'), cfg = makeTmp('rs-cfg-')
  fs.mkdirSync(path.join(cfg, 'sessions'), { recursive: true })
  const title = (sid, name) => fs.writeFileSync(path.join(cfg, 'sessions', `${sid}.json`), JSON.stringify({ sessionId: sid, nameSource: 'user', name }))
  const procs = []
  const start = async sid => { const s = await startSession({ hubUrls: m.nodeUrl('pc'), home, sessionId: sid, env: { CLAUDE_CONFIG_DIR: cfg } }); procs.push(s); return s }
  try {
    const p = await phoneReg(m)
    const names = async () => (await m.call('mac', 'GET', '/v1/peers')).body.peers.filter(x => x.node === 'pc').map(x => x.session)
    title('sid-rs-1', 'one')
    const s = await start('sid-rs-1')
    await until(async () => (await names()).includes('one'), 'one registered')
    await s.ok('mesh_send', { to: 'phone/mobile', text: 'first-life' })
    await s.close()
    title('sid-rs-1', 'two')
    const again = await start('sid-rs-1')
    await until(async () => (await names()).includes('two'), 'two registered')
    await again.ok('mesh_send', { to: 'phone/mobile', text: 'second-life' })
    assert.deepEqual(await thread(m, p, 'pc/two'), ['first-life', 'second-life'])
    title('sid-rs-2', 'three')
    const other = await start('sid-rs-2')
    await until(async () => (await names()).includes('three'), 'three registered')
    await other.ok('mesh_send', { to: 'phone/mobile', text: 'stranger' })
    assert.deepEqual(await thread(m, p, 'pc/three'), ['stranger'])
  } finally {
    for (const s of procs) await s.close()
    await m.stop()
  }
})

// ---- 2: the hub --------------------------------------------------------------------------------------

const H = 3_600_000
const act = (h, s, events, status) => ok(h.call('pc', 'POST', '/v1/activity', { session: s.name, events, ...(status ? { status } : {}) }, s.headers))
const line = (id, extra = {}) => ({ id, t: Date.now(), k: 'assistant', text: id, ...extra })
const feed = (h, p, peer, extra = '') => phoneGet(h, p, '/v1/chat/activity', peer, extra)
const ids = f => f.events.map(e => e.id)
const merge = (h, to, from) => ok(h.call('pc', 'POST', '/v1/merge', { session: to.name, from: from.name, from_token: from.token }, to.headers))
const claim = (s, sid) => ({ conversation_id: s.conversation_id, resume_token: s.resume_token, session_id: sid })

// a session "alpha" with a chat, activity (main, agent and subagent rings), a status, a task list and two mutes
async function busyAlpha(h, p, sid = 'sid-h') {
  const a = await reg(h, 'pc', 'alpha', sid)
  const sent = await phoneSend(h, p, 'pc/alpha', 'before')
  await ok(h.call('pc', 'POST', '/v1/read', { session: 'alpha', msg_id: sent.msg_id }, a.headers))
  await ok(h.call('pc', 'POST', '/v1/reply', { session: 'alpha', msg_id: sent.msg_id, text: 'a-says' }, a.headers))
  await act(h, a, [line('e1'), line('ag', { k: 'agent', aid: 'ag1', sub: 'ag1', ph: 'start', name: 'helper' }), line('s1', { sub: 'ag1' }), line('e2')], 'busy')
  await ok(h.call('pc', 'POST', '/v1/tasks/add', { session: 'alpha', title: 'T1' }, a.headers))
  for (const peer of ['pc/alpha', `pc/@${a.conversation_id}`]) await ok(h.call('phone', 'POST', '/v1/chat/push/mute', { session: 'mobile', peer, on: true }, p.headers))
  return a
}
async function assertFollowed(h, p, a, { conv, status = 'busy' }) {
  assert.deepEqual(await thread(h, p, 'pc/beta'), ['before', 'a-says'])
  const main = await feed(h, p, 'pc/beta')
  assert.ok(['e1', 'e2'].every(id => ids(main).includes(id)), `main ring: ${ids(main)}`)
  assert.deepEqual(ids(await feed(h, p, 'pc/beta', '&agent=ag1')), ['s1'])
  assert.equal(main.status, status)
  assert.deepEqual((await phoneGet(h, p, '/v1/chat/tasks', 'pc/beta')).own?.items.map(i => i.title), ['T1'])
  const muted = (await phoneGet(h, p, '/v1/chat/push/prefs')).muted.sort()
  assert.ok(muted.includes('pc/beta') && !muted.includes('pc/alpha'), `muted: ${muted}`)
  if (conv !== a.conversation_id) assert.ok(muted.includes(`pc/@${conv}`) && !muted.includes(`pc/@${a.conversation_id}`), `muted: ${muted}`)
}

for (const restart of [false, true]) {
  test(`2: an old client renames (new conversation + /v1/merge): everything follows${restart ? ', across a hub restart' : ''}`, async () => {
    const dataDir = tmpDir('rn-hub-')
    let h = await startHub({ nodes: NODES, dataDir })
    try {
      const p = await phoneReg(h)
      const a = await busyAlpha(h, p)
      const b = await reg(h, 'pc', 'beta', 'sid-h')
      assert.notEqual(b.conversation_id, a.conversation_id)
      if (restart) { await h.stop(); h = await startHub({ nodes: NODES, dataDir }) }
      h.hub.sweep()
      await merge(h, b, a)
      h.hub.sweep()
      // the status is kept in memory only: a restarted hub has none until the next report
      await assertFollowed(h, p, a, { conv: b.conversation_id, status: restart ? null : 'busy' })
      if (restart) { await h.stop(); h = await startHub({ nodes: NODES, dataDir }); assert.deepEqual(await thread(h, p, 'pc/beta'), ['before', 'a-says']); assert.ok(ids(await feed(h, p, 'pc/beta')).includes('e1')) }
    } finally { await h.stop() }
  })
}

test('2: a new client renames (claim of its own conversation): everything follows', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const p = await phoneReg(h)
    const a = await busyAlpha(h, p)
    const b = await reg(h, 'pc', 'beta', 'sid-h', claim(a, 'sid-h'))
    assert.equal(b.conversation_id, a.conversation_id)
    h.hub.sweep()
    await assertFollowed(h, p, a, { conv: a.conversation_id })
  } finally { await h.stop() }
})

test('2: activity seq stays valid for a phone polling with since=', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const p = await phoneReg(h)
    // new name still silent: same seqs, no reset
    const a = await reg(h, 'pc', 'alpha', 'sid-h')
    await act(h, a, [line('e1'), line('e2')])
    const b = await reg(h, 'pc', 'beta', 'sid-h')
    await merge(h, b, a)
    const quiet = await feed(h, p, 'pc/beta', '&since=2')
    assert.deepEqual([ids(quiet), quiet.reset ?? false], [[], false])
    // both names have events: one ring, ordered by time, a seq never seen before, and a phone of either name reloads
    const c = await reg(h, 'pc', 'gamma', 'sid-h')
    await act(h, c, [line('g1')])
    await act(h, b, [line('e3')])
    await merge(h, c, b)
    const all = await feed(h, p, 'pc/gamma')
    assert.deepEqual(ids(all), ['e1', 'e2', 'g1', 'e3'])
    const seqs = all.events.map(e => e.seq)
    assert.ok(seqs.every((s, i) => i === 0 || s > seqs[i - 1]), `seqs: ${seqs}`)
    for (const since of [1, 2]) {
      const r = await feed(h, p, 'pc/gamma', `&since=${since}`)
      assert.deepEqual([ids(r), r.reset], [['e1', 'e2', 'g1', 'e3'], true], `since=${since}`)
    }
    await act(h, c, [line('g2')])
    assert.deepEqual(ids(await feed(h, p, 'pc/gamma', `&since=${seqs.at(-1)}`)), ['g2'])
  } finally { await h.stop() }
})

test('2: the merge comes a day late: the old name is not swept while the new one of the same session lives', async () => {
  let t = Date.now()
  const h = await startHub({ nodes: NODES, now: () => t })
  try {
    let p = await phoneReg(h)
    const a = await busyAlpha(h, p)
    const b = await reg(h, 'pc', 'beta', 'sid-h')
    for (let i = 0; i < 3; i++) { t += 10 * H; await act(h, b, [line(`b${i}`, { t })]); h.hub.sweep() }
    p = await phoneReg(h)
    assert.ok(ids(await feed(h, p, 'pc/alpha')).includes('e1'), 'alpha ring kept')
    await merge(h, b, a)
    h.hub.sweep()
    assert.deepEqual(await thread(h, p, 'pc/beta'), ['before', 'a-says'])
    assert.ok(ids(await feed(h, p, 'pc/beta')).includes('e1'))
  } finally { await h.stop() }
})

const send = async (h, s, to) => h.call('mac', 'POST', '/v1/send', { session: s.name, to, text: 'hi' }, s.headers)
const got = async (h, s, msgId) => (await ok(h.call('pc', 'POST', '/v1/read', { session: s.name, msg_id: msgId }, s.headers))).message.text
for (const how of ['claim', 'merge']) {
  test(`5: a send to the old name reaches the renamed session (${how}), also after another rename and a hub restart`, async () => {
    const dataDir = tmpDir('rn-hub-')
    let h = await startHub({ nodes: NODES, dataDir })
    try {
      const from = await reg(h, 'mac', 'sender', 'sid-s')
      let cur = await reg(h, 'pc', 'alpha', 'sid-h')
      for (const name of ['beta', 'gamma']) {
        // a claim by the same session id rotates nothing: the client keeps its token
        if (how === 'claim') cur = { resume_token: cur.resume_token, ...await reg(h, 'pc', name, 'sid-h', claim(cur, 'sid-h')) }
        else { const next = await reg(h, 'pc', name, 'sid-h'); await merge(h, next, cur); cur = next }
      }
      for (const restarted of [false, true]) {
        if (restarted) { await h.stop(); h = await startHub({ nodes: NODES, dataDir }) }
        for (const old of ['pc/alpha', 'pc/beta']) {
          const r = await ok(send(h, from, old))
          assert.deepEqual([r.to, r.renamed_from], ['pc/gamma', old])
          assert.equal(await got(h, cur, r.msg_id), 'hi')
        }
        assert.equal((await send(h, from, 'mac/alpha')).status, 404)
      }
    } finally { await h.stop() }
  })
}

test('5: the old name stops forwarding when another session takes it, and after 14 days', async () => {
  let t = Date.now()
  const h = await startHub({ nodes: NODES, now: () => t })
  try {
    let from = await reg(h, 'mac', 'sender', 'sid-s')
    const a = await reg(h, 'pc', 'alpha', 'sid-h')
    await reg(h, 'pc', 'beta', 'sid-h', claim(a, 'sid-h'))
    const one = await reg(h, 'pc', 'one', 'sid-1')
    await reg(h, 'pc', 'two', 'sid-1', claim(one, 'sid-1'))
    const other = await reg(h, 'pc', 'alpha', 'sid-other')
    const r = await ok(send(h, from, 'pc/alpha'))
    assert.deepEqual([r.to, r.renamed_from, await got(h, other, r.msg_id)], ['pc/alpha', undefined, 'hi'])
    assert.equal((await ok(send(h, from, 'pc/one'))).to, 'pc/two')
    t += 15 * 86_400_000
    assert.equal((await send(h, from, 'pc/one')).status, 404)
  } finally { await h.stop() }
})

test('4: the hub tells the phone where a renamed thread went', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const p = await phoneReg(h)
    const a = await reg(h, 'pc', 'alpha', 'sid-h')
    await phoneSend(h, p, 'pc/alpha', 'before')
    const b = await reg(h, 'pc', 'beta', 'sid-h')
    await merge(h, b, a)
    const moved = (await phoneGet(h, p, '/v1/chat/threads')).moved
    assert.deepEqual(moved.map(m => [m.from, m.to]).sort(), [[`pc/@${a.conversation_id}`, 'pc/beta'], ['pc/alpha', 'pc/beta']])
    assert.equal((await phoneGet(h, p, '/v1/chat/thread', 'pc/alpha')).moved_to, 'pc/beta')
    assert.equal((await phoneGet(h, p, '/v1/chat/thread', 'pc/beta')).moved_to, undefined)
    await reg(h, 'pc', 'alpha', 'sid-other')
    assert.equal((await phoneGet(h, p, '/v1/chat/thread', 'pc/alpha')).moved_to, undefined)
  } finally { await h.stop() }
})

test('F1: with web push off (MESH_PUSH=0) a rename is still saved', async () => {
  const h = await startHub({ nodes: NODES, hubOptions: { env: { ...process.env, MESH_PUSH: '0' } } })
  try {
    const p = await phoneReg(h)
    const a = await reg(h, 'pc', 'alpha', 'sid-h')
    await phoneSend(h, p, 'pc/alpha', 'before')
    await reg(h, 'pc', 'beta', 'sid-h', claim(a, 'sid-h'))
    assert.deepEqual(await thread(h, p, 'pc/beta'), ['before'])
  } finally { await h.stop() }
})

test('D1: a crash between the activity move and sessions.json, then a sweep before the retry, loses no activity', async () => {
  const dataDir = tmpDir('rn-crash-')
  let h = await startHub({ nodes: NODES, dataDir })
  try {
    const p = await phoneReg(h)
    const a = await reg(h, 'pc', 'alpha', 'sid-h')
    await act(h, a, [line('e1'), line('e2')])
    const file = path.join(dataDir, 'sessions.json')
    const before = fs.readFileSync(file)
    await reg(h, 'pc', 'beta', 'sid-h', claim(a, 'sid-h'))
    await h.stop()
    fs.writeFileSync(file, before)        // what a crash before the save leaves behind
    h = await startHub({ nodes: NODES, dataDir })
    h.hub.sweep()
    await reg(h, 'pc', 'beta', 'sid-h', claim(a, 'sid-h'))
    assert.deepEqual(ids(await feed(h, p, 'pc/beta')), ['e1', 'e2'])
  } finally { await h.stop() }
})

test('F4: a rename that renumbers a feed tells its open stream to start over', async () => {
  const h = await startHub({ nodes: NODES })
  const ac = new AbortController()
  try {
    const p = await phoneReg(h)
    const a = await reg(h, 'pc', 'alpha', 'sid-h')
    await act(h, a, [line('a1'), line('a2')])
    const b = await reg(h, 'pc', 'beta', 'sid-h')
    await act(h, b, [line('n1'), line('n2')])
    const res = await fetch(`${h.phoneUrl}/v1/chat/stream?session=mobile&peer=pc%2Fbeta`, { headers: p.headers, signal: ac.signal })
    let text = ''
    ;(async () => { try { const d = new TextDecoder(); for await (const c of res.body) text += d.decode(c, { stream: true }) } catch { /* aborted */ } })()
    await until(() => text.includes('"n2"'), 'the first events')
    await merge(h, b, a)
    await until(() => text.includes('event: reset') && text.slice(text.indexOf('event: reset')).includes('"a1"'), 'reset and replay')
  } finally { ac.abort(); await h.stop() }
})

test('F8: the old name of a renamed session answers in any casing', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const p = await phoneReg(h)
    const a = await reg(h, 'pc', 'OldName', 'sid-h')
    await reg(h, 'pc', 'beta', 'sid-h', claim(a, 'sid-h'))
    await phoneSend(h, p, 'pc/oldname', 'hello')
  } finally { await h.stop() }
})

test('F9: after a rename to a name another session holds, the old name still reaches the renamed one', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const p = await phoneReg(h)
    const a = await reg(h, 'pc', 'alpha', 'sid-h')
    await reg(h, 'pc', 'beta', 'sid-b')
    await reg(h, 'pc', 'beta', 'sid-h', { ...claim(a, 'sid-h'), share_name: true })
    await phoneSend(h, p, 'pc/alpha', 'hello')
  } finally { await h.stop() }
})

test('S4: a registration without a session id takes an old name back from its redirect', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const p = await phoneReg(h)
    const a = await reg(h, 'pc', 'alpha', 'sid-h')
    await phoneSend(h, p, 'pc/alpha', 'before')
    await reg(h, 'pc', 'beta', 'sid-h', claim(a, 'sid-h'))
    await ok(h.call('pc', 'POST', '/v1/register', { session: 'alpha' }))
    assert.equal((await phoneGet(h, p, '/v1/chat/thread', 'pc/alpha')).moved_to, undefined)
  } finally { await h.stop() }
})
