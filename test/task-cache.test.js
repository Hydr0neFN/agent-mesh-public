// The local task cache <MESH_HOME>/tasks/<session_id>.json (for the status line and the ~/.claude task gate).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { startMesh, startSession } from './acceptance/helpers.js'
import { writeTaskCache, taskCachePath } from '../lib/taskcache.js'

const read = (home, sid) => JSON.parse(fs.readFileSync(taskCachePath(home, sid), 'utf8'))

test('writeTaskCache: atomic file, item fields only, anon ids and bad lists are skipped, never throws', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tcache-'))
  const list = { revision: 3, scope: 's', items: [{ id: 'a', title: 'one', status: 'doing', owner: 'sm', order: 1, secret: 'x' }] }
  assert.equal(writeTaskCache(home, 'sid-1', list), true)
  const rec = read(home, 'sid-1')
  assert.deepEqual(rec.items, [{ id: 'a', title: 'one', status: 'doing', owner: 'sm' }])
  assert.equal(rec.revision, 3); assert.equal(rec.archived, false); assert.equal(rec.session_id, 'sid-1')
  assert.deepEqual(fs.readdirSync(path.join(home, 'tasks')), ['sid-1.json'])   // no tmp left
  assert.equal(writeTaskCache(home, 'anon-xyz', list), false)
  assert.equal(writeTaskCache(home, '../evil', list), false)
  assert.equal(writeTaskCache(home, 'sid-2', null), false)
  const errs = []
  fs.writeFileSync(path.join(home, 'file'), '')
  assert.equal(writeTaskCache(path.join(home, 'file'), 'sid-3', list, { onError: e => errs.push(e) }), false)
  assert.equal(errs.length, 1)
})

test('the MCP task tools keep the cache current; handoff archives it', async () => {
  const m = await startMesh({ pages: false })
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tcache-home-'))
  const sid = randomUUID()
  const a = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'dev-a', home, sessionId: sid })
  const b = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'dev-b' })
  try {
    await a.ok('task_set', { base_revision: 0, scope: 'plan', items: [{ title: 'one', owner: 'sm', id: 'o' }, { title: 'two' }] })
    let rec = read(home, sid)
    assert.deepEqual(rec.items.map(i => [i.id, i.status, i.owner]), [['o', 'todo', 'sm'], [rec.items[1].id, 'todo', null]])
    assert.equal(rec.scope, 'plan'); assert.equal(rec.archived, false)
    await a.ok('task_update', { id: 'o', status: 'doing' })
    assert.equal(read(home, sid).items[0].status, 'doing')
    await a.ok('task_done', { id: 'o' })
    assert.equal(read(home, sid).items[0].status, 'done')
    await a.ok('task_add', { title: 'three' })
    assert.equal(read(home, sid).items.length, 3)
    await a.ok('task_handoff', { to: 'pc/dev-b' })
    assert.equal(read(home, sid).archived, true)
  } finally { await a.close(); await b.close(); await m.stop() }
})

test('mesh-mcp seeds the cache at startup: empty list when the session has none, the hub list when it has', async () => {
  const m = await startMesh({ pages: false })
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tcache-seed-'))
  const sid = randomUUID()
  let a = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'seed-a', home, sessionId: sid })
  try {
    const deadline = Date.now() + 10000
    while (!fs.existsSync(taskCachePath(home, sid)) && Date.now() < deadline) await new Promise(r => setTimeout(r, 100))
    let rec = read(home, sid)
    assert.deepEqual([rec.revision, rec.items, rec.archived, rec.session_id], [0, [], false, sid])
    assert.ok(rec.at)
    await a.ok('task_set', { base_revision: 0, items: [{ title: 'one', id: 'o' }] })
    await a.close()
    // a restart with the same session id and cache deleted: the existing hub list is fetched
    fs.rmSync(taskCachePath(home, sid))
    a = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'seed-a', home, sessionId: sid })
    const d2 = Date.now() + 10000
    while (!fs.existsSync(taskCachePath(home, sid)) && Date.now() < d2) await new Promise(r => setTimeout(r, 100))
    rec = read(home, sid)
    assert.deepEqual(rec.items.map(i => i.id), ['o'])
  } finally { await a.close(); await m.stop() }
})
