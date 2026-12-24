// /clear starts a new conversation and /resume X gets X's own back; the SessionStart hook says which (bin/mesh-session-hook.js).
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { startMesh, startSession, until, sleep, REPO } from './acceptance/helpers.js'
import { DEFAULT_NODES } from './helpers.js'
import { writeStartMarker, readStartMarker } from '../lib/session-start.js'

const NODES = { ...DEFAULT_NODES, phone: { trust: 'auto' } }
const HOOK = path.join(REPO, 'bin', 'mesh-session-hook.js')
const tmpDirs = []
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }) })
const makeTmp = prefix => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); tmpDirs.push(d); return d }
const ok = async p => { const r = await p; assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body }

async function world() {
  const m = await startMesh({ pages: false, nodes: NODES })
  const home = makeTmp('cl-home-'), cfg = makeTmp('cl-cfg-')
  fs.mkdirSync(path.join(cfg, 'sessions'), { recursive: true })
  const reg = (sessionId, name = 'alpha') => fs.writeFileSync(path.join(cfg, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId, nameSource: 'user', name }))
  const marker = (session_id, source) => {
    const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ hook_event_name: 'SessionStart', session_id, source }), env: { ...process.env, MESH_HOME: home }, encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    assert.equal(r.stdout, '', 'the hook adds nothing to the context')
  }
  const r = await ok(m.call('phone', 'POST', '/v1/register', { session: 'mobile', session_id: 'web-phone', conversation_id: null, chat: true, poll_wait_s: 0 }))
  const headers = { 'x-mesh-token': r.token, 'x-mesh-session-id': 'web-phone' }
  const get = (route, peer) => ok(m.call('phone', 'GET', `/v1/chat/${route}?session=mobile&peer=${encodeURIComponent(peer)}`, undefined, headers))
  const thread = async peer => (await get('thread', peer)).entries.map(e => e.text)
  const tasks = async peer => (await get('tasks', peer)).own?.items.map(i => i.title) ?? []
  const rows = async () => (await m.call('mac', 'GET', '/v1/peers')).body.peers.filter(x => x.node === 'pc')
  const on = sid => until(async () => (await rows()).find(x => x.session_id === sid && x.online), `${sid} registered`, 40000, 200)
  const sessions = []
  const start = async sid => {
    const s = await startSession({ hubUrls: m.nodeUrl('pc'), home, sessionId: sid, env: { CLAUDE_CONFIG_DIR: cfg } })
    sessions.push(s)
    await on(sid)
    return s
  }
  const say = async (s, text) => { await s.ok('mesh_send', { to: 'phone/mobile', text }); await s.ok('task_add', { title: `T-${text}` }) }
  const end = async () => { for (const s of sessions) await s.close(); await m.stop() }
  return { m, home, cfg, reg, marker, rows, thread, tasks, on, start, say, end }
}
const sid = n => `0000000${n}-aaaa-4bbb-8ccc-000000000000`
const A = sid(1), B = sid(2), X = sid(3)

async function assertFresh(w, s, a) {
  const b = await w.on(B)
  assert.equal(b.address, 'pc/alpha', 'the name goes to the new session')
  assert.notEqual(b.conversation_id, a.conversation_id)
  assert.deepEqual(await w.thread('pc/alpha'), [])
  assert.deepEqual(await w.tasks('pc/alpha'), [])
  await w.say(s, 'b1')
  assert.deepEqual(await w.thread('pc/alpha'), ['b1'])
  assert.deepEqual(await w.tasks('pc/alpha'), ['T-b1'])
  assert.deepEqual(await w.thread(`pc/@${a.conversation_id}`), ['a1'], 'the old thread stays readable')
}

test('/clear, marker written before the client looks: new conversation, the old one stays; --resume gets it back while the new one lives', async () => {
  const w = await world()
  try {
    w.reg(A)
    const s = await w.start(A)
    const a = await w.on(A)
    await w.say(s, 'a1')
    w.marker(B, 'clear'); w.reg(B)
    await assertFresh(w, s, a)
    // terminal 2: claude --resume A, while B lives (the same registry pid is re-used by the fake, so B is put back afterwards)
    w.marker(A, 'resume')
    const s2 = await startSession({ hubUrls: w.m.nodeUrl('pc'), home: w.home, sessionId: A, env: { CLAUDE_CONFIG_DIR: makeTmp('cl-cfg2-') } })
    try {
      const back = await w.on(A)
      assert.equal(back.conversation_id, a.conversation_id)
      assert.deepEqual(await w.thread(back.address), ['a1'])
      assert.deepEqual(await w.tasks(back.address), ['T-a1'])
      assert.deepEqual(await w.thread('pc/alpha'), ['b1'])
    } finally { await s2.close() }
  } finally { await w.end() }
})

test('/clear, marker written after the client saw the new id: the client waits for it', async () => {
  const w = await world()
  try {
    w.reg(A)
    const s = await w.start(A)
    const a = await w.on(A)
    await w.say(s, 'a1')
    w.reg(B)
    await until(() => s.stderr().includes('waiting for the SessionStart marker'), 'the client saw the new id', 30000, 100)
    await sleep(500)
    w.marker(B, 'clear')
    await assertFresh(w, s, a)
  } finally { await w.end() }
})

test('/clear, then a compact before the client looks: still a new conversation', async () => {
  const w = await world()
  try {
    w.reg(A)
    const s = await w.start(A)
    const a = await w.on(A)
    await w.say(s, 'a1')
    w.marker(B, 'clear'); w.marker(B, 'compact'); w.reg(B)
    await assertFresh(w, s, a)
  } finally { await w.end() }
})

test('a compact marker replaces a clear or resume marker only when that one is over a minute old', () => {
  const home = makeTmp('cl-mark-'), t = 1_800_000_000_000
  for (const first of ['clear', 'resume']) {
    writeStartMarker(home, X, first, t)
    writeStartMarker(home, X, 'compact', t + 59_000)
    assert.equal(readStartMarker(home, X, t), first)
    writeStartMarker(home, X, 'compact', t + 61_000)
    assert.equal(readStartMarker(home, X, t), 'compact')
    writeStartMarker(home, X, first, t + 62_000)
    assert.equal(readStartMarker(home, X, t), first, 'a new switch always wins')
  }
})

for (const source of [null, 'compact']) {
  test(`a new session id with ${source ? `a "${source}" marker` : 'no marker'} continues the conversation`, async () => {
    const w = await world()
    try {
      w.reg(A)
      const s = await w.start(A)
      const a = await w.on(A)
      await w.say(s, 'a1')
      if (source) w.marker(B, source)
      w.reg(B)
      const b = await w.on(B)
      assert.equal(b.conversation_id, a.conversation_id)
      assert.deepEqual(await w.thread('pc/alpha'), ['a1'])
      assert.deepEqual(await w.tasks('pc/alpha'), ['T-a1'])
    } finally { await w.end() }
  })
}

test('/resume X inside the process of A: X gets its own thread back, A keeps its own', async () => {
  const w = await world()
  try {
    w.reg(X, 'xname')
    const sx = await w.start(X)
    const x = await w.on(X)
    await w.say(sx, 'x1')
    await sx.close()
    w.reg(A)
    const s = await w.start(A)
    const a = await w.on(A)
    await w.say(s, 'a1')
    w.marker(X, 'resume'); w.reg(X, 'xname')
    const back = await w.on(X)
    assert.equal(back.conversation_id, x.conversation_id)
    assert.equal(back.address, 'pc/xname')
    assert.deepEqual(await w.thread('pc/xname'), ['x1'])
    assert.deepEqual(await w.tasks('pc/xname'), ['T-x1'])
    assert.deepEqual(await w.thread(`pc/@${a.conversation_id}`), ['a1'])
    // the phone lists tasks of live sessions only, so A's list is checked where it is kept
    const kept = JSON.parse(fs.readFileSync(path.join(w.m.dataDir, 'tasks.json'), 'utf8')).lists[a.conversation_id]
    assert.deepEqual(kept.items.map(i => i.title), ['T-a1'])
  } finally { await w.end() }
})

test('a tool call while the register under the new id is still in flight shares it: one registration', async () => {
  const w = await world()
  // a slow link: the hub has registered the session, the answer is still on its way
  let slow = false
  const proxy = http.createServer((req, res) => {
    const up = http.request(new URL(req.url, w.m.nodeUrl('pc')), { method: req.method, headers: req.headers }, r => {
      setTimeout(() => { res.writeHead(r.statusCode, r.headers); r.pipe(res) }, slow && req.url === '/v1/register' ? 1500 : 0)
    })
    up.on('error', () => res.destroy())
    req.pipe(up)
  })
  await new Promise(r => proxy.listen(0, '127.0.0.1', r))
  let s
  try {
    w.reg(A)
    s = await startSession({ hubUrls: `http://127.0.0.1:${proxy.address().port}`, home: w.home, sessionId: A, env: { CLAUDE_CONFIG_DIR: w.cfg } })
    await w.on(A)
    await w.say(s, 'a1')
    slow = true
    w.marker(B, 'clear'); w.reg(B)
    await w.on(B)
    await s.ok('mesh_send', { to: 'phone/mobile', text: 'b1' })
    assert.deepEqual((await w.rows()).filter(x => x.session_id === B).map(x => x.address), ['pc/alpha'])
    assert.deepEqual(await w.thread('pc/alpha'), ['b1'])
  } finally {
    slow = false
    await s?.close()
    proxy.closeAllConnections(); proxy.close()
    await w.end()
  }
})
