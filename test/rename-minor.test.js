// Review findings on the stores a rename moves (activity rings, task lists).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createActivityStore } from '../hub/activity.js'
import { createTaskStore } from '../hub/tasks.js'

const ev = (id, t = Date.now(), k = 'assistant') => ({ id, t, k, text: id })
const ids = (store, key, since = 0) => store.list(key, since, 100).events.map(e => e.id)

test('F5: an event moved away can be posted to the old ring again', () => {
  const s = createActivityStore()
  s.push('pc/a', [ev('x1')], 'c1')
  s.push('pc/a', [ev('y1')], 'c2')
  s.move('pc/a', 'pc/b', 'c1')
  assert.equal(s.push('pc/a', [ev('x1')], 'c2').length, 1)
})

test('F6: a partial move leaves the status with the name whose events stayed', () => {
  const s = createActivityStore()
  s.push('pc/a', [ev('x1')], 'c1')
  s.push('pc/a', [ev('y1')], 'c2')
  s.setStatus('pc/a', 'busy')
  s.move('pc/a', 'pc/b', 'c1')
  assert.equal(s.status('pc/a')?.status, 'busy')
  assert.equal(s.status('pc/b'), null)
})

test('F7: context readings seen by the old ring do not silence the new one', () => {
  const s = createActivityStore()
  s.push('pc/a', [ev('x1')], 'c1')
  s.push('pc/a', [ev('y1'), ev('j0', Date.now(), 'ctx'), ev('k0', Date.now(), 'ctx')], 'c2')
  s.move('pc/a', 'pc/b', 'c1')
  for (const id of ['k1', 'k2']) s.push('pc/a', [ev(id, Date.now(), 'ctx')], 'c2')      // k1 is now "seen" by pc/a
  assert.equal(s.push('pc/b', [ev('k1', Date.now(), 'ctx')], 'c1').length, 1)
})

test('F11: a merge keeps the history before what the new name already had at the same time', () => {
  const s = createActivityStore()
  const t = Date.now()
  s.push('pc/a', [ev('old1', t)], 'c1')
  s.push('pc/b', [ev('new1', t)], 'c1')
  s.move('pc/a', 'pc/b', 'c1')
  assert.deepEqual(ids(s, 'pc/b'), ['old1', 'new1'])
})

test('S7: a reader of an emptied name gets what a new holder posts, and is told to start over', () => {
  const s = createActivityStore()
  s.push('pc/a', [ev('x1'), ev('x2'), ev('x3')], 'c1')
  s.move('pc/a', 'pc/b', 'c1')
  s.push('pc/a', [ev('z1'), ev('z2')], 'c2')
  assert.deepEqual(ids(s, 'pc/a', 3), ['z1', 'z2'])
  assert.ok(s.floor('pc/a') >= 3)
})

test('F10: a merge over the task limit is cut at once, oldest first, and said in the log', () => {
  const log = []
  const store = createTaskStore({ logger: (tag, m) => log.push(m) })
  const full = key => store.set({ key, node: 'pc', session: key }, { base_revision: 0, items: Array.from({ length: 200 }, (_, i) => ({ title: `${key} ${i}`, status: 'done' })) })
  full('old'); full('new')
  store.move('old', 'new', 'new')
  const { items } = store.get('new')
  assert.equal(items.length, 300)
  assert.equal(items.at(-1).title, 'new 199')
  assert.match(log.join('\n'), /dropped the 100 oldest/)
})
