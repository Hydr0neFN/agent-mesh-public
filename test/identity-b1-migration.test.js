// Identity Phase B, sub-phase B1, data migration (checklist rows 5, the replica rows of 6, and the tokenless transition 2.8),
// written from the test plan before the implementation: every test here is red on 137f2d9
// except 6.4, which pins the premise "the replica job only copies files" and passes by design.
// The input is the golden v1 data dir test/fixtures/hub-v1-datadir (written by the hub of 137f2d9, committed, never regenerated).
// The title of each test starts with "B1 ..."; the plan row id is in a `// row x.y` comment above it.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { execFileSync } from 'node:child_process'
import { startHub, tmpDir, stubIdentify, quiet } from './helpers.js'

// ---- shared fixtures ----------------------------------------------------------------------------------------------

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const FIXTURE = path.join(HERE, 'fixtures', 'hub-v1-datadir')
const manifest = JSON.parse(fs.readFileSync(path.join(FIXTURE, 'manifest.json'), 'utf8'))
const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'auto' } }
const UUID7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const TOKEN = /^[A-Za-z0-9_-]{43,}$/
const REASONS = ['bad_token', 'unknown_conversation', 'predecessor_mismatch', 'no_proof', 'no_token', 'other_node', 'bad_transfer', 'moved']
const OLD_COMMIT = '137f2d9'
const T_HUB = manifest.T0F + 3600_000                 // within all TTLs of the fixture
const dev = manifest.sessions.dev
const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })
const reasonsIn = result => REASONS.filter(r => new RegExp(`(?<![a-z_])${r}(?![a-z_])`).test(String(result)))

const dirs = []
const tmp = () => { const d = tmpDir('mesh-b1m-'); dirs.push(d); return d }
// rmSync(recursive) removes a junction (node_modules of an extracted old tree) without touching its target
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }) })

const allFiles = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? allFiles(path.join(dir, e.name)) : [path.join(dir, e.name)])
// { relative path (forward slashes) -> bytes } of every file under dir
const fileMap = dir => Object.fromEntries(allFiles(dir).map(f => [path.relative(dir, f).split(path.sep).join('/'), fs.readFileSync(f)]))
const baks = d => fs.readdirSync(d).filter(n => /^hub\.bak-\S+$/.test(n))
const migLine = (bak, c) => `meshd migration: backup=${bak} sessions=${c.sessions} messages=${c.messages} asks=${c.asks} chat=${c.chat}`
const migLines = lines => lines.filter(l => /migration: backup=/.test(l))

// copy of the golden dir (the copy helper drops manifest.json and .gitattributes: they are not hub files)
function copyGolden(dest = tmp()) {
  fs.cpSync(FIXTURE, dest, { recursive: true })
  for (const f of ['manifest.json', '.gitattributes']) fs.rmSync(path.join(dest, f), { force: true })
  return dest
}

// A hub (the code under test) on a data dir, fake clock x.t, logger capture x.lines
async function boot(dir, t = T_HUB) {
  const x = { t, lines: [] }
  x.h = await startHub({ nodes: NODES, dataDir: dir, now: () => x.t, ttl_seconds: 88200, hubOptions: { logger: (tag, m) => x.lines.push(`${tag} ${m}`) } })
  x.reg = (node, body, headers) => x.h.call(node, 'POST', '/v1/register', body, headers)
  x.peers = async () => (await x.h.call('pc', 'GET', '/v1/peers')).body.peers
  x.peer = async addr => (await x.peers()).find(p => p.address === addr)
  // { address -> conversation_id } of every peers row
  x.ids = async () => Object.fromEntries((await x.peers()).map(p => [p.address, p.conversation_id]))
  x.stop = async () => { if (!x.stopped) { x.stopped = true; await x.h.stop() } }
  return x
}
async function withBoot(dir, fn, t) {
  const x = await boot(dir, t)
  try { return await fn(x) } finally { await x.stop() }
}
// The old dev client: registers with the token it got from the v1 hub and no conversation fields. A re-register rotates the
// session token (the v1 hub answers with a new one and the old one stops working), so x.devHdr follows it.
async function oldDevRegister(x) {
  const r = await x.reg('pc', { session: 'dev', session_id: dev.session_id }, x.devHdr ?? hdr(dev))
  if (r.status === 200 && r.body?.token) x.devHdr = hdr({ session_id: dev.session_id, token: r.body.token })
  return r
}
const readM1 = x => x.h.call('pc', 'POST', '/v1/read', { session: 'dev', msg_id: manifest.msgs.m1 }, x.devHdr ?? hdr(dev))
const getAsk = (x, id) => x.h.call('pc', 'GET', `/v1/asks/get?session=dev&ask_id=${id}&project=%2Fwork%2Fa`, undefined, x.devHdr ?? hdr(dev))
const audit = x => x.h.hub.audit.list(100).reverse()   // oldest first

// "5.1 setup": the golden copy migrated by a first start. Returns the pieces the later rows reuse.
async function migrated() {
  const d = copyGolden()
  const src = fileMap(d)
  const x = await boot(d)
  return { d, src, x }
}

// The old commit's hub tree, extracted from git (never the working tree: master moved on)
function oldCommitAvailable() {
  try { execFileSync('git', ['-C', REPO, 'cat-file', '-e', `${OLD_COMMIT}^{commit}`], { stdio: 'ignore' }); return true } catch { return false }
}
function extractOld() {
  const old = tmp()
  const tarball = execFileSync('git', ['-C', REPO, 'archive', OLD_COMMIT, 'hub', 'lib', 'package.json'], { maxBuffer: 512 * 1024 * 1024 })
  execFileSync('tar', ['-xf', '-'], { input: tarball, cwd: old })
  fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(old, 'node_modules'), 'junction')
  return old
}
async function startOldHub(old, dir, now) {
  const { createHub, normalizeConfig } = await import(pathToFileURL(path.join(old, 'hub', 'meshd.js')).href)
  const hub = createHub({ getConfig: () => normalizeConfig({ nodes: NODES, ttl_seconds: 88200 }), dataDir: dir, identify: stubIdentify, now, logger: quiet })
  const addr = await hub.listen('127.0.0.1', 0)
  const url = `http://127.0.0.1:${addr.port}`
  const call = async (node, method, p, body, extraHeaders = {}) => {
    const headers = { 'x-test-node': node, ...extraHeaders }
    if (body !== undefined || method !== 'GET') headers['content-type'] = 'application/json'
    const res = await fetch(url + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    return { status: res.status, body: await res.json().catch(() => null) }
  }
  return { hub, call, close: () => hub.close() }
}
// "stop, restore the backup": remove every entry of d except hub.bak-*, copy the backup's contents back, delete the backup
function restoreBackup(d) {
  const [bak] = baks(d)
  for (const n of fs.readdirSync(d)) if (n !== bak) fs.rmSync(path.join(d, n), { recursive: true, force: true })
  fs.cpSync(path.join(d, bak), d, { recursive: true })
  fs.rmSync(path.join(d, bak), { recursive: true, force: true })
}

// ---- row 5: data migration ---------------------------------------------------------------------------------------

// row 5.1
test('B1 migration: the first start backs up the data dir byte-for-byte, gives every session a conversation_id and logs the counts', async () => {
  const { d, src, x } = await migrated()
  try {
    const found = baks(d)
    assert.equal(found.length, 1, `exactly one hub.bak-* in the data dir, entries: ${fs.readdirSync(d)}`)
    const bakFiles = fileMap(path.join(d, found[0]))
    for (const [rel, bytes] of Object.entries(src)) {
      assert.ok(rel in bakFiles, `the backup holds ${rel}`)
      assert.ok(bakFiles[rel].equals(bytes), `${rel} is byte-identical in the backup`)
    }
    const want = migLine(found[0], manifest.counts)
    assert.equal(x.lines.filter(l => l === want).length, 1, `exactly one "${want}" line, got: ${JSON.stringify(x.lines)}`)
    const ids = ['pc/dev', 'pc/ops', 'mac/src'].map(a => ({ a, row: null }))
    const peers = await x.peers()
    for (const e of ids) {
      e.row = peers.find(p => p.address === e.a)
      assert.ok(e.row, `peers lists ${e.a}`)
      assert.match(String(e.row.conversation_id), UUID7, `${e.a} has a UUIDv7 conversation_id`)
    }
    assert.equal(new Set(ids.map(e => e.row.conversation_id)).size, 3, 'the conversation ids are distinct')
  } finally { await x.stop() }
})

// row 5.2
test('B1 migration: messages, asks and chat are re-keyed to the conversation and old clients keep working', async () => {
  const d = copyGolden()
  const first = await boot(d)
  let devConv
  try { devConv = (await first.peer('pc/dev'))?.conversation_id } finally { await first.stop() }
  assert.match(String(devConv), UUID7, 'pc/dev has a conversation_id')
  const lines = f => fs.readFileSync(path.join(d, f), 'utf8').split('\n').filter(Boolean)
  const messages = lines('messages.jsonl')
  for (const k of ['m1', 'm2', 'm5']) {
    assert.ok(messages.some(l => l.includes(manifest.msgs[k]) && l.includes(devConv)), `a messages.jsonl line with ${k} also holds the conversation id`)
  }
  const asks = lines('asks.jsonl')
  for (const k of ['a1', 'a2']) {
    assert.ok(asks.some(l => l.includes(manifest.asks[k]) && l.includes(devConv)), `an asks.jsonl line with ${k} also holds the conversation id`)
  }
  assert.ok(lines('chat.jsonl').some(l => l.includes(devConv)), 'a chat.jsonl line holds the conversation id')
  await withBoot(d, async x => {
    const r = await oldDevRegister(x)
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(r.body.conversation_id, devConv)
    const rd = await readM1(x)
    assert.equal(rd.status, 200, JSON.stringify(rd.body))
    assert.equal((await getAsk(x, manifest.asks.a1)).body.status, 'open', 'a1 is open')
    assert.equal((await getAsk(x, manifest.asks.a2)).body.status, 'answered', 'a2 is answered')
    assert.equal((await getAsk(x, manifest.asks.a3)).body.status, 'consumed', 'a3 is consumed')
  })
})

// row 5.3
test('B1 migration: a second start is a no-op', async () => {
  const { d, x } = await migrated()
  let snapshot, bakList
  try { snapshot = await x.ids(); bakList = baks(d) } finally { await x.stop() }
  assert.equal(bakList.length, 1, 'the first start made the backup')
  for (const round of [2, 3]) {
    await withBoot(d, async y => {
      assert.deepEqual(baks(d), bakList, `still exactly one hub.bak-* after start ${round}`)
      assert.deepEqual(migLines(y.lines), [], `no migration line on start ${round}`)
      assert.deepEqual(await y.ids(), snapshot, `conversation ids unchanged after start ${round}`)
    })
  }
})

// row 5.4
test('B1 migration: an empty (fresh) data dir creates no backup; a corrupt log line is backed up verbatim and skipped', async () => {
  // (a) fresh dir
  const fresh = tmp()
  await withBoot(fresh, async x => {
    assert.deepEqual(baks(fresh), [], 'no backup of an empty data dir')
    assert.deepEqual(x.lines.filter(l => /migration:/.test(l)), [], 'no migration line')
  })
  // (b) golden copy with a corrupt line appended to messages.jsonl
  const d = copyGolden()
  fs.appendFileSync(path.join(d, 'messages.jsonl'), '{not json\n')
  const corrupted = fs.readFileSync(path.join(d, 'messages.jsonl'))
  await withBoot(d, async x => {
    const found = baks(d)
    assert.equal(found.length, 1, `exactly one hub.bak-* in the data dir, entries: ${fs.readdirSync(d)}`)
    assert.ok(fs.readFileSync(path.join(d, found[0], 'messages.jsonl')).equals(corrupted), 'the backup holds the corrupted messages.jsonl verbatim')
    assert.equal(migLines(x.lines).length, 1, `the migration line is logged: ${JSON.stringify(x.lines)}`)
    const rd = await readM1(x)
    assert.equal(rd.status, 200, JSON.stringify(rd.body))
  })
})

// row 5.5
test('B1 rollback: stop, restore the backup, and the old commit (137f2d9) serves the restored data', async t => {
  if (!oldCommitAvailable()) return t.skip(`git or ${OLD_COMMIT} not available`)
  const old = extractOld()
  const { d, src, x } = await migrated()
  await x.stop()
  assert.equal(baks(d).length, 1, `the first start left a backup to restore, entries: ${fs.readdirSync(d)}`)
  restoreBackup(d)
  const restored = fileMap(d)
  assert.deepEqual(Object.keys(restored).sort(), Object.keys(src).sort(), 'the restored dir has the files of the golden fixture')
  for (const [rel, bytes] of Object.entries(src)) assert.ok(restored[rel].equals(bytes), `${rel} is byte-identical to the golden fixture`)
  const oh = await startOldHub(old, d, () => T_HUB)
  try {
    const r = await oh.call('pc', 'POST', '/v1/register', { session: 'dev', session_id: dev.session_id }, hdr(dev))
    assert.equal(r.status, 200, JSON.stringify(r.body))
    const devH = hdr({ session_id: dev.session_id, token: r.body.token })     // the re-register rotated the token
    const rd = await oh.call('pc', 'POST', '/v1/read', { session: 'dev', msg_id: manifest.msgs.m1 }, devH)
    assert.equal(rd.status, 200, JSON.stringify(rd.body))
    const a1 = await oh.call('pc', 'GET', `/v1/asks/get?session=dev&ask_id=${manifest.asks.a1}&project=%2Fwork%2Fa`, undefined, devH)
    assert.equal(a1.body.status, 'open', 'a1 is open on the old hub')
    const peers = (await oh.call('pc', 'GET', '/v1/peers')).body.peers.map(p => p.address)
    for (const a of ['pc/dev', 'pc/ops', 'mac/src']) assert.ok(peers.includes(a), `the old hub lists ${a}`)
  } finally { await oh.close() }
})

// row 5.6
test('B1 rollback is written down in docs/DEPLOY.md', () => {
  const text = fs.readFileSync(path.join(REPO, 'docs', 'DEPLOY.md'), 'utf8')
  const m = /^(#+) .*Identity B1.*rollback.*$/im.exec(text)
  assert.ok(m, 'docs/DEPLOY.md has a heading matching /^#+ .*Identity B1.*rollback/im')
  const rest = text.slice(m.index + m[0].length)
  const next = new RegExp(`^#{1,${m[1].length}} `, 'm').exec(rest)
  const section = rest.slice(0, next ? next.index : undefined)
  for (const needle of ['hub.bak-', 'systemctl stop', OLD_COMMIT]) assert.ok(section.includes(needle), `the rollback section mentions ${needle}`)
})

// ---- row 6: back-compat (replica) ----------------------------------------------------------------------------------

// row 6.2
test('B1 back-compat: the standby replica (rsync copy of the migrated dir) reads the new format without migrating again', async () => {
  const { d, x } = await migrated()
  let primary
  try { primary = await x.ids() } finally { await x.stop() }
  assert.equal(baks(d).length, 1, 'the primary migrated and made its backup')
  const r = tmp()
  fs.cpSync(d, r, { recursive: true, preserveTimestamps: true })       // stands in for `rsync -a`
  await withBoot(r, async y => {
    assert.equal(baks(r).length, 1, 'exactly one hub.bak-* in the replica copy (the copied one)')
    assert.deepEqual(migLines(y.lines), [], 'the replica does not migrate again')
    assert.deepEqual(await y.ids(), primary, 'the replica has the primary\'s conversation ids')
    const rd = await readM1(y)
    assert.equal(rd.status, 200, JSON.stringify(rd.body))
  })
})

// row 6.3
test('B1 promotion: a standby whose rsync copy is still v1 migrates once when its hub starts (promotion), then is a no-op', async () => {
  const r = copyGolden()                                                // an rsync taken before the primary was upgraded
  let ids
  await withBoot(r, async x => {
    const found = baks(r)
    assert.equal(found.length, 1, `exactly one hub.bak-* after the first start, entries: ${fs.readdirSync(r)}`)
    const want = migLine(found[0], manifest.counts)
    assert.equal(x.lines.filter(l => l === want).length, 1, `exactly one "${want}" line, got: ${JSON.stringify(x.lines)}`)
    ids = await x.ids()
  })
  await withBoot(r, async y => {
    assert.equal(baks(r).length, 1, 'still one hub.bak-* after the second start')
    assert.deepEqual(migLines(y.lines), [], 'no migration line on the second start')
    assert.deepEqual(await y.ids(), ids, 'conversation ids unchanged')
  })
})

// row 6.4 (passes on 137f2d9 by design: a guard on the premise that "replica mode" is the rsync job)
test('B1 replica: the replica job only copies files and never runs the hub, so it never migrates on its own; backups travel with it', () => {
  const lines = fs.readFileSync(path.join(REPO, 'deploy', 'agent-mesh-replica.service'), 'utf8').split(/\r?\n/)
  const execStart = lines.filter(l => l.startsWith('ExecStart='))
  const execCond = lines.filter(l => l.startsWith('ExecCondition='))
  assert.equal(execStart.length, 1, 'one ExecStart line')
  const start = execStart[0].slice('ExecStart='.length)
  assert.ok(start.startsWith('/usr/bin/rsync -a'), 'ExecStart starts with /usr/bin/rsync -a')
  assert.ok(!start.includes('meshd'), 'ExecStart does not run meshd')
  assert.ok(!start.includes('node '), 'ExecStart does not run node')
  assert.equal(execCond.filter(l => l.includes('! systemctl is-active --quiet agent-mesh.service')).length, 1, 'exactly one ExecCondition guards on the local hub being inactive')
  assert.deepEqual(start.match(/--exclude=\S+/g), ['--exclude=*.tmp'], 'the only exclude is *.tmp (hub.bak-* is copied)')
})

// ---- row 2.8: the tokenless transition after a migration -----------------------------------------------------------

// row 2.8
test('B1 transition: a migrated (tokenless) conversation accepts the A2 proof once, issues a token, and then needs it', async () => {
  // steps (1)-(3) on one hub
  const d = copyGolden()
  await withBoot(d, async x => {
    const live = await oldDevRegister(x)                               // the old dev client is the live holder
    assert.equal(live.status, 200, JSON.stringify(live.body))
    const devConv = (await x.peer('pc/dev'))?.conversation_id
    assert.match(String(devConv), UUID7, 'pc/dev has a conversation_id')
    // (1) the A2 proof, once
    const r1 = await x.reg('pc', { session: 'dev', session_id: 'sid-B2', conversation_id: null, previous_session_id: dev.session_id, supersede: true })
    assert.equal(r1.status, 200, JSON.stringify(r1.body))
    assert.equal(r1.body.conversation_id, devConv)
    assert.equal(r1.body.lease?.epoch, 2)
    assert.match(String(r1.body.resume_token), TOKEN)
    const b2 = { token: r1.body.token, session_id: 'sid-B2' }
    const rd1 = await x.h.call('pc', 'POST', '/v1/read', { session: 'dev', msg_id: manifest.msgs.m1 }, hdr(b2))
    assert.equal(rd1.status, 200, JSON.stringify(rd1.body))
    // (2) the same proof again: a token exists now, B2 is live
    const body2 = { session: 'dev', session_id: 'sid-C2', conversation_id: null, previous_session_id: 'sid-B2', supersede: true }
    const r2 = await x.reg('pc', body2)
    assert.equal(r2.status, 409, JSON.stringify(r2.body))
    assert.equal(r2.body.error, 'name_taken')
    const e2 = audit(x).at(-1)
    assert.equal(e2?.action, 'identity.resume_refused', JSON.stringify(e2))
    assert.deepEqual(reasonsIn(e2.result), ['no_token'], `audit result: ${e2?.result}`)
    // (3) after B2 went silent: a new conversation, nothing inherited
    x.t += 46_000
    const r3 = await x.reg('pc', body2)
    assert.equal(r3.status, 200, JSON.stringify(r3.body))
    assert.notEqual(r3.body.conversation_id, devConv)
    const c2 = { token: r3.body.token, session_id: 'sid-C2' }
    const rd3 = await x.h.call('pc', 'POST', '/v1/read', { session: 'dev', msg_id: manifest.msgs.m1 }, hdr(c2))
    assert.notEqual(rd3.status, 200, 'C2 cannot read the old conversation\'s message')
    const e3 = audit(x).at(-1)
    assert.equal(e3?.action, 'identity.resume_refused', JSON.stringify(e3))
    assert.deepEqual(reasonsIn(e3.result), ['no_token'], `audit result: ${e3?.result}`)
  }, T_HUB)
  // (4) on a fresh golden copy: step (1), then the proof with the issued token
  const d2 = copyGolden()
  await withBoot(d2, async x => {
    const live = await oldDevRegister(x)
    assert.equal(live.status, 200, JSON.stringify(live.body))
    const devConv = (await x.peer('pc/dev'))?.conversation_id
    assert.match(String(devConv), UUID7, 'pc/dev has a conversation_id')
    const r1 = await x.reg('pc', { session: 'dev', session_id: 'sid-B2', conversation_id: null, previous_session_id: dev.session_id, supersede: true })
    assert.equal(r1.status, 200, JSON.stringify(r1.body))
    assert.match(String(r1.body.resume_token), TOKEN)
    const r4 = await x.reg('pc', { session: 'dev', session_id: 'sid-C2', conversation_id: devConv, resume_token: r1.body.resume_token, previous_session_id: 'sid-B2', supersede: true })
    assert.equal(r4.status, 200, JSON.stringify(r4.body))
    assert.equal(r4.body.conversation_id, devConv)
    assert.equal(r4.body.lease?.epoch, 3)
  })
})
