// The task tools through the real MCP server: listed, list/set/add/update/done flow, revision conflict, sub-agent rules
// (as_agent), project view, handoff, the stale-list nudge on the next mesh tool result, and the instructions text.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startMesh, startSession } from './acceptance/helpers.js'
import { projectRoot } from '../lib/asks.js'

const PROJECT = projectRoot(process.cwd())
const MIN = 60_000
const TOOLS = ['task_list', 'task_set', 'task_add', 'task_update', 'task_done', 'task_handoff']

test('the task tools are listed; the instructions tell how to use them; task_set needs base_revision', async () => {
  const m = await startMesh({ pages: false })
  const s = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'dev' })
  try {
    const names = (await s.client.listTools()).tools.map(t => t.name)
    for (const n of TOOLS) assert.ok(names.includes(n), `${n} listed`)
    const set = (await s.client.listTools()).tools.find(t => t.name === 'task_set')
    assert.deepEqual(set.inputSchema.required, ['items', 'base_revision'])
    const ins = s.client.getInstructions() ?? ''
    assert.match(ins, /2-6 milestone items/)
    assert.match(ins, /as_agent/)
    assert.match(ins, /task_handoff/)
    const bad = await s.call('task_set', { items: [] })
    assert.equal(bad.isError, true)
    assert.match(bad.text, /base_revision/)
  } finally { await s.close(); await m.stop() }
})

test('flow: set, add, update, done; the list carries this project; an unchanged write does not bump the revision', async () => {
  const m = await startMesh({ pages: false })
  const s = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'dev' })
  try {
    const made = await s.ok('task_set', { base_revision: 0, scope: 'task 8', items: [{ title: 'build store' }, { title: 'build routes', status: 'doing' }] })
    assert.equal(made.base_revision, 1)
    assert.deepEqual(made.items.map(i => [i.title, i.status]), [['build store', 'todo'], ['build routes', 'doing']])
    const shown = await s.ok('task_list', {})
    assert.equal(shown.own.project, PROJECT)
    assert.equal(shown.own.scope, 'task 8')
    const added = await s.ok('task_add', { title: 'review', owner: 'sub-main', id: 'rv' })
    assert.equal(added.item.id, 'rv')
    const again = await s.ok('task_add', { title: 'review', owner: 'sub-main', id: 'rv' })
    assert.equal(again.changed, false)
    assert.equal(again.base_revision, added.base_revision)
    const upd = await s.ok('task_update', { id: 'rv', status: 'doing' })
    assert.equal(upd.item.status, 'doing')
    const done = await s.ok('task_done', { id: 'rv' })
    assert.equal(done.item.status, 'done')
    assert.ok(done.item.completed_at)
    const got = await s.ok('task_list', {})
    assert.equal(got.untrusted_data, true)
    assert.equal(got.own.counts.open, 2)
    assert.deepEqual(got.others, [])
    assert.equal((await s.call('task_list', { scope: 'all' })).isError, true)
    assert.equal((await s.call('task_add', {})).isError, true)
    assert.equal((await s.call('task_update', { id: 5 })).isError, true)
  } finally { await s.close(); await m.stop() }
})

test('conflict: a stale base_revision is refused with the current revision, never overwritten', async () => {
  const m = await startMesh({ pages: false })
  const s = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'dev' })
  try {
    await s.ok('task_set', { base_revision: 0, items: [{ title: 'one' }] })
    await s.ok('task_add', { title: 'two' })                       // revision 2
    const stale = await s.call('task_set', { base_revision: 1, items: [{ title: 'overwrite' }] })
    assert.equal(stale.isError, true)
    assert.match(stale.text, /409 conflict/)
    assert.match(stale.text, /current_revision is 2/)
    assert.match(stale.text, /base_revision 2/)
    const staleAdd = await s.call('task_add', { title: 'three', base_revision: 0 })
    assert.equal(staleAdd.isError, true)
    assert.deepEqual((await s.ok('task_list', {})).own.items.map(i => i.title), ['one', 'two'])
  } finally { await s.close(); await m.stop() }
})

test('sub-agent rules: as_agent may only change the status of items assigned to it', async () => {
  const m = await startMesh({ pages: false })
  const s = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'dev' })
  try {
    await s.ok('task_set', { base_revision: 0, items: [{ title: 'mine', owner: 'sm-a', id: 'a' }, { title: 'not mine', owner: 'sm-b', id: 'b' }] })
    const ok1 = await s.ok('task_update', { id: 'a', status: 'doing', as_agent: 'sm-a' })
    assert.equal(ok1.item.status, 'doing')
    for (const [tool, args] of [
      ['task_update', { id: 'b', status: 'doing', as_agent: 'sm-a' }],
      ['task_done', { id: 'b', as_agent: 'sm-a' }],
      ['task_update', { id: 'a', title: 'renamed', as_agent: 'sm-a' }],
      ['task_update', { id: 'a', owner: 'sm-a2', as_agent: 'sm-a' }],
      ['task_add', { title: 'new', as_agent: 'sm-a' }],
    ]) {
      const r = await s.call(tool, args)
      assert.equal(r.isError, true, `${tool} ${JSON.stringify(args)} must be refused: ${r.text}`)
    }
    assert.equal((await s.ok('task_done', { id: 'a', as_agent: 'sm-a' })).item.status, 'done')
    const list = (await s.ok('task_list', {})).own
    assert.deepEqual(list.items.map(i => [i.id, i.title, i.status, i.owner]), [['a', 'mine', 'done', 'sm-a'], ['b', 'not mine', 'todo', 'sm-b']])
  } finally { await s.close(); await m.stop() }
})

test('no project view; handoff between two sessions of one project', async () => {
  const m = await startMesh({ pages: false })
  const a = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'dev-a' })
  const b = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'dev-b' })
  try {
    await a.ok('task_set', { base_revision: 0, scope: 'tasks 1-4', items: [{ title: 'a1' }, { title: 'a2', status: 'done' }] })
    await b.ok('task_set', { base_revision: 0, scope: 'tasks 5-8', items: [{ title: 'b1' }] })
    const view = await a.ok('task_list', { scope: 'project' })
    assert.deepEqual(view.others, [], 'scope project is accepted but shows no sibling lists')
    assert.deepEqual(view.own.items.map(i => i.title), ['a1', 'a2'])
    assert.equal((await a.ok('task_list', { scope: 'own' })).others.length, 0)

    const moved = await a.ok('task_handoff', { to: 'pc/dev-b' })
    assert.equal(moved.moved, 1)
    assert.equal(moved.already, false)
    assert.deepEqual((await b.ok('task_list', {})).own.items.map(i => i.title), ['b1', 'a1'])
    const mine = await a.ok('task_list', {})
    assert.equal(mine.own.archived_at !== null, true)
    const writeAfter = await a.call('task_add', { title: 'late' })
    assert.equal(writeAfter.isError, true)                     // an archived list takes no more writes
    assert.equal((await a.call('task_handoff', { to: 'pc/nobody' })).isError, true)
  } finally { await a.close(); await b.close(); await m.stop() }
})

test('nudge: a list untouched for 11 minutes puts one line on the next mesh tool result; a task call drops it', async () => {
  const clock = { t: Date.parse('2026-10-24T10:00:00Z') }
  const m = await startMesh({ pages: false, now: () => clock.t })
  const s = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'dev', pollWaitS: 1 })
  try {
    await s.ok('task_set', { base_revision: 0, items: [{ title: 'open work' }] })
    assert.equal((await s.ok('mesh_peers', {})).task_nudge, undefined)
    clock.t += 11 * MIN
    let nudge
    for (let i = 0; i < 20 && !nudge; i++) {
      await new Promise(r => setTimeout(r, 400))
      nudge = (await s.ok('mesh_peers', {})).task_nudge
    }
    assert.match(nudge ?? '', /1 open item and was last updated 11 min ago/)
    assert.equal((await s.ok('mesh_peers', {})).task_nudge, undefined, 'said once')
    clock.t += 11 * MIN
    for (let i = 0; i < 6; i++) await new Promise(r => setTimeout(r, 400))   // touched_at did not move: no second nudge
    assert.equal((await s.ok('mesh_peers', {})).task_nudge, undefined)
    await s.ok('task_add', { title: 'second' })
    clock.t += 11 * MIN
    let again
    for (let i = 0; i < 20 && !again; i++) {
      await new Promise(r => setTimeout(r, 400))
      again = (await s.ok('mesh_peers', {})).task_nudge
    }
    assert.match(again ?? '', /2 open items/)
    // a pending nudge is dropped by a task call: the poll hands it over, task_list does not carry it, the next plain tool neither
    await s.ok('task_add', { title: 'third' })
    clock.t += 11 * MIN
    await new Promise(r => setTimeout(r, 3000))
    assert.equal((await s.ok('task_list', {})).task_nudge, undefined)
    assert.equal((await s.ok('mesh_peers', {})).task_nudge, undefined, 'a task call dropped the pending nudge')
  } finally { await s.close(); await m.stop() }
})
