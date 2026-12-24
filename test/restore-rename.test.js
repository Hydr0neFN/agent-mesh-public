// tools/restore-rename.js: history split before the hub moved it by itself (a new conversation, no merge of it).
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startHub, DEFAULT_NODES } from './helpers.js'

const TOOL = fileURLToPath(new URL('../tools/restore-rename.js', import.meta.url))
const NODES = { ...DEFAULT_NODES, phone: { trust: 'auto' } }
const tmpDirs = []
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }) })
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rn-tool-')); tmpDirs.push(d); return d }
const run = (...args) => execFileSync(process.execPath, [TOOL, ...args], { encoding: 'utf8', stdio: 'pipe' })
const ok = async p => { const r = await p; assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body }
async function reg(h, node, session, sid, extra = {}) {
  const r = await ok(h.call(node, 'POST', '/v1/register', { session, session_id: sid, conversation_id: null, ...extra }))
  return { ...r, name: session, headers: { 'x-mesh-token': r.token, 'x-mesh-session-id': sid } }
}
const phoneGet = (h, p, route, peer) => ok(h.call('phone', 'GET', `${route}?session=mobile&peer=${encodeURIComponent(peer)}`, undefined, p.headers))
const texts = async (h, p, peer) => (await phoneGet(h, p, '/v1/chat/thread', peer)).entries.map(e => e.text)
const feed = async (h, p, peer) => (await phoneGet(h, p, '/v1/chat/activity', peer)).events.map(e => e.text)
const FILES = ['chat.jsonl', 'activity.jsonl', 'tasks.json', 'messages.jsonl']
const snapshot = dir => FILES.map(f => { try { return fs.readFileSync(path.join(dir, f), 'utf8') } catch { return null } })

async function split(dataDir, { events = true } = {}) {
  const h = await startHub({ nodes: NODES, dataDir })
  const p = await reg(h, 'phone', 'mobile', 'web-phone', { chat: true, poll_wait_s: 0 })
  const a = await reg(h, 'pc', 'alpha', 'sid-h')
  const sent = await ok(h.call('phone', 'POST', '/v1/send', { to: 'pc/alpha', text: 'before', from_session: 'mobile' }, p.headers))
  // read, as delivered mail is: unread mail would follow a stranger who later takes the name (existing hub behaviour)
  await ok(h.call('pc', 'POST', '/v1/read', { session: 'alpha', msg_id: sent.msg_id ?? sent.id }, a.headers))
  if (events) await ok(h.call('pc', 'POST', '/v1/activity', { session: 'alpha', events: [{ id: 'e1', t: Date.now(), k: 'assistant', text: 'e1' }] }, a.headers))
  await ok(h.call('pc', 'POST', '/v1/tasks/add', { session: 'alpha', title: 'T1' }, a.headers))
  const b = await reg(h, 'pc', 'beta', 'sid-h')
  await h.stop()
  return { p, a, b }
}
async function after_(dataDir, fn, opts = {}) {
  const h = await startHub({ nodes: NODES, dataDir, ...opts })
  try { await fn(h) } finally { await h.stop() }
}

test('6: dry run writes nothing; --apply backs up and joins chat, activity and tasks', async () => {
  const dataDir = tmp()
  const { p, a } = await split(dataDir)
  const before = snapshot(dataDir)
  const report = run(dataDir, 'pc/alpha -> pc/beta')
  assert.match(report, /dry run/)
  assert.ok(report.includes(a.conversation_id) && /1 chat entries/.test(report) && /activity: 1 events/.test(report), report)
  assert.deepEqual(snapshot(dataDir), before)
  run(dataDir, '--apply', 'pc/alpha -> pc/beta')
  const backup = fs.readdirSync(dataDir).find(f => f.startsWith('backup-restore-'))
  assert.deepEqual(snapshot(path.join(dataDir, backup)), before)
  await after_(dataDir, async h => {
    assert.deepEqual(await texts(h, p, 'pc/beta'), ['before'])
    assert.deepEqual(await feed(h, p, 'pc/beta'), ['e1'])
    assert.deepEqual((await phoneGet(h, p, '/v1/chat/tasks', 'pc/beta')).own.items.map(i => i.title), ['T1'])
  })
})

test('6: an old name another session holds keeps what is that session\'s', async () => {
  const dataDir = tmp()
  const { p } = await split(dataDir)
  await after_(dataDir, async h => {
    const o = await reg(h, 'pc', 'alpha', 'sid-other')
    await ok(h.call('phone', 'POST', '/v1/send', { to: 'pc/alpha', text: 'for the other', from_session: 'mobile' }, p.headers))
    await ok(h.call('pc', 'POST', '/v1/activity', { session: 'alpha', events: [{ id: 'o1', t: Date.now(), k: 'assistant', text: 'o1' }] }, o.headers))
  }, { now: () => Date.now() + 3600_000 })      // an hour on: the stale record of the old name is offline, so another session gets it
  const report = run(dataDir, '--apply', 'pc/alpha -> pc/beta')
  assert.match(report, /another session/)
  await after_(dataDir, async h => {
    assert.deepEqual(await texts(h, p, 'pc/beta'), ['before'])
    assert.deepEqual(await texts(h, p, 'pc/alpha'), ['for the other'])
    assert.ok((await feed(h, p, 'pc/alpha')).includes('o1'))
  })
})

test('6: lost activity is rebuilt from the transcript of that session only', async () => {
  const dataDir = tmp()
  const { p } = await split(dataDir, { events: false })
  const at = n => new Date(Date.now() - (10 - n) * 60_000).toISOString()
  const lines = [
    { type: 'user', uuid: 'u1', timestamp: at(1), message: { role: 'user', content: 'do it' } },
    { type: 'assistant', uuid: 'a1', timestamp: at(2), message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } },
  ].map(e => JSON.stringify(e)).join('\n')
  const dir = tmp()
  fs.writeFileSync(path.join(dir, 'sid-h.jsonl'), lines)
  fs.writeFileSync(path.join(dir, 'sid-x.jsonl'), lines)
  assert.throws(() => run(dataDir, '--transcript', `pc/beta=${path.join(dir, 'sid-x.jsonl')}`, 'pc/alpha -> pc/beta'), /not the transcript/)
  assert.match(run(dataDir, '--apply', '--transcript', `pc/beta=${path.join(dir, 'sid-h.jsonl')}`, 'pc/alpha -> pc/beta'), /2 events rebuilt/)
  await after_(dataDir, async h => assert.deepEqual(await feed(h, p, 'pc/beta'), ['do it', 'done']))
})

// every file of the data dir with its content, so a new backup directory shows too
const tree = dir => fs.readdirSync(dir, { recursive: true }).sort().map(f => {
  const p = path.join(dir, f)
  return [f, fs.statSync(p).isFile() ? createHash('sha256').update(fs.readFileSync(p)).digest('hex') : 'dir']
})
const tool = (args, env = {}) => spawnSync(process.execPath, [TOOL, ...args], { encoding: 'utf8', env: { ...process.env, ...env } })
const refuses = (dataDir, args, message) => {
  const before = tree(dataDir)
  const r = tool([dataDir, '--apply', ...args])
  assert.equal(r.status, 1, `${args}: ${r.stdout}${r.stderr}`)
  assert.match(r.stderr, message, String(args))
  assert.doesNotMatch(r.stderr, /\n\s+at /, 'a message, not a stack trace')
  assert.deepEqual(tree(dataDir), before, `${args}: data changed`)
}

test('F13/F14: a bad argument, pair, name, transcript or data file stops the run before the first write', async () => {
  const dataDir = tmp()
  await split(dataDir)
  const dir = tmp()
  fs.writeFileSync(path.join(dir, 'sid-h.jsonl'), 'not a transcript')
  fs.writeFileSync(path.join(dir, 'sid-x.jsonl'), '')
  const good = 'pc/alpha -> pc/beta'
  refuses(dataDir, [good, 'pc/beta -> pc/nosuch'], /pc\/nosuch: the hub knows no conversation/)
  refuses(dataDir, [good, 'pc/alhpa -> pc/beta'], /pc\/alhpa: nothing is kept/)
  refuses(dataDir, [good, 'pc/@no-such-conv -> pc/beta'], /pc\/@no-such-conv: nothing is kept/)
  refuses(dataDir, [good, 'pc/al$ha -> pc/beta'], /not a session name/)
  refuses(dataDir, [good, 'pc/alpha -> pc/beta'], /old side is named twice/)
  refuses(dataDir, ['--transcript', `pc/beta=${path.join(dir, 'sid-h.jsonl')}x`, good], /transcript .*ENOENT|not the transcript/)
  refuses(dataDir, ['--transcript', `pc/beta=${path.join(dir, 'gone', 'sid-h.jsonl')}`, good], /ENOENT/)
  refuses(dataDir, ['--transcript', `pc/beta=${path.join(dir, 'sid-x.jsonl')}`, good], /not the transcript/)
  refuses(dataDir, ['--transcript', `pc/beta=${path.join(dir, 'sid-h.jsonl')}`, good], /no events/)
  refuses(dataDir, ['--transcript', `pc/typo=${path.join(dir, 'sid-h.jsonl')}`, good], /no pair renames to pc\/typo/)
  for (const f of ['tasks.json', 'push-prefs.json']) {
    const file = path.join(dataDir, f), had = fs.existsSync(file) ? fs.readFileSync(file) : null
    fs.writeFileSync(file, '{ torn')
    refuses(dataDir, [good], new RegExp(f.replace('.', '\\.')))
    if (had) fs.writeFileSync(file, had); else fs.renameSync(file, path.join(tmp(), f))
  }
})

test('F15: what a conversation the hub no longer knows left under the old name stays, is listed, and moves when named', async () => {
  const dataDir = tmp()
  await split(dataDir)
  const lines = f => fs.readFileSync(path.join(dataDir, f), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
  const add = (f, o) => fs.appendFileSync(path.join(dataDir, f), JSON.stringify(o) + '\n')
  add('chat.jsonl', { ...lines('chat.jsonl').find(e => e.peer === 'pc/alpha'), id: 'dead-msg', conv: 'dead-conv', text: 'of a stranger' })
  add('activity.jsonl', { key: 'pc/alpha', o: 'dead-conv', ev: { ...lines('activity.jsonl').find(r => r.ev).ev, id: 'dead-ev', seq: 99, text: 'dead-ev' } })
  const stays = () => {
    assert.equal(lines('chat.jsonl').find(e => e.id === 'dead-msg').peer, 'pc/alpha')
    assert.equal(lines('activity.jsonl').find(r => r.ev?.id === 'dead-ev').key, 'pc/alpha')
  }
  const report = run(dataDir, '--apply', 'pc/alpha -> pc/beta')
  assert.match(report, /skipped conversation dead-conv: the hub no longer knows it \(1 chat entries.*1 activity events.*"pc\/@dead-conv -> pc\/beta"/)
  assert.equal(lines('chat.jsonl').find(e => e.text === 'before').peer, 'pc/beta')
  stays()
  run(dataDir, '--apply', 'pc/alpha -> pc/beta')      // nothing left of the old name but the unknown one: still not taken
  stays()
  assert.doesNotMatch(run(dataDir, '--apply', 'pc/alpha -> pc/beta', 'pc/@dead-conv -> pc/beta'), /skipped/)
  assert.equal(lines('chat.jsonl').find(e => e.id === 'dead-msg').peer, 'pc/beta')
  assert.equal(lines('activity.jsonl').find(r => r.ev?.id === 'dead-ev').key, 'pc/beta')
})

async function hubProcess(dataDir) {
  const home = tmp(), config = path.join(home, 'hub.json')
  fs.writeFileSync(config, JSON.stringify({ nodes: DEFAULT_NODES }))
  const child = spawn(process.execPath, [fileURLToPath(new URL('../hub/meshd.js', import.meta.url))], {
    env: { PATH: process.env.PATH, HOME: home, MESH_HOME: home, MESH_DATA_DIR: dataDir, MESH_HUB_CONFIG: config,
      MESH_HUB_LISTEN: '127.0.0.1:0', MESH_PAGES_LISTEN: '127.0.0.1:0' },
  })
  let out = ''
  await new Promise((resolve, reject) => {
    const seen = d => { out += d; if (out.includes('pages (public')) resolve() }
    child.stdout.on('data', seen); child.stderr.on('data', seen)
    child.on('exit', () => reject(new Error(out)))
  })
  return () => new Promise(resolve => { child.on('exit', resolve); child.kill() })
}

test('R1: --apply is refused while a hub process uses the data directory, under any path to it', async () => {
  const dataDir = tmp()
  await split(dataDir)
  const other = tmp()
  await split(other)
  const link = path.join(tmp(), 'state')                 // as /var/lib/agent-mesh -> private/agent-mesh
  fs.symlinkSync(dataDir, link)
  const stop = await hubProcess(link)
  try {
    refuses(dataDir, ['pc/alpha -> pc/beta'], /a hub \(pid \d+\) is running on .*stop it/i)
    assert.equal(tool([dataDir, 'pc/alpha -> pc/beta']).status, 0, 'a dry run is allowed')
    const r = tool([other, '--apply', 'pc/alpha -> pc/beta'])
    assert.equal(r.status, 0, `a hub on another directory is no reason to refuse: ${r.stderr}`)
  } finally { await stop() }
  run(dataDir, '--apply', 'pc/alpha -> pc/beta')
})

// the hub host is Linux and the tool reads /proc there: a made-up /proc runs that path on any system
test('R1: on the hub host the hub is found in /proc (service command line and environment)', async () => {
  const dataDir = tmp()
  await split(dataDir)
  const link = path.join(tmp(), 'state'), shim = path.join(tmp(), 'proc.cjs')
  fs.symlinkSync(dataDir, link)
  fs.writeFileSync(shim, `
    const fs = require('fs'), { existsSync, readdirSync, readFileSync } = fs
    const files = { '/proc/41/cmdline': '/usr/bin/node\\0/opt/agent-mesh/hub/meshd.js\\0',
      '/proc/41/environ': 'MESH_HOME=/var/lib/agent-mesh\\0MESH_DATA_DIR=' + process.env.FAKE_HUB_DIR + '\\0' }
    fs.existsSync = p => p === '/proc/self/cmdline' || existsSync(p)
    fs.readdirSync = (p, ...a) => p === '/proc' ? ['1', '41', 'self'] : readdirSync(p, ...a)
    fs.readFileSync = (p, ...a) => !String(p).startsWith('/proc/') ? readFileSync(p, ...a) : files[p] ?? ''
  `)
  const before = tree(dataDir)
  const r = tool([dataDir, '--apply', 'pc/alpha -> pc/beta'], { NODE_OPTIONS: `-r ${shim}`, FAKE_HUB_DIR: link })
  assert.match(r.stderr, /a hub \(pid 41\) is running/)
  assert.equal(r.status, 1)
  assert.deepEqual(tree(dataDir), before)
  assert.equal(tool([dataDir, '--apply', 'pc/alpha -> pc/beta'], { NODE_OPTIONS: `-r ${shim}`, FAKE_HUB_DIR: tmp() }).status, 0)
})

test('R2: a failed write gives exit 1, a message and the backup to restore from', async () => {
  const shim = path.join(tmp(), 'full.cjs')
  fs.writeFileSync(shim, `
    const fs = require('fs'), { renameSync, appendFileSync } = fs
    const check = p => { if (require('path').basename(String(p)) === process.env.FULL) throw new Error('ENOSPC: no space left on device') }
    fs.renameSync = (a, b) => { check(b); return renameSync(a, b) }
    fs.appendFileSync = (p, ...a) => { check(p); return appendFileSync(p, ...a) }
  `)
  for (const full of ['chat.jsonl', 'activity.jsonl', 'tasks.json', 'messages.jsonl']) {
    const dataDir = tmp()
    await split(dataDir)
    // a message still addressed to the old conversation, so messages.jsonl is written too
    const conv = JSON.parse(fs.readFileSync(path.join(dataDir, 'chat.jsonl'), 'utf8').split('\n')[0]).conv
    fs.appendFileSync(path.join(dataDir, 'messages.jsonl'), '\n' + JSON.stringify({ op: 'msg', msg: { id: 'm-late', to_node: 'pc', to_conv: conv, to_session: 'alpha' } }) + '\n')
    const before = snapshot(dataDir)
    const r = tool([dataDir, '--apply', 'pc/alpha -> pc/beta'], { NODE_OPTIONS: `-r ${shim}`, FULL: full })
    assert.equal(r.status, 1, `${full}: ${r.stdout}${r.stderr}`)
    const backup = path.join(dataDir, fs.readdirSync(dataDir).find(f => f.startsWith('backup-restore-')))
    assert.match(r.stderr, /write failed: .*ENOSPC/, full)
    assert.ok(r.stderr.includes(`cp -p '${backup}'/* '${dataDir}'/`), r.stderr)
    assert.deepEqual(snapshot(backup), before)
  }
})

// run as root on the hub host, a rewritten file must stay readable for the hub. Without root the group and the mode show it.
test('rewritten files and their backups keep owner, group and mode, also when a write fails', { skip: !process.getgroups }, async () => {
  const shim = path.join(tmp(), 'full.cjs')
  fs.writeFileSync(shim, `
    const fs = require('fs'), { renameSync } = fs
    fs.renameSync = (a, b) => { if (String(b).endsWith('tasks.json')) throw new Error('ENOSPC'); return renameSync(a, b) }
  `)
  for (const env of [{}, { NODE_OPTIONS: `-r ${shim}` }]) {
    const dataDir = tmp()
    await split(dataDir)
    fs.writeFileSync(path.join(dataDir, 'push-prefs.json'), JSON.stringify({ prefs: { 'phone/mobile': { scope: 'all', muted: ['pc/alpha'] } } }))
    const gid = process.getgroups().find(g => g !== fs.statSync(dataDir).gid)
    assert.ok(gid !== undefined, 'the test needs a second group')
    const files = [...FILES, 'push-prefs.json'].filter(f => fs.existsSync(path.join(dataDir, f)))
    for (const f of files) { fs.chownSync(path.join(dataDir, f), process.getuid(), gid); fs.chmodSync(path.join(dataDir, f), 0o640) }
    const meta = dir => files.map(f => { const s = fs.statSync(path.join(dir, f)); return [f, s.uid, s.gid, s.mode & 0o777] })
    const before = meta(dataDir)
    const r = tool([dataDir, '--apply', 'pc/alpha -> pc/beta'], env)
    assert.equal(r.status, env.NODE_OPTIONS ? 1 : 0, r.stderr)
    assert.deepEqual(meta(dataDir), before)
    assert.deepEqual(meta(path.join(dataDir, fs.readdirSync(dataDir).find(f => f.startsWith('backup-restore-')))), before)
  }
})
