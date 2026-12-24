// Identity B1, review round 1, migration findings B (message), C (symlinks), D (counts), E + F (docs/DEPLOY.md).
// Self-contained: the input is the golden v1 data dir test/fixtures/hub-v1-datadir or a few hand-written files.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { migrateDataDir } from '../hub/migrate.js'
import { tmpDir } from './helpers.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const FIXTURE = path.join(HERE, 'fixtures', 'hub-v1-datadir')
const manifest = JSON.parse(fs.readFileSync(path.join(FIXTURE, 'manifest.json'), 'utf8'))

const dirs = []
const tmp = () => { const d = tmpDir('mesh-b1r1-'); dirs.push(d); return d }
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }) })

function copyGolden() {
  const dest = tmp()
  fs.cpSync(FIXTURE, dest, { recursive: true })
  for (const f of ['manifest.json', '.gitattributes']) fs.rmSync(path.join(dest, f), { force: true })
  return dest
}
const mk = files => { const d = tmp(); for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(d, f), c); return d }
const run = (dir, now = 1792500000000) => { const lines = []; const res = migrateDataDir({ dir, now: () => now, logger: (t, m) => lines.push(m) }); return { res, lines } }
const baks = d => fs.readdirSync(d).filter(n => /^hub\.bak-\S+$/.test(n))
// creating a symlink needs a privilege on Windows: false when the OS refuses
function trySymlink(target, link, type) {
  try { fs.symlinkSync(target, link, type); return true } catch (e) { if (e.code === 'EPERM' || e.code === 'EACCES') return false; throw e }
}
const SAID_UNCHANGED = /not (been )?changed|unchanged|untouched/i

// ---- B: unreadable sessions.json -----------------------------------------------------------------------------------

test('B1 review1 B: an unreadable sessions.json stops the start with a message that is true (no backup exists, nothing changed)', () => {
  const msg = JSON.stringify({ op: 'msg', msg: { id: 'm1', to_node: 'pc', to_session: 'dev' } }) + '\n'
  const d = mk({ 'sessions.json': '{"pc/dev": {"node":', 'messages.jsonl': msg })
  const before = fs.readdirSync(d).sort()
  assert.throws(() => run(d), e => {
    assert.match(e.message, /sessions\.json/, 'names the file')
    assert.doesNotMatch(e.message, /backup (is|was) kept/i, 'does not claim a backup that does not exist')
    assert.match(e.message, SAID_UNCHANGED, 'says nothing was changed')
    assert.match(e.message, /fix|repair|move|restore/i, 'tells what to do')
    return true
  })
  assert.deepEqual(fs.readdirSync(d).sort(), before, 'no backup, no pending note, no marker')
  assert.equal(fs.readFileSync(path.join(d, 'messages.jsonl'), 'utf8'), msg)
})

test('B1 review1 B: a sessions.json that is not an object also names the file and says nothing was changed', () => {
  const d = mk({ 'sessions.json': '[1,2]' })
  assert.throws(() => run(d), e => /sessions\.json/.test(e.message) && SAID_UNCHANGED.test(e.message))
  assert.equal(baks(d).length, 0)
})

// ---- C: symlinks ---------------------------------------------------------------------------------------------------

test('B1 review1 C: a dangling symlink in the data dir does not stop the migration and is backed up as a symlink', t => {
  const d = mk({ 'messages.jsonl': '{"op":"msg","msg":{"id":"m1"}}\n' })
  fs.mkdirSync(path.join(d, 'pages'))
  const dangling = path.join(d, 'pages', 'dangling')
  if (!trySymlink(path.join(d, 'nowhere'), dangling, 'file')) return t.skip('cannot create symlinks here')
  const { res } = run(d)
  assert.equal(res.migrated, true)
  assert.equal(fs.existsSync(path.join(d, 'migration.pending')), false, 'no pending note left behind')
  assert.ok(fs.existsSync(path.join(d, 'conversations.json')), 'marker written')
  const [bak] = baks(d)
  const copy = path.join(d, bak, 'pages', 'dangling')
  assert.ok(fs.lstatSync(copy).isSymbolicLink(), 'the backup holds a symlink, not content')
  assert.equal(fs.readlinkSync(copy), fs.readlinkSync(dangling), 'same link target string')
  assert.ok(fs.lstatSync(dangling).isSymbolicLink(), 'the original is untouched')
})

test('B1 review1 C: a symlink to a file and a symlink to a directory are copied as symlinks and never followed', t => {
  const outside = tmp()
  fs.writeFileSync(path.join(outside, 'f.txt'), 'outside')
  fs.mkdirSync(path.join(outside, 'sub'))
  fs.writeFileSync(path.join(outside, 'sub', 'g.txt'), 'deep')
  const d = mk({ 'messages.jsonl': '{"op":"msg","msg":{"id":"m1"}}\n' })
  fs.mkdirSync(path.join(d, 'pages'))
  const lf = path.join(d, 'pages', 'lf'), ld = path.join(d, 'pages', 'ld')
  if (!trySymlink(path.join(outside, 'f.txt'), lf, 'file')) return t.skip('cannot create symlinks here')
  if (!trySymlink(path.join(outside, 'sub'), ld, 'dir')) return t.skip('cannot create directory symlinks here')
  run(d)
  const [bak] = baks(d)
  for (const n of ['lf', 'ld']) {
    const copy = path.join(d, bak, 'pages', n)
    assert.ok(fs.lstatSync(copy).isSymbolicLink(), `${n} is a symlink in the backup`)
    assert.equal(fs.readlinkSync(copy), fs.readlinkSync(path.join(d, 'pages', n)), `${n}: same link target string`)
  }
  assert.equal(fs.readFileSync(path.join(outside, 'f.txt'), 'utf8'), 'outside', 'the target was not touched')
})

test('B1 review1 C: a data file that is itself a symlink is backed up as content (the rewrite replaces the link)', t => {
  const outside = tmp()
  const real = path.join(outside, 'messages.real')
  const body = '{"op":"msg","msg":{"id":"m1","to_node":"pc","to_session":"dev"}}\n'
  fs.writeFileSync(real, body)
  const d = mk({ 'sessions.json': JSON.stringify({ 'pc/dev': { node: 'pc', session: 'dev', session_id: 's1', registered_at: 1 } }) })
  if (!trySymlink(real, path.join(d, 'messages.jsonl'), 'file')) return t.skip('cannot create symlinks here')
  run(d)
  const [bak] = baks(d)
  assert.equal(fs.readFileSync(path.join(d, bak, 'messages.jsonl'), 'utf8'), body, 'the backup holds the original bytes')
  assert.equal(fs.lstatSync(path.join(d, bak, 'messages.jsonl')).isSymbolicLink(), false)
})

// ---- D: counts -----------------------------------------------------------------------------------------------------

test('B1 review1 D: the logged counts are what was migrated (sessions with a session_id, chat lines the chat store keeps)', () => {
  const d = mk({
    'sessions.json': JSON.stringify({
      'pc/dev': { node: 'pc', session: 'dev', session_id: 's1', registered_at: 1 },
      'pc/legacy': { node: 'pc', session: 'legacy', registered_at: 1, last_seen: 2 },      // no session_id: no conversation
    }),
    'chat.jsonl': [
      '{"id":"c1","peer":"pc/dev","text":"no phone: the chat store drops it"}',
      '{"phone":"p","id":"c2","peer":"pc/dev","text":"kept"}',
      '{"phone":"p","peer":"pc/dev","text":"no id: dropped too"}',
      'not json',
    ].join('\n') + '\n',
  })
  const { res, lines } = run(d)
  assert.equal(res.counts.sessions, 1)
  assert.equal(res.counts.chat, 1)
  assert.equal(lines.length, 1)
  assert.match(lines[0], /sessions=1 messages=0 asks=0 chat=1$/)
  const convs = Object.keys(JSON.parse(fs.readFileSync(path.join(d, 'conversations.json'), 'utf8')).conversations)
  assert.equal(convs.length, res.counts.sessions, 'sessions= equals the number of conversations created')
})

test('B1 review1 D: the golden fixture still logs its manifest counts', () => {
  const { res, lines } = run(copyGolden(), manifest.T0F + 3600_000)
  assert.deepEqual(res.counts, manifest.counts)
  const c = manifest.counts
  assert.ok(lines[0].endsWith(`sessions=${c.sessions} messages=${c.messages} asks=${c.asks} chat=${c.chat}`), lines[0])
})

// ---- E, F: docs/DEPLOY.md ------------------------------------------------------------------------------------------

const deploySection = () => {
  const text = fs.readFileSync(path.join(REPO, 'docs', 'DEPLOY.md'), 'utf8').replace(/\r\n/g, '\n')
  const m = /^(#+) .*Identity B1.*rollback.*$/im.exec(text)
  assert.ok(m, 'heading found')
  const rest = text.slice(m.index + m[0].length)
  const next = new RegExp(`^#{1,${m[1].length}} `, 'm').exec(rest)
  return rest.slice(0, next ? next.index : undefined)
}

test('B1 review1 E: DEPLOY.md says invalid UTF-8 bytes in kept lines become U+FFFD in the live file', () => {
  const s = deploySection()
  assert.match(s, /UTF-8/)
  assert.match(s, /U\+FFFD/)
})

test('B1 review1 F: the rollback runbook restores the code the way it is deployed (git archive | tar, not git checkout)', () => {
  const s = deploySection()
  assert.doesNotMatch(s, /git checkout/, '/opt/agent-mesh is an extract, not a git repo')
  assert.match(s, /git archive 3ead35a \| ssh <pi> '[^']*sudo tar -x -C \/opt\/agent-mesh[^']*npm ci --omit=dev'/)
})

test('B1 review1 F: the rollback applies to both Pis and both must run B1 before a failover', () => {
  const s = deploySection()
  assert.match(s, /both Pis/i)
  assert.match(s, /hub-1/)
  assert.match(s, /hub-2/)
  assert.match(s, /conversation_id/, 'names what an old-code hub drops')
  assert.match(s, /before any failover/i)
})

test('B1 review1 F: the migrated-away dir lies outside the data dir and the replica rsync root', () => {
  const s = deploySection()
  const away = /^AWAY=(\S+)/m.exec(s)
  assert.ok(away, 'AWAY= line present')
  assert.ok(!away[1].startsWith('/var/lib/private/agent-mesh/'), `AWAY (${away[1]}) is not inside /var/lib/private/agent-mesh/`)
  assert.match(away[1], /^\/var\/lib\/private\/agent-mesh-migrated-away-/)
  assert.match(s, /rsync root/i, 'explains why')
})

test('B1 review1 F: the runbook keeps the words the original rollback test requires', () => {
  const s = deploySection()
  for (const needle of ['hub.bak-', 'systemctl stop', '137f2d9']) assert.ok(s.includes(needle), needle)
})
