// Compact mesh tool output: mesh_peers is one line per peer by default (verbose: true = the full records), and task_add / task_set /
// task_update / task_done return only the affected item(s) and the new revision (base_revision), not the whole list.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startMesh, startSession } from './acceptance/helpers.js'

const CWD = '/Users/someone/projects/some-quite-long-project-directory-name/with/depth'

async function peersMesh() {
  const m = await startMesh({ pages: false })
  const s = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'dev' })
  for (let i = 1; i <= 19; i++) {
    const r = await m.call('pc', 'POST', '/v1/register', { session: `worker-${String(i).padStart(2, '0')}`, session_id: `sid-worker-${i}`, cwd: `${CWD}/${i}` })
    assert.equal(r.status, 200, JSON.stringify(r.body))
  }
  return { m, s }
}

test('mesh_peers: the default is one short line per peer, the address first, well under 2000 chars for 20 peers', async t => {
  const { m, s } = await peersMesh()
  try {
    const compact = await s.call('mesh_peers', {})
    assert.equal(compact.isError, false, compact.text)
    assert.ok(compact.text.length < 2000, `compact mesh_peers is ${compact.text.length} chars`)
    assert.equal(compact.json.you.session, 'dev')
    assert.equal(compact.json.peers.length, 20)
    for (const line of compact.json.peers) {
      assert.equal(typeof line, 'string')
      assert.ok(!line.includes('\n'), line)
      assert.match(line, /^pc\/[a-z0-9-]+ (online|offline)\b/, line)
    }
    const dev = compact.json.peers.find(l => l.startsWith('pc/dev '))
    assert.match(dev, /^pc\/dev online( \S+)?$/, 'address, state, short cwd')
    const w = compact.json.peers.find(l => l.startsWith('pc/worker-07 '))
    assert.equal(w, 'pc/worker-07 online depth/7', 'the last two cwd segments')
    assert.ok(!/session_id|last_seen|label_k|started_at|"epoch"/.test(compact.text), 'verbose fields are not in the default')
    const full = await s.call('mesh_peers', { verbose: true })
    t.diagnostic(`mesh_peers 20 peers: compact ${compact.text.length} chars, verbose ${full.text.length} chars`)
    assert.ok(full.text.length > compact.text.length * 4)
    assert.equal(full.json.peers.length, 20)
    const f = full.json.peers.find(p => p.address === 'pc/worker-07')
    for (const k of ['address', 'peer', 'label_k', 'node', 'session', 'session_id', 'last_seen', 'online', 'self', 'cwd', 'started_at']) assert.ok(k in f, `verbose keeps ${k}`)
    assert.equal(f.cwd, `${CWD}/7`)
    assert.equal(f.session_id, 'sid-worker-7')
    assert.equal((await s.call('mesh_peers', { verbose: 'yes' })).isError, true)
  } finally { await s.close(); await m.stop() }
})

const keys = o => Object.keys(o).sort()

test('task_set / task_add / task_update / task_done return the affected item(s) and base_revision, not the list', async t => {
  const m = await startMesh({ pages: false })
  const s = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'dev' })
  try {
    const items = Array.from({ length: 6 }, (_, i) => ({ title: `milestone number ${i + 1} with a longer title`, id: `m${i + 1}`, ...(i === 1 ? { status: 'doing' } : {}) }))
    const set = await s.call('task_set', { base_revision: 0, scope: 'compact', items })
    assert.equal(set.isError, false, set.text)
    t.diagnostic(`task_set result: ${set.text.length} chars`)
    assert.deepEqual(keys(set.json), ['base_revision', 'changed', 'items'])
    assert.equal(set.json.base_revision, 1)
    assert.equal(set.json.changed, true)
    assert.deepEqual(set.json.items.map(i => [i.id, i.status]), [['m1', 'todo'], ['m2', 'doing'], ['m3', 'todo'], ['m4', 'todo'], ['m5', 'todo'], ['m6', 'todo']])
    assert.ok(!/"counts"|"project"|"touched_at"|"session"|created_at|"order"/.test(set.text), 'no list fields in the set result')

    const add = await s.call('task_add', { title: 'extra', id: 'x1', base_revision: set.json.base_revision })
    assert.deepEqual(keys(add.json), ['base_revision', 'changed', 'item'])
    assert.equal(add.json.item.id, 'x1')
    assert.equal(add.json.base_revision, 2)
    assert.ok(add.text.length < 400, `${add.text.length} chars: ${add.text}`)

    const upd = await s.call('task_update', { id: 'x1', status: 'doing', base_revision: add.json.base_revision })
    assert.deepEqual(keys(upd.json), ['base_revision', 'changed', 'item'])
    assert.deepEqual([upd.json.item.id, upd.json.item.status, upd.json.base_revision], ['x1', 'doing', 3])
    assert.ok(upd.text.length < 400, upd.text)

    const done = await s.call('task_done', { id: 'x1', base_revision: upd.json.base_revision })
    assert.deepEqual(keys(done.json), ['base_revision', 'changed', 'item'])
    assert.deepEqual([done.json.item.id, done.json.item.status, done.json.base_revision], ['x1', 'done', 4])
    assert.ok(done.json.item.completed_at)
    assert.ok(done.text.length < 400, done.text)
    t.diagnostic(`task_done result: ${done.text.length} chars`)

    // an unchanged write keeps the revision
    const same = await s.ok('task_update', { id: 'x1', status: 'done' })
    assert.deepEqual([same.changed, same.base_revision], [false, 4])

    // task_list stays full
    const list = await s.ok('task_list', {})
    assert.equal(list.own.revision, 4)
    assert.equal(list.own.items.length, 7)
    assert.ok(list.own.counts && list.own.project)
  } finally { await s.close(); await m.stop() }
})

test('task_*: a stale base_revision still gives the 409 conflict with the current revision', async () => {
  const m = await startMesh({ pages: false })
  const s = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'dev' })
  try {
    await s.ok('task_set', { base_revision: 0, items: [{ title: 'one', id: 'a' }] })
    const r2 = await s.ok('task_add', { title: 'two', id: 'b' })
    assert.equal(r2.base_revision, 2)
    for (const [tool, args] of [
      ['task_set', { base_revision: 1, items: [{ title: 'overwrite' }] }],
      ['task_add', { title: 'three', base_revision: 1 }],
      ['task_update', { id: 'a', status: 'doing', base_revision: 1 }],
      ['task_done', { id: 'a', base_revision: 1 }],
    ]) {
      const r = await s.call(tool, args)
      assert.equal(r.isError, true, tool)
      assert.match(r.text, /409 conflict/, tool)
      assert.match(r.text, /current_revision is 2/, tool)
      assert.match(r.text, /base_revision 2/, tool)
    }
    // the revision from the last result is accepted
    const ok = await s.ok('task_done', { id: 'a', base_revision: r2.base_revision })
    assert.equal(ok.base_revision, 3)
  } finally { await s.close(); await m.stop() }
})
