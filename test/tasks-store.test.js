// Task-list store (hub/tasks.js): revisions and compare-and-set, ids/order, caps, sub-agent rights, handoff,
// retention sweep, persistence and text safety.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createTaskStore, TaskError, TASK_LIMITS, STATUSES, OPEN_STATUSES } from '../hub/tasks.js'

const T0 = 1_800_000_000_000
const ME = { key: 'conv-1', node: 'pc', session: 'dev', project: '/work/app' }
const ME2 = { key: 'conv-2', node: 'pc', session: 'review', project: '/work/app' }

function mk(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tasks-store-'))
  const file = path.join(dir, 'tasks.json')
  const clock = { t: T0 }
  const store = createTaskStore({ file, now: () => clock.t, ...opts })
  return { dir, file, clock, store }
}
const errOf = fn => { try { fn() } catch (e) { return e } throw new Error('expected an error') }
const codeOf = fn => { try { fn() } catch (e) { return e instanceof TaskError ? `${e.status} ${e.code}` : `other ${e.message}` } return 'no error' }

test('constants: limits, statuses and open statuses', () => {
  assert.deepEqual(TASK_LIMITS, { title: 200, scope: 200, owner: 60, open: 100, total: 300, lists: 1000, retainMs: 30 * 24 * 3600_000 })
  assert.deepEqual(STATUSES, ['todo', 'doing', 'blocked', 'done', 'cancelled'])
  assert.deepEqual(OPEN_STATUSES, ['todo', 'doing', 'blocked'])
})

test('set: creates the list, requires base_revision, stale revision is a 409 with current_revision', () => {
  const { store, clock } = mk()
  assert.equal(store.get(ME.key), null)
  assert.equal(codeOf(() => store.set(ME, { scope: 's', items: [] })), '400 bad_base_revision')

  const created = store.set(ME, { scope: 'build', items: [{ title: 'first' }, { title: 'second', status: 'done' }], base_revision: 0 })
  assert.equal(created.changed, true)
  assert.equal(created.list.revision, 1)
  assert.deepEqual(created.list.items.map(it => it.id), ['t1', 't2'])
  assert.deepEqual(created.list.items.map(it => it.order), [1, 2])
  assert.deepEqual(created.list.counts, { open: 1, total: 2 })
  assert.equal('next_id' in created.list, false)
  assert.equal(created.list.scope, 'build')
  assert.equal(created.list.node, ME.node)
  assert.equal(created.list.handed_to, null)

  const stale = errOf(() => store.set(ME, { scope: 'other', items: [], base_revision: 0 }))
  assert.equal(stale.status, 409)
  assert.equal(stale.code, 'conflict')
  assert.equal(stale.current_revision, 1)
  assert.equal(stale.list.revision, 1)
  assert.equal(stale.list.scope, 'build')

  // identical content (scope + id/title/status/owner in order): no write, no bump, only touched_at and meta move
  clock.t += 1000
  const same = store.set({ ...ME, project: '/work/app2' }, {
    scope: 'build',
    items: [{ id: 't1', title: 'first' }, { id: 't2', title: 'second', status: 'done' }],
    base_revision: 1,
  })
  assert.equal(same.changed, false)
  assert.equal(same.list.revision, 1)
  assert.equal(same.list.updated_at, T0)
  assert.equal(same.list.touched_at, T0 + 1000)
  assert.equal(same.list.project, '/work/app2')
  assert.deepEqual(same.list.items.map(it => it.created_at), [T0, T0])
  assert.deepEqual(same.list.items.map(it => it.completed_at), [null, T0])
})

test('set: omitted items are dropped, order is renumbered, generated ids are never reused', () => {
  const { store } = mk()
  store.set(ME, { items: [{ title: 'a' }, { title: 'b' }, { title: 'c' }], base_revision: 0 })
  const r = store.set(ME, { items: [{ id: 't3', title: 'c' }], base_revision: 1 })
  assert.deepEqual(r.list.items.map(it => [it.id, it.order]), [['t3', 1]])
  assert.equal(r.list.counts.total, 1)

  const add = store.add(ME, { title: 'd' })
  assert.equal(add.item.id, 't4', 't1 and t2 are not reused')
  assert.equal(add.item.order, 2)

  const withId = store.add(ME, { title: 'e', id: 't9' })
  assert.equal(withId.item.id, 't9')
  const next = store.add(ME, { title: 'f' })
  assert.equal(next.item.id, 't10', 'a caller-given numeric id moves next_id past it')
})

test('caps: at most 100 open and 300 items; done items do not count as open', () => {
  const { store } = mk()
  const open = Array.from({ length: 100 }, (_, i) => ({ title: `open ${i}` }))
  const done = Array.from({ length: 200 }, (_, i) => ({ title: `done ${i}`, status: 'done' }))
  const ok = store.set(ME, { items: [...open, ...done], base_revision: 0 })
  assert.equal(ok.list.counts.total, 300)
  assert.equal(ok.list.counts.open, 100)

  const tooOpen = errOf(() => store.set(ME, { items: [...open, { title: 'one more' }], base_revision: 1 }))
  assert.equal(tooOpen.status, 400)
  assert.equal(tooOpen.code, 'too_many_open')

  const many = Array.from({ length: 301 }, (_, i) => ({ title: `d${i}`, status: 'done' }))
  const tooMany = errOf(() => store.set(ME, { items: many, base_revision: 1 }))
  assert.equal(tooMany.status, 400)
  assert.equal(tooMany.code, 'too_many')

  // add respects the total cap on the full list, and the open cap on one that is not full
  assert.equal(codeOf(() => store.add(ME, { title: 'overflow', status: 'done' })), '400 too_many')
  const openOnly = { ...ME, key: 'conv-open' }
  store.set(openOnly, { items: open, base_revision: 0 })
  assert.equal(codeOf(() => store.add(openOnly, { title: 'open overflow' })), '400 too_many_open')
  assert.equal('counts' in store.get(ME.key), false, 'get() returns the stored shape, not the view')
})

test('validation: bad_title, bad_status, bad_owner, bad_scope, duplicate_id', () => {
  const { store } = mk()
  store.set(ME, { items: [{ title: 'a' }], base_revision: 0 })
  const bad = (items, scope) => errOf(() => store.set(ME, { scope, items, base_revision: 1 }))

  assert.equal(bad([{ title: '   ' }]).code, 'bad_title')
  assert.equal(bad([{ title: 'x'.repeat(TASK_LIMITS.title + 1) }]).code, 'bad_title')
  assert.equal(bad([{ title: 'a', status: 'nope' }]).code, 'bad_status')
  assert.equal(bad([{ title: 'a', owner: 'o'.repeat(TASK_LIMITS.owner + 1) }]).code, 'bad_owner')
  assert.equal(bad([{ title: 'a' }], 's'.repeat(TASK_LIMITS.scope + 1)).code, 'bad_scope')
  assert.equal(bad([{ id: 'dup', title: 'a' }, { id: 'dup', title: 'b' }]).code, 'duplicate_id')
  assert.equal(bad([{ id: 'bad id!', title: 'a' }]).code, 'bad_id')

  // the limit is checked after redaction, so a long secret shrinks below it
  const secret = 'sk-ant-api03-' + 'a'.repeat(40)
  const r = store.set(ME, { items: [{ title: `x ${secret} ${'y'.repeat(180)}` }], base_revision: 1 })
  assert.ok(r.list.items[0].title.length <= TASK_LIMITS.title)
  assert.ok(!r.list.items[0].title.includes(secret))
})

test('text safety: control characters collapse and secrets are redacted before storage', () => {
  const { store } = mk()
  const secret = 'sk-ant-api03-' + 'a'.repeat(40)
  const r = store.set(ME, {
    scope: `build\n${secret}`,
    items: [{ title: `fix\n\t${secret}\u0007now`, owner: `dev\n${secret}` }],
    base_revision: 0,
  })
  const item = r.list.items[0]
  assert.equal(item.title, 'fix [redacted] now')
  assert.equal(item.owner, 'dev [redacted]')
  assert.equal(r.list.scope, 'build [redacted]')
  assert.ok(!JSON.stringify(r.list).includes(secret))
  assert.ok(!JSON.stringify(store.get(ME.key)).includes(secret))
  assert.ok(!fs.readFileSync(path.join(path.dirname(store.file), 'tasks.json'), 'utf8').includes(secret), 'the file holds no raw token')

  // empty after processing -> bad_title; an empty owner becomes null
  assert.equal(codeOf(() => store.set(ME, { items: [{ title: '\n\u0007 ' }], base_revision: 1 })), '400 bad_title')
  const noOwner = store.set(ME, { items: [{ title: 'plain', owner: '   ' }], base_revision: 1 })
  assert.equal(noOwner.list.items[0].owner, null)
})

test('add: appends; re-adding an existing id returns it unchanged; stale base_revision conflicts', () => {
  const { store, clock } = mk()
  const first = store.add(ME, { title: 'one', status: 'doing', owner: 'alice' })
  assert.equal(first.changed, true)
  assert.equal(first.list.revision, 1)
  assert.equal(first.item.id, 't1')
  assert.equal(first.item.completed_at, null)

  clock.t += 1000
  const again = store.add(ME, { id: 't1', title: 'ignored', base_revision: 0 })
  assert.equal(again.existing, true)
  assert.equal(again.changed, false)
  assert.equal(again.item.title, 'one')
  assert.equal(again.list.revision, 1)
  assert.equal(store.get(ME.key).touched_at, T0, 'an existing id neither touches the list nor answers a stale base_revision')

  const stale = errOf(() => store.add(ME, { title: 'two', base_revision: 0 }))
  assert.equal(stale.status, 409)
  assert.equal(stale.current_revision, 1)
  const ok = store.add(ME, { title: 'two', base_revision: 1 })
  assert.equal(ok.list.revision, 2)
  assert.equal(ok.item.id, 't2')
  assert.deepEqual(ok.list.items.map(it => it.order), [1, 2])
})

test('update/done: no-op writes touch only; done sets completed_at and reopening clears it; scope is list-wide', () => {
  const { store, clock } = mk()
  store.set(ME, { scope: 'v1', items: [{ title: 'a', owner: 'alice' }], base_revision: 0 })

  clock.t += 10
  const noop = store.update(ME, { id: 't1', title: 'a', owner: 'alice', status: 'todo', scope: 'v1' })
  assert.equal(noop.changed, false)
  assert.equal(noop.list.revision, 1)
  assert.equal(noop.list.updated_at, T0)
  assert.equal(noop.list.touched_at, T0 + 10)
  assert.equal(codeOf(() => store.update(ME, { id: 'nope' })), '404 not_found')

  clock.t += 10
  const done = store.done(ME, { id: 't1' })
  assert.equal(done.changed, true)
  assert.equal(done.item.status, 'done')
  assert.equal(done.item.completed_at, T0 + 20)
  assert.equal(done.list.revision, 2)
  assert.equal(done.list.counts.open, 0)
  assert.equal(store.get(ME.key).items[0].updated_at, T0 + 20)

  clock.t += 10
  const reopened = store.update(ME, { id: 't1', status: 'doing', title: 'a2', scope: 'v2' })
  assert.equal(reopened.item.completed_at, null)
  assert.equal(reopened.item.title, 'a2')
  assert.equal(reopened.list.scope, 'v2')
  assert.equal(reopened.list.revision, 3)
  assert.equal(reopened.list.counts.open, 1)

  // done again is a no-op
  store.done(ME, { id: 't1' })
  const rev = store.get(ME.key).revision
  store.update(ME, { id: 't1', status: 'done' })
  assert.equal(store.get(ME.key).revision, rev)
  // a done item keeps its completed_at
  assert.equal(store.get(ME.key).items[0].completed_at, T0 + 30)

  assert.equal(codeOf(() => store.update(ME2, { id: 't1' })), '404 not_found')
  assert.equal(codeOf(() => store.add(ME, { title: 'x', base_revision: 2 })), '409 conflict')
})

test('sub-agents: only the status of their own items; everything else is 403; main is unrestricted', () => {
  const { store } = mk()
  store.set(ME, { items: [{ title: 'mine', owner: 'alice' }, { title: 'theirs', owner: 'bob' }], base_revision: 0 })
  const alice = { agent: 'alice' }

  assert.equal(store.update(ME, { id: 't1', status: 'doing' }, alice).item.status, 'doing')
  assert.equal(codeOf(() => store.update(ME, { id: 't2', status: 'doing' }, alice)), '403 forbidden')
  assert.equal(codeOf(() => store.update(ME, { id: 't1', title: 'renamed' }, alice)), '403 forbidden')
  assert.equal(codeOf(() => store.update(ME, { id: 't1', owner: 'alice' }, alice)), '403 forbidden')
  assert.equal(codeOf(() => store.update(ME, { id: 't1', scope: 'x' }, alice)), '403 forbidden')
  assert.equal(codeOf(() => store.update(ME, { id: 't1', status: 'cancelled' }, alice)), '403 forbidden')
  assert.equal(codeOf(() => store.add(ME, { title: 'new' }, alice)), '403 forbidden')
  assert.equal(codeOf(() => store.set(ME, { items: [], base_revision: 1 }, alice)), '403 forbidden')
  assert.equal(codeOf(() => store.handoff(ME.key, ME2, { agent: 'alice' })), '403 forbidden')

  // done is a status update of an owned item
  const d = store.done(ME, { id: 't1' }, alice)
  assert.equal(d.item.status, 'done')
  assert.equal(d.item.completed_at, T0)
  assert.equal(codeOf(() => store.done(ME, { id: 't2' }, alice)), '403 forbidden')

  // main agent (null or absent) is unrestricted
  const main = store.update(ME, { id: 't2', title: 'renamed', owner: 'carol', status: 'cancelled' })
  assert.equal(main.item.status, 'cancelled')
  assert.equal(main.item.owner, 'carol')
  assert.equal(main.item.title, 'renamed')
  assert.equal(store.update(ME, { id: 't2', status: 'todo' }, { agent: null }).item.status, 'todo')
})

test('handoff: open items move to the end of the target with new ids; the source keeps done items and is archived', () => {
  const { store, clock } = mk()
  store.set(ME, {
    scope: 'from',
    items: [
      { title: 'open one', status: 'todo', owner: 'alice' },
      { title: 'done one', status: 'done' },
      { title: 'doing', status: 'doing', owner: 'bob' },
    ],
    base_revision: 0,
  })
  store.set(ME2, { scope: 'to', items: [{ title: 'existing', status: 'blocked' }], base_revision: 0 })

  clock.t += 5
  const r = store.handoff(ME.key, ME2)
  assert.deepEqual(r, { moved: 2, already: false })
  const target = store.get(ME2.key)
  assert.deepEqual(target.items.map(it => [it.id, it.title, it.status, it.owner, it.order]), [
    ['t1', 'existing', 'blocked', null, 1],
    ['t2', 'open one', 'todo', 'alice', 2],
    ['t3', 'doing', 'doing', 'bob', 3],
  ])
  assert.equal(target.revision, 2)
  assert.deepEqual(store.view(target).counts, { open: 3, total: 3 })

  const src = store.get(ME.key)
  assert.deepEqual(src.items.map(it => it.title), ['done one'])
  assert.equal(src.items[0].order, 1)
  assert.equal(src.archived_at, T0 + 5)
  assert.equal(src.handed_to, ME2.key)
  assert.equal(src.revision, 2)
  assert.deepEqual(store.view(src).counts, { open: 0, total: 1 })

  // repeating to the same target is idempotent and changes nothing
  const again = store.handoff(ME.key, ME2)
  assert.equal(again.moved, 0)
  assert.equal(again.already, true)
  assert.equal(store.get(ME2.key).revision, 2)
  assert.equal(store.get(ME.key).revision, 2)

  // another target is refused, and so is any write to the archived list
  assert.equal(codeOf(() => store.handoff(ME.key, { ...ME, key: 'conv-3' })), '409 archived')
  assert.equal(codeOf(() => store.add(ME, { title: 'late' })), '409 archived')
  assert.equal(codeOf(() => store.set(ME, { items: [], base_revision: 2 })), '409 archived')
})

test('handoff: target cap, missing source, created target and main-only', () => {
  const { store } = mk()
  store.set(ME2, { items: Array.from({ length: 100 }, (_, i) => ({ title: `t${i}` })), base_revision: 0 })
  store.add(ME, { title: 'move me' })

  const e = errOf(() => store.handoff(ME.key, ME2))
  assert.equal(e.status, 409)
  assert.equal(e.code, 'too_many_open')
  assert.equal(store.get(ME.key).archived_at, null, 'nothing changes on the source')
  assert.equal(store.get(ME2.key).revision, 1, 'nothing changes on the target')

  assert.equal(codeOf(() => store.handoff('nope', ME2)), '404 not_found')

  const empty = { key: 'conv-4', node: 'pc', session: 'fresh', project: '/work/new' }
  const r = store.handoff(ME.key, empty)
  assert.equal(r.moved, 1)
  const moved = store.get('conv-4')
  assert.equal(moved.node, 'pc')
  assert.equal(moved.session, 'fresh')
  assert.equal(moved.project, '/work/new')
  assert.equal(moved.revision, 1)
  assert.deepEqual(moved.items.map(it => [it.id, it.title, it.order]), [['t1', 'move me', 1]])
})

test('sweep: terminal items and stale lists leave after the 30-day retention; touched_at does not move', () => {
  const { store, clock } = mk()
  store.set(ME, {
    items: [
      { title: 'old done', status: 'done' },
      { title: 'old cancelled', status: 'cancelled' },
      { title: 'old open' },
    ],
    base_revision: 0,
  })
  clock.t = T0 + TASK_LIMITS.retainMs + 1
  // a terminal item inside the retention window stays
  store.add(ME, { title: 'fresh done', status: 'done' })
  const freshDone = store.get(ME.key).items.find(it => it.title === 'fresh done').completed_at
  assert.equal(freshDone, clock.t)
  const touched = store.get(ME.key).touched_at

  const r = store.sweep(clock.t)
  assert.deepEqual(r, { items: 2, lists: 0 })
  const list = store.get(ME.key)
  assert.deepEqual(list.items.map(it => it.title), ['old open', 'fresh done'])
  assert.equal(list.revision, 3)
  assert.equal(list.touched_at, touched, 'sweep does not touch')

  // an archived list older than the retention leaves
  store.set(ME2, { items: [{ title: 'x' }], base_revision: 0 })
  clock.t += 1
  store.handoff(ME.key, ME2)
  clock.t += TASK_LIMITS.retainMs + 1
  const r2 = store.sweep(clock.t)
  assert.equal(r2.lists, 1)
  assert.equal(store.get(ME.key), null)
  assert.ok(store.get(ME2.key))

  // an empty, non-archived list older than the retention leaves too
  const emptyMe = { key: 'conv-5', node: 'pc', session: 's', project: '' }
  store.set(emptyMe, { items: [], base_revision: 0 })
  clock.t += TASK_LIMITS.retainMs + 1
  const r3 = store.sweep(clock.t)
  assert.equal(r3.lists, 1)
  assert.equal(store.get('conv-5'), null)
})

test('persistence: round-trip, deep copies, torn file and a missing directory', () => {
  const { store, file, clock } = mk()
  store.set(ME, { scope: 's', items: [{ title: 'a', owner: 'alice' }], base_revision: 0 })
  store.add(ME, { title: 'b', status: 'done' })

  const reopened = createTaskStore({ file, now: () => clock.t })
  assert.deepEqual(reopened.get(ME.key), store.get(ME.key))
  assert.deepEqual(reopened.all().map(l => l.key), [ME.key])
  assert.equal(reopened.get(ME.key).revision, 2)
  assert.equal(reopened.get(ME.key).items[1].created_at, T0)

  // returned lists and items are deep copies
  const copy = reopened.get(ME.key)
  copy.items[0].title = 'hacked'
  copy.items.pop()
  assert.equal(reopened.get(ME.key).items[0].title, 'a')
  assert.equal(reopened.get(ME.key).items.length, 2)

  // a torn file starts empty and never throws
  fs.writeFileSync(file, '{"schema":1,"lists":{"x":')
  const torn = createTaskStore({ file, now: () => clock.t })
  assert.deepEqual(torn.all(), [])
  assert.equal(torn.get(ME.key), null)

  fs.writeFileSync(file, 'not json at all')
  assert.deepEqual(createTaskStore({ file, now: () => clock.t }).all(), [])

  // the directory is created when it does not exist
  const nested = path.join(os.tmpdir(), `tasks-store-new-${process.pid}-${Date.now()}`, 'deep', 'tasks.json')
  const s2 = createTaskStore({ file: nested, now: () => clock.t })
  s2.set({ key: 'k', node: 'n', session: 's', project: 'p' }, { items: [{ title: 'a' }], base_revision: 0 })
  assert.ok(fs.existsSync(nested))
  assert.equal(createTaskStore({ file: nested, now: () => clock.t }).get('k').revision, 1)
})

test('persistence: malformed fields are clamped and bad items dropped', () => {
  const { file, clock } = mk()
  fs.writeFileSync(file, JSON.stringify({
    schema: 1,
    lists: {
      k: {
        node: 7, session: null, project: 'p', scope: 'x'.repeat(TASK_LIMITS.scope + 50),
        revision: -3, next_id: 'nope', created_at: 'bad', updated_at: 5, touched_at: 6,
        archived_at: 'nope', handed_to: 42,
        items: [
          { id: 't1', title: 'ok' },
          { id: 't1', title: 'duplicate' },
          { id: 'bad id', title: 'bad id' },
          { id: 't2', title: '   ' },
          { id: 't3', title: 'x'.repeat(TASK_LIMITS.title + 30), status: 'weird', owner: 'o'.repeat(TASK_LIMITS.owner + 10) },
          { id: 't4', title: 'status ok', status: 'done', completed_at: 7 },
          null,
        ],
      },
      broken: null,
    },
  }))
  const store = createTaskStore({ file, now: () => clock.t })
  const list = store.get('k')
  assert.equal(list.node, '')
  assert.equal(list.session, '')
  assert.equal(list.scope.length, TASK_LIMITS.scope)
  assert.equal(list.revision, 0)
  assert.equal(list.archived_at, null)
  assert.equal(list.handed_to, null)
  assert.equal(list.created_at, T0)
  assert.deepEqual(list.items.map(it => it.id), ['t1', 't3', 't4'])
  assert.deepEqual(list.items.map(it => it.order), [1, 2, 3])
  assert.equal(list.items[1].status, 'todo')
  assert.equal(list.items[1].title.length, TASK_LIMITS.title)
  assert.equal(list.items[1].owner.length, TASK_LIMITS.owner)
  assert.equal(list.items[2].completed_at, 7)
  assert.equal(store.get('broken'), null)
  // next_id moved past every loaded tN, so a fresh generated id does not reuse one
  const probe = store.add({ key: 'k', node: '', session: '', project: '' }, { title: 'probe', status: 'done' })
  assert.equal(probe.item.id, 't5')
})

test('revision never decreases and order is renumbered on every write', () => {
  const { store, clock } = mk()
  let last = 0
  const check = () => {
    const list = store.get(ME.key)
    assert.ok(list.revision >= last, 'revision never goes down')
    last = list.revision
    assert.deepEqual(list.items.map(it => it.order), list.items.map((_, i) => i + 1))
  }
  store.set(ME, { items: [{ title: 'a' }, { title: 'b' }, { title: 'c' }], base_revision: 0 }); check()
  store.update(ME, { id: 't2', status: 'done' }); check()
  store.set(ME, { items: [{ id: 't3', title: 'c' }, { id: 't1', title: 'a' }], base_revision: 2 }); check()
  store.add(ME, { title: 'd' }); check()
  store.done(ME, { id: 't1' }); check()
  clock.t += TASK_LIMITS.retainMs + 1
  store.sweep(clock.t); check()
  assert.ok(last >= 6)
  assert.deepEqual(store.get(ME.key).items.map(it => it.id), ['t3', 't4'], 'only the old done item left')
})

test('review 1: an oversized generated-looking id cannot overflow next_id, hang the id scan or duplicate ids', () => {
  const { store } = mk()
  const big = 't' + '9'.repeat(39)
  store.add(ME, { title: 'a', id: big })
  store.add(ME, { title: 'b' })
  store.add(ME, { title: 'c' })
  const ids = store.get(ME.key).items.map(it => it.id)
  assert.equal(new Set(ids).size, 3)
  assert.ok(ids.every(id => /^[A-Za-z0-9_-]{1,40}$/.test(id)), ids.join())
  const r = store.set(ME2, { items: [{ id: big, title: 'x' }, { title: 'y' }, { title: 'z' }], base_revision: 0 })
  assert.equal(new Set(r.list.items.map(it => it.id)).size, 3)
})

test('review 1: reopening a finished item cannot push a list past the open cap', () => {
  const { store } = mk()
  const items = Array.from({ length: TASK_LIMITS.open }, (_, i) => ({ title: 'o' + i }))
  items.push({ id: 'd1', title: 'finished', status: 'done' })
  store.set(ME, { items, base_revision: 0 })
  assert.equal(codeOf(() => store.update(ME, { id: 'd1', status: 'todo' })), '400 too_many_open')
  assert.equal(store.get(ME.key).items.filter(it => it.status !== 'done').length, TASK_LIMITS.open)
  assert.equal(store.get(ME.key).items.find(it => it.id === 'd1').status, 'done')
})

test('review 1: a secret-looking id is refused, not stored', () => {
  const { store } = mk()
  assert.equal(codeOf(() => store.add(ME, { title: 'a', id: 'ghp_abcdefghijklmnopqrstuvwxyz0123456789' })), '400 bad_id')
  assert.equal(codeOf(() => store.set(ME, { items: [{ id: 'ghp_abcdefghijklmnopqrstuvwxyz0123456789', title: 'a' }], base_revision: 0 })), '400 bad_id')
})

test('review 1: a write that changes nothing does not rewrite the file; the number of lists is capped', () => {
  const { store, file } = mk()
  store.set(ME, { items: [{ title: 'a' }], base_revision: 0 })
  const before = fs.statSync(file).mtimeMs
  fs.utimesSync(file, new Date(0), new Date(0))
  store.update(ME, { id: 't1', status: 'todo' })
  store.set(ME, { items: [{ id: 't1', title: 'a' }], base_revision: 1 })
  assert.equal(fs.statSync(file).mtimeMs, 0, 'file untouched by no-op writes')
  assert.ok(before > 0)
  const small = mk()
  for (let i = 0; i < TASK_LIMITS.lists; i++) small.store.add({ key: 'k' + i, node: 'pc', session: 's' + i, project: '' }, { title: 'x' })
  assert.equal(codeOf(() => small.store.add({ key: 'extra', node: 'pc', session: 'x', project: '' }, { title: 'x' })), '429 too_many_lists')
  assert.equal(small.store.add({ key: 'k0', node: 'pc', session: 's0', project: '' }, { title: 'y' }).changed, true, 'an existing list still works')
})
