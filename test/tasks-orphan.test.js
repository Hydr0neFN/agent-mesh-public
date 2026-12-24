// POST /v1/tasks/orphan and `mesh task update`: the owner's hook flips the `doing` item of a dead worker to blocked without the
// session token (node-level, like the node-level report path). The store is test/tasks-store.test.js; the token routes tasks-hub.test.js.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startHub } from './helpers.js'
import { startMesh, startSession, run, MESH_CLI, fs, path } from './acceptance/helpers.js'

const NODES = { pc: { trust: 'ask-human' }, mac: { trust: 'auto' } }
const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })
async function reg(h, node, session, session_id) {
  const r = await h.call(node, 'POST', '/v1/register', { session, session_id, conversation_id: null })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return { ...r.body, node, name: session, headers: hdr(r.body) }
}
const withHub = async fn => { const h = await startHub({ nodes: NODES }); try { await fn(h) } finally { await h.stop() } }
const seed = (h, s, items) => h.call(s.node, 'POST', '/v1/tasks/set', { session: s.name, items, base_revision: 0 }, s.headers)
const orphan = (h, node, body) => h.call(node, 'POST', '/v1/tasks/orphan', body)   // no session headers: node-level
const mine = async (h, s) => (await h.call(s.node, 'GET', `/v1/tasks?session=${s.name}`, undefined, s.headers)).body.own

test('orphan: no token needed; flips doing -> blocked, appends the suffix once, a repeat changes nothing', () => withHub(async h => {
  const dev = await reg(h, 'pc', 'dev', 'sid-dev')
  const set = await seed(h, dev, [{ title: 'Excel model', status: 'doing', owner: 'w45-excel2' }, { title: 'later', status: 'todo', owner: 'w45-excel2' }])
  assert.equal(set.status, 200, JSON.stringify(set.body))
  const r = await orphan(h, 'pc', { session_id: 'sid-dev', id: 't1', status: 'blocked', title_suffix: ' (worker stopped: usage-limit)', as_agent: 'w45-excel2' })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.equal(r.body.changed, true)
  assert.deepEqual([r.body.item.status, r.body.item.title], ['blocked', 'Excel model (worker stopped: usage-limit)'])
  const again = await orphan(h, 'pc', { session: 'dev', id: 't1', title_suffix: ' (worker stopped: usage-limit)' })
  assert.equal(again.status, 200)
  assert.deepEqual([again.body.changed, again.body.skipped], [false, 'not_doing'])
  const list = await mine(h, dev)
  assert.deepEqual(list.items.map(i => [i.id, i.status, i.title]), [['t1', 'blocked', 'Excel model (worker stopped: usage-limit)'], ['t2', 'todo', 'later']])
}))

test('orphan: only a doing item with the right owner; only status blocked; the title stays within the limit', () => withHub(async h => {
  const dev = await reg(h, 'pc', 'dev', 'sid-dev')
  await seed(h, dev, [{ title: 'a', status: 'doing', owner: 'one' }, { title: 'b', status: 'todo', owner: 'one' }, { title: 'x'.repeat(200), status: 'doing', owner: 'one' }])
  const mismatch = await orphan(h, 'pc', { session: 'dev', id: 't1', as_agent: 'other' })
  assert.deepEqual([mismatch.status, mismatch.body.changed, mismatch.body.skipped], [200, false, 'owner_mismatch'])
  const todo = await orphan(h, 'pc', { session: 'dev', id: 't2' })
  assert.deepEqual([todo.body.changed, todo.body.skipped], [false, 'not_doing'])
  for (const status of ['done', 'todo', 'doing']) assert.equal((await orphan(h, 'pc', { session: 'dev', id: 't1', status })).status, 400, status)
  assert.equal((await orphan(h, 'pc', { session: 'dev', id: 't1', title_suffix: 'y'.repeat(81) })).status, 400)
  assert.equal((await orphan(h, 'pc', { session: 'dev', id: 'nope' })).status, 404)
  assert.equal((await orphan(h, 'pc', { id: 't1' })).status, 400, 'a session or session_id is required')
  assert.equal((await orphan(h, 'pc', { session: 'dev' })).status, 400, 'an id is required')
  const long = await orphan(h, 'pc', { session: 'dev', id: 't3', title_suffix: ' (worker stopped)' })
  assert.equal(long.body.item.title.length, 200)
  assert.ok(long.body.item.title.endsWith(' (worker stopped)'))
  const list = await mine(h, dev)
  assert.deepEqual(list.items.map(i => i.status), ['doing', 'todo', 'blocked'], 'the refused calls changed nothing')
}))

test('orphan: a session of another node is unknown (the node comes from the caller, never the body)', () => withHub(async h => {
  const dev = await reg(h, 'pc', 'dev', 'sid-dev')
  await seed(h, dev, [{ title: 'a', status: 'doing', owner: 'one' }])
  const r = await orphan(h, 'mac', { session: 'dev', id: 't1' })
  assert.equal(r.status, 404); assert.equal(r.body.error, 'unknown_session')
  assert.equal((await mine(h, dev)).items[0].status, 'doing')
}))

test('CLI: `mesh task update` blocks the item through the hub, prints "blocked t1" and refreshes the local task cache', async () => {
  const m = await startMesh({ pages: false })
  const s = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'dev' })
  try {
    const set = await s.call('task_set', { base_revision: 0, items: [{ title: 'Deck work', status: 'doing', owner: 'w1' }, { title: 'rest', status: 'todo' }] })
    assert.equal(set.isError, false, set.text)
    const args = ['task', 'update', '--session-id', s.sessionId, '--id', 't1', '--status', 'blocked', '--title-suffix', ' (worker stopped)', '--as-agent', 'w1']
    const env = { MESH_HUB_URL: m.nodeUrl('pc'), MESH_HOME: s.home }
    const r = await run([MESH_CLI, ...args], { env })
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stdout.trim(), 'blocked t1')
    const cache = JSON.parse(fs.readFileSync(path.join(s.home, 'tasks', `${s.sessionId}.json`), 'utf8'))
    assert.deepEqual(cache.items.map(i => [i.id, i.status, i.title]), [['t1', 'blocked', 'Deck work (worker stopped)'], ['t2', 'todo', 'rest']])
    const j = await run([MESH_CLI, ...args, '--json'], { env })
    assert.equal(j.code, 0, j.stderr)
    const env2 = JSON.parse(j.stdout)
    assert.deepEqual([env2.ok, env2.data.changed, env2.data.skipped], [true, false, 'not_doing'])
    const bad = await run([MESH_CLI, 'task', 'update', '--id', 't1'], { env })
    assert.equal(bad.code, 2)
    assert.match(bad.stderr, /--session-id or --session is required/)
    const badStatus = await run([MESH_CLI, 'task', 'update', '--id', 't1', '--session', 'dev', '--status', 'done'], { env })
    assert.equal(badStatus.code, 2)
  } finally { await s.close(); await m.stop() }
})
