// Standing pre-approval store (hub/standing.js): validation, expiry on an injected clock, immediate revoke,
// replay from standing.jsonl, project matching and the caps.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  createStandingStore, projectCovers, parseProject, parseScope, parseHours, normalizeScopeParam,
  MAX_HOURS, DEFAULT_HOURS, MAX_LIVE_PER_PROJECT, MAX_LIVE_TOTAL,
} from '../hub/standing.js'
import { tmpDir } from './helpers.js'

const H = 3600_000
function mk(opts = {}) {
  let t = 1_700_000_000_000
  const store = createStandingStore({ now: () => t, ...opts })
  return { store, advance: ms => { t += ms }, now: () => t }
}
const code = fn => { try { fn() } catch (e) { return `${e.status} ${e.code}` } return 'no error' }
const P = '/home/o/repo'

test('create: defaults to 12 hours, copies the fields, returns a live record with remaining_s', () => {
  const { store, now } = mk()
  const r = store.create({ project: `${P}/`, scope: ['merge'], node: 'phone' })
  assert.match(r.id, /^sa_[a-z0-9]{6,40}$/)
  assert.equal(r.project, P, 'no trailing slash')
  assert.deepEqual(r.scope, ['merge'])
  assert.equal(r.created_at, now())
  assert.equal(r.expires_at, now() + DEFAULT_HOURS * H)
  assert.equal(r.status, 'live')
  assert.equal(r.remaining_s, 12 * 3600)
  assert.equal(r.created_by, 'phone')
  assert.equal(r.created_by_node, 'phone')
  const other = store.create({ project: P, scope: ['merge'], hours: 1.5, node: 'phone' })
  assert.notEqual(other.id, r.id)
  assert.equal(other.expires_at, now() + 1.5 * H)
  assert.equal(store.check(P, 'merge').length, 2, 'a new record never extends or replaces another one')
})

test('validation: hours (0, negative, NaN, string, above 72), scope (empty, unknown, duplicate), project (empty, root, control chars, too long)', () => {
  assert.equal(parseHours(undefined), 12)
  assert.equal(parseHours(72), 72)
  assert.equal(parseHours(0.25), 0.25)
  for (const h of [0, -1, NaN, Infinity, 72.01, 100, '5', true, {}, []]) assert.equal(code(() => parseHours(h)), '400 bad_hours', String(h))
  assert.deepEqual(parseScope(['merge', 'deploy']), ['merge', 'deploy'])
  for (const s of [[], ['rm'], ['merge', 'merge'], 'merge', null, undefined, [1], ['merge', 'credentials'], ['MERGE']]) assert.equal(code(() => parseScope(s)), '400 bad_scope', JSON.stringify(s))
  for (const p of [undefined, null, '', '   ', '/', '//', 'C:', 'C:/', 'c:\\', 5, 'a\nb', 'x\u0000y', 'p'.repeat(301)]) assert.equal(code(() => parseProject(p)), '400 bad_project', JSON.stringify(p))
  assert.equal(parseProject('C:\\Users\\o\\repo\\'), 'C:/Users/o/repo')
  assert.equal(normalizeScopeParam(null), null)
  assert.equal(normalizeScopeParam(''), null)
  assert.equal(normalizeScopeParam('deploy'), 'deploy')
  assert.equal(code(() => normalizeScopeParam('rm')), '400 bad_scope')
  const { store } = mk()
  assert.equal(code(() => store.create({ project: P, scope: ['merge'], hours: 73 })), '400 bad_hours')
  assert.equal(store.size(), 0, 'a rejected create leaves nothing')
})

test('expiry: live until expires_at on the hub clock, then not covered; listed for 24 h; takeExpired reports once', () => {
  const { store, advance } = mk()
  const r = store.create({ project: P, scope: ['deploy'], hours: 2, node: 'phone' })
  advance(2 * H - 1)
  assert.equal(store.check(P, 'deploy').length, 1)
  advance(1)
  assert.equal(store.check(P, 'deploy').length, 0, 'ended exactly at expires_at')
  assert.equal(store.list()[0].status, 'expired')
  assert.equal(store.list()[0].remaining_s, 0)
  assert.deepEqual(store.takeExpired().map(x => x.id), [r.id])
  assert.deepEqual(store.takeExpired(), [], 'noted once')
  assert.equal(code(() => store.revoke(r.id)), '409 already_ended')
  advance(24 * H + 1)
  assert.equal(store.list().length, 0, 'finished records leave the list after 24 h')
})

test('revoke: effective at once, idempotent, 404 unknown, 409 for an expired one', () => {
  const { store, advance } = mk()
  const a = store.create({ project: P, scope: ['merge'], hours: 1, node: 'phone' })
  const b = store.create({ project: P, scope: ['merge'], hours: 1, node: 'phone' })
  assert.equal(store.revoke(a.id).changed, true)
  assert.deepEqual(store.check(P, 'merge').map(x => x.id), [b.id])
  const again = store.revoke(a.id)
  assert.equal(again.changed, false)
  assert.equal(again.record.status, 'revoked')
  assert.equal(code(() => store.revoke('sa_unknown00')), '404 not_found')
  assert.equal(code(() => store.revoke(42)), '404 not_found')
  advance(H)
  assert.equal(code(() => store.revoke(b.id)), '409 already_ended')
  assert.equal(store.takeExpired().length, 1, 'only the expired one is reported, not the revoked one')
})

test('project matching: equal, child (worktree) yes; sibling prefix, parent, reverse no; backslashes ignored, case only for drive-letter records', () => {
  assert.equal(projectCovers('/a/b', '/a/b'), true)
  assert.equal(projectCovers('/a/b', '/a/b/'), true)
  assert.equal(projectCovers('/a/b', '/a/b/.claude/wt/task'), true)
  assert.equal(projectCovers('/a/b', '/a/bc'), false, '/a/bc is not below /a/b')
  assert.equal(projectCovers('/a/b', '/a'), false, 'a record for a subfolder does not cover the parent')
  assert.equal(projectCovers('/a/b/c', '/a/b'), false)
  assert.equal(projectCovers('C:/Work/Repo', 'c:\\work\\repo\\wt\\x'), true)
  assert.equal(projectCovers('C:/Work/Repo', 'C:/Work/Repo2'), false)
  assert.equal(projectCovers('', '/a'), false)
  assert.equal(projectCovers('/a/B', '/a/b'), false, 'a POSIX record is case-sensitive')
  assert.equal(projectCovers('/a', ''), false)
  assert.equal(projectCovers('/a', undefined), false)
  const { store } = mk()
  store.create({ project: '/a/b', scope: ['merge'], node: 'phone' })
  assert.equal(store.check('/a/bc', 'merge').length, 0)
  assert.equal(store.check('/a/b/wt', 'merge').length, 1)
  assert.equal(store.check('/a/b/wt', 'deploy').length, 0, 'wrong scope')
  assert.equal(store.check('/a/b/wt').length, 1, 'no scope = any live record of the project')
  assert.equal(store.check('/other', 'merge').length, 0)
  assert.equal(store.check('/', 'merge').length, 0)
})

test('check: results carry standing: true and the rule; longest-lived first', () => {
  const { store } = mk()
  const short = store.create({ project: P, scope: ['merge'], hours: 1, node: 'phone' })
  const long = store.create({ project: P, scope: ['merge', 'deploy'], hours: 5, node: 'phone' })
  const c = store.check(P, 'merge')
  assert.deepEqual(c.map(x => x.id), [long.id, short.id])
  assert.equal(c[0].standing, true)
  assert.match(c[0].rule, /never credentials, destructive data operations or security settings/)
  assert.deepEqual(store.liveProjects(), [P])
})

test('caps: 10 live per project, 50 live in total (409 too_many_standing); ended ones do not count', () => {
  const { store, advance } = mk()
  for (let i = 0; i < MAX_LIVE_PER_PROJECT; i++) store.create({ project: P, scope: ['merge'], hours: 1, node: 'phone' })
  assert.equal(code(() => store.create({ project: `${P}/`, scope: ['merge'], node: 'phone' })), '409 too_many_standing', 'same project with a trailing slash')
  assert.doesNotThrow(() => store.create({ project: P.toUpperCase(), scope: ['merge'], node: 'phone' }), 'a POSIX path in other case is another project')
  assert.doesNotThrow(() => store.create({ project: '/home/o/other', scope: ['merge'], node: 'phone' }))
  advance(H)
  assert.doesNotThrow(() => store.create({ project: P, scope: ['merge'], node: 'phone' }), 'the ended ones free the slots')
  const t2 = mk()
  for (let i = 0; i < MAX_LIVE_TOTAL; i++) t2.store.create({ project: `/p/${i}`, scope: ['deploy'], node: 'phone' })
  assert.equal(code(() => t2.store.create({ project: '/p/new', scope: ['deploy'], node: 'phone' })), '409 too_many_standing')
})

test('replay: records, revoke and expired_noted survive a restart; a doctored expiry is clamped to 72 h; torn and unknown lines are skipped', () => {
  const file = path.join(tmpDir('standing-'), 'standing.jsonl')
  let t = 1_700_000_000_000
  const now = () => t
  const s1 = createStandingStore({ file, now })
  const a = s1.create({ project: P, scope: ['merge'], hours: 3, node: 'phone' })
  const b = s1.create({ project: P, scope: ['deploy'], hours: 3, node: 'phone' })
  const c = s1.create({ project: P, scope: ['merge'], hours: 1, node: 'phone' })
  s1.revoke(b.id)
  t += 2 * H
  s1.takeExpired()
  // hand-edit: an expiry far beyond the cap, a torn line, an unknown op, a record with a bad scope
  const forged = { ...a, id: 'sa_forged000001', expires_at: a.created_at + 1000 * H }
  const bad = { ...a, id: 'sa_badscope0001', scope: ['credentials'] }
  fs.appendFileSync(file, JSON.stringify({ op: 'create', rec: forged }) + '\n{"op":"create","rec":{"id":"sa_torn\n' + JSON.stringify({ op: 'wipe' }) + '\n' + JSON.stringify({ op: 'create', rec: bad }) + '\n')
  const warnings = []
  const s2 = createStandingStore({ file, now, logger: (_, m) => warnings.push(m) })
  const byId = Object.fromEntries(s2.list().map(r => [r.id, r]))
  assert.equal(byId[a.id].status, 'live')
  assert.equal(byId[b.id].status, 'revoked')
  assert.equal(byId[c.id].status, 'expired')
  assert.equal(byId.sa_forged000001.expires_at, a.created_at + MAX_HOURS * H, 'clamped')
  assert.equal(byId.sa_badscope0001, undefined)
  assert.equal(warnings.length, 1, 'the torn line is skipped and logged')
  assert.deepEqual(s2.takeExpired(), [], 'expired_noted persisted')
  assert.deepEqual(s2.check(P, 'deploy').map(r => r.id), [], 'a revoked record stays revoked')
  assert.deepEqual(s2.check(P, 'merge').map(r => r.id).sort(), [a.id, 'sa_forged000001'].sort())
  // compaction rewrote the log without the garbage
  assert.equal(fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).every(l => { try { JSON.parse(l); return true } catch { return false } }), true)
})

test('finished records older than 7 days are dropped at start and by sweep()', () => {
  const file = path.join(tmpDir('standing-'), 'standing.jsonl')
  let t = 1_700_000_000_000
  const s1 = createStandingStore({ file, now: () => t })
  const r = s1.create({ project: P, scope: ['merge'], hours: 1, node: 'phone' })
  s1.create({ project: P, scope: ['merge'], hours: 72, node: 'phone' })
  t += 7 * 24 * H - 1
  assert.equal(s1.sweep(), 0)
  t += 2 * H
  assert.equal(s1.sweep(), 1)
  assert.equal(s1.list().some(x => x.id === r.id), false)
  assert.equal(createStandingStore({ file, now: () => t }).size(), 1, 'and the file was compacted')
})

test('project validation: relative paths and "." / ".." segments are refused; absolute POSIX and drive-letter paths work', () => {
  for (const p of ['repo', 'a/b', './repo', '../repo', 'repo/..', '~/repo', 'file:///x', '/a/../b', '/a/./b', '/a/b/..', '/..', 'C:/a/../b', 'C:\\a\\..\\b', 'C:\\a\\.\\b', '/a\\..\\b', 'C:repo', 'C:']) {
    assert.equal(code(() => parseProject(p)), '400 bad_project', p)
  }
  assert.equal(parseProject('/a/b.c/..d/e..'), '/a/b.c/..d/e..', 'dots inside a name are fine')
  assert.equal(parseProject('C:/Users/o/repo'), 'C:/Users/o/repo')
  assert.equal(parseProject('c:\\Users\\o\\repo'), 'c:/Users/o/repo')
  const { store } = mk()
  assert.equal(code(() => store.create({ project: 'repo', scope: ['merge'], node: 'phone' })), '400 bad_project')
  assert.equal(code(() => store.create({ project: '/a/../b', scope: ['merge'], node: 'phone' })), '400 bad_project')
  assert.equal(store.size(), 0)
})

test('matching: a record for /a/b does not cover /a/b/../c (the asking path is not resolved)', () => {
  assert.equal(projectCovers('/a/b', '/a/b/../c'), false)
  assert.equal(projectCovers('/a/b', '/a/b/./c'), false)
  assert.equal(projectCovers('C:/w/r', 'C:\\w\\r\\..\\x'), false)
})

test('matching: case-insensitive ONLY when the record starts with a drive letter; POSIX records are case-sensitive', () => {
  assert.equal(projectCovers('C:/Work/Repo', 'c:/WORK/repo/wt'), true)
  assert.equal(projectCovers('c:/work/repo', 'C:\\Work\\Repo'), true)
  assert.equal(projectCovers('/Work/Repo', '/work/repo'), false)
  assert.equal(projectCovers('/work/repo', '/work/repo/WT'), true, 'the part below the record is not compared against anything')
  assert.equal(projectCovers('/work/repo', '/WORK/REPO'), false)
  const { store } = mk()
  store.create({ project: '/Work/Repo', scope: ['merge'], node: 'phone' })
  store.create({ project: 'C:/Work/Repo', scope: ['deploy'], node: 'phone' })
  assert.equal(store.check('/work/repo', 'merge').length, 0)
  assert.equal(store.check('/Work/Repo', 'merge').length, 1)
  assert.equal(store.check('c:\\work\\repo', 'deploy').length, 1)
})

test('revoke: a failed store write is surfaced (500 store_write_failed) and the record stays live and approved', () => {
  const dir = tmpDir('standing-')
  const file = path.join(dir, 'standing.jsonl')
  const warnings = []
  const { store } = mk({ file, logger: (_, m) => warnings.push(m) })
  const r = store.create({ project: P, scope: ['merge'], node: 'phone' })
  // make appends fail: move the log away and put a directory in its place (nothing is deleted)
  fs.renameSync(file, `${file}.moved`)
  fs.mkdirSync(file)
  assert.equal(code(() => store.revoke(r.id)), '500 store_write_failed')
  assert.ok(warnings.length >= 1)
  assert.equal(store.check(P, 'merge').length, 1, 'still approved: the revoke did not take effect')
  assert.equal(store.list().find(x => x.id === r.id).status, 'live')
  assert.equal(store.list().find(x => x.id === r.id).revoked_at, undefined)
  // the failure was not sticky: once the log is writable again the revoke works
  fs.rmdirSync(file)
  fs.renameSync(`${file}.moved`, file)
  assert.equal(store.revoke(r.id).changed, true)
  assert.equal(store.check(P, 'merge').length, 0)
})

test('replay: a later create line with an id that is already loaded is ignored (a revoked record is never replaced)', () => {
  const file = path.join(tmpDir('standing-'), 'standing.jsonl')
  let t = 1_700_000_000_000
  const now = () => t
  const s1 = createStandingStore({ file, now })
  const a = s1.create({ project: P, scope: ['merge'], hours: 3, node: 'phone' })
  const live = s1.create({ project: '/home/o/other', scope: ['merge'], hours: 3, node: 'phone' })
  s1.revoke(a.id)
  const dupA = { id: a.id, project: '/home/o/evil', scope: ['merge', 'deploy'], created_at: t, expires_at: t + 60 * H, created_by: 'phone', created_by_node: 'x' }
  const dupLive = { ...dupA, id: live.id }
  fs.appendFileSync(file, JSON.stringify({ op: 'create', rec: dupA }) + '\n' + JSON.stringify({ op: 'create', rec: dupLive }) + '\n')
  const s2 = createStandingStore({ file, now })
  const byId = Object.fromEntries(s2.list().map(r => [r.id, r]))
  assert.equal(byId[a.id].status, 'revoked', 'a duplicate create does not revive a revoked record')
  assert.equal(byId[a.id].project, P)
  assert.equal(byId[live.id].project, '/home/o/other', 'nor replace a live one')
  assert.deepEqual(byId[live.id].scope, ['merge'])
  assert.equal(s2.size(), 2)
  assert.equal(s2.check('/home/o/evil').length, 0)
  assert.equal(s2.check(P, 'merge').length, 0)
})
