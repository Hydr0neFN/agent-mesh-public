// Task lists over HTTP (task 8): the agent routes on the tailnet and the one read-only phone route.
// The store itself is covered by test/tasks-store.test.js; this file is about auth, ownership, views,
// handoff and the idle/stale rules.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startHub, tmpDir } from './helpers.js'

const MIN = 60_000, H = 3600_000, DAY = 24 * H
const T0 = Date.parse('2026-10-24T10:00:00Z')
const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'auto' } }
const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })

async function reg(h, node, session, session_id, extra = {}) {
  const r = await h.call(node, 'POST', '/v1/register', { session, session_id, conversation_id: null, ...extra })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return { ...r.body, node, name: session, headers: hdr(r.body) }
}
const phone = h => reg(h, 'phone', 'mobile', 'web-phone', { chat: true, poll_wait_s: 0 })

const tpost = (h, s, op, body = {}) => h.call(s.node, 'POST', `/v1/tasks/${op}`, { session: s.name, ...body }, s.headers)
const tlist = (h, s, query = '') => h.call(s.node, 'GET', `/v1/tasks?session=${encodeURIComponent(s.name)}${query}`, undefined, s.headers)
const tset = (h, s, body) => tpost(h, s, 'set', body)
const tadd = (h, s, body) => tpost(h, s, 'add', body)
const tupdate = (h, s, body) => tpost(h, s, 'update', body)
const tdone = (h, s, body) => tpost(h, s, 'done', body)
const thandoff = (h, s, to) => tpost(h, s, 'handoff', { to })
const idle = (h, s) => h.call(s.node, 'POST', '/v1/activity', { session: s.name, events: [], status: 'idle' }, s.headers)
const beat = (h, s) => h.call(s.node, 'GET', `/v1/pointers?session=${encodeURIComponent(s.name)}&wait=0`, undefined, s.headers)
const phoneTasks = (h, p, peer) => h.call('phone', 'GET', `/v1/chat/tasks?session=mobile&peer=${encodeURIComponent(peer)}`, undefined, p.headers)

async function withHub(fn, { nodes = NODES, dataDir, clock = { t: T0 } } = {}) {
  const h = await startHub({ nodes, dataDir, now: () => clock.t })
  try { await fn(h, clock) } finally { await h.stop() }
}
const errorOf = r => r.body?.error

test('auth: no token 401, wrong token 401, unknown session 404', () => withHub(async h => {
  const dev = await reg(h, 'pc', 'dev', 'sid-dev')
  const missing = await h.call('pc', 'POST', '/v1/tasks/add', { session: 'dev', title: 'x' })
  assert.equal(missing.status, 401); assert.equal(errorOf(missing), 'bad_token')
  const wrong = await h.call('pc', 'POST', '/v1/tasks/add', { session: 'dev', title: 'x' }, { 'x-mesh-token': 'not-the-token', 'x-mesh-session-id': 'sid-dev' })
  assert.equal(wrong.status, 401); assert.equal(errorOf(wrong), 'bad_token')
  const ghost = await h.call('pc', 'GET', '/v1/tasks?session=ghost', undefined, dev.headers)
  assert.equal(ghost.status, 404); assert.equal(errorOf(ghost), 'unknown_session')
}))

test('round trip: set -> add -> update -> done -> get, revisions increase by one per change', () => withHub(async h => {
  const dev = await reg(h, 'pc', 'dev', 'sid-dev')
  const set = await tset(h, dev, { scope: 'build', items: [{ title: 'first' }, { title: 'second' }], base_revision: 0 })
  assert.equal(set.status, 200, JSON.stringify(set.body))
  assert.equal(set.body.ok, true); assert.equal(set.body.changed, true); assert.equal(set.body.list.revision, 1)
  assert.deepEqual(set.body.list.items.map(it => it.id), ['t1', 't2'])
  assert.equal(set.body.list.session, 'dev'); assert.equal(set.body.list.active, true); assert.equal(set.body.list.stale, false)

  const add = await tadd(h, dev, { title: 'third', owner: 'worker', base_revision: 1 })
  assert.equal(add.status, 200); assert.equal(add.body.changed, true); assert.equal(add.body.list.revision, 2)
  const added = add.body.item
  assert.equal(added.id, 't3'); assert.equal(added.status, 'todo')

  const upd = await tupdate(h, dev, { id: added.id, status: 'doing', base_revision: 2 })
  assert.equal(upd.status, 200); assert.equal(upd.body.changed, true); assert.equal(upd.body.list.revision, 3)
  assert.equal(upd.body.item.status, 'doing')

  const done = await tdone(h, dev, { id: added.id, base_revision: 3 })
  assert.equal(done.status, 200); assert.equal(done.body.changed, true); assert.equal(done.body.list.revision, 4)
  assert.equal(done.body.item.status, 'done'); assert.ok(done.body.item.completed_at)

  const got = await tlist(h, dev)
  assert.equal(got.status, 200)
  assert.equal(got.body.own.revision, 4)
  assert.equal(got.body.own.scope, 'build')
  assert.deepEqual(got.body.own.items.map(it => [it.id, it.status]), [['t1', 'todo'], ['t2', 'todo'], ['t3', 'done']])
  assert.deepEqual(got.body.own.counts, { open: 2, total: 3 })
  assert.deepEqual(got.body.others, [])
}))

test('stale base_revision: 409 conflict with current_revision and list', () => withHub(async h => {
  const dev = await reg(h, 'pc', 'dev', 'sid-dev')
  await tset(h, dev, { items: [{ title: 'one' }], base_revision: 0 })
  await tadd(h, dev, { title: 'two' })
  const stale = await tset(h, dev, { items: [{ title: 'clobber' }], base_revision: 0 })
  assert.equal(stale.status, 409)
  assert.equal(errorOf(stale), 'conflict')
  assert.equal(stale.body.current_revision, 2)
  assert.equal(stale.body.list.revision, 2)
  assert.equal(stale.body.list.items.length, 2)
}))

test('idempotent re-add by id: existing true, no revision bump', () => withHub(async h => {
  const dev = await reg(h, 'pc', 'dev', 'sid-dev')
  const first = await tadd(h, dev, { id: 'keep-1', title: 'once' })
  assert.equal(first.status, 200); assert.equal(first.body.existing, false); assert.equal(first.body.list.revision, 1)
  const again = await tadd(h, dev, { id: 'keep-1', title: 'once more' })
  assert.equal(again.status, 200)
  assert.equal(again.body.existing, true); assert.equal(again.body.changed, false)
  assert.equal(again.body.list.revision, 1)
  assert.equal(again.body.item.title, 'once')     // the first add wins
}))

test('ownership: each session writes its own list; B cannot see or change A\'s items', () => withHub(async h => {
  const A = await reg(h, 'pc', 'dev', 'sid-a')
  const B = await reg(h, 'pc', 'review', 'sid-b')
  const a = await tadd(h, A, { id: 'a-secret-1', title: 'a secret', base_revision: 0 })
  assert.equal(a.status, 200)
  await tadd(h, B, { title: 'b own', base_revision: 0 })

  // scope=own is B's list only
  const bOwn = await tlist(h, B, '&scope=own')
  assert.equal(bOwn.status, 200)
  assert.ok(bOwn.body.own)
  assert.deepEqual(bOwn.body.own.items.map(it => it.title), ['b own'])
  assert.deepEqual(bOwn.body.others, [])
  assert.notEqual(bOwn.body.own.key, a.body.list.key)

  // A's item id is a 404 in B's list, through every write route
  const upd = await tupdate(h, B, { id: a.body.item.id, status: 'done' })
  assert.equal(upd.status, 404); assert.equal(errorOf(upd), 'not_found')
  const done = await tdone(h, B, { id: a.body.item.id })
  assert.equal(done.status, 404)
  // and A's list is untouched
  const aGot = await tlist(h, A)
  assert.deepEqual(aGot.body.own.items.map(it => it.status), ['todo'])
}))

test('GET scope=project: accepted, but sibling lists are never returned (others is always [])', () => withHub(async h => {
  const viewer = await reg(h, 'pc', 'review', 'sid-viewer')
  const active = await reg(h, 'pc', 'dev', 'sid-active')
  await tadd(h, active, { title: 'live work', project: '/work/app', base_revision: 0 })
  await tadd(h, viewer, { title: 'mine', project: '/work/app', base_revision: 0 })

  const r = await tlist(h, viewer, '&project=/work/app&scope=project')
  assert.equal(r.status, 200)
  assert.deepEqual(r.body.own.items.map(it => it.title), ['mine'])
  assert.deepEqual(r.body.others, [])
  assert.equal((await tlist(h, viewer, '&project=/work/app&scope=bogus')).status, 400)
}))

test('as_agent: a sub-agent may only change the status of its own items', () => withHub(async h => {
  const dev = await reg(h, 'pc', 'dev', 'sid-dev')
  const mine = await tadd(h, dev, { title: 'mine', owner: 'worker' })
  const theirs = await tadd(h, dev, { title: 'theirs', owner: 'someone' })

  const ok = await tupdate(h, dev, { id: mine.body.item.id, status: 'doing', as_agent: ' worker ' })
  assert.equal(ok.status, 200, JSON.stringify(ok.body))
  assert.equal(ok.body.item.status, 'doing')

  const refused = await tupdate(h, dev, { id: theirs.body.item.id, status: 'doing', as_agent: 'worker' })
  assert.equal(refused.status, 403); assert.equal(errorOf(refused), 'forbidden')

  const add = await tadd(h, dev, { title: 'sneaky', as_agent: 'worker' })
  assert.equal(add.status, 403); assert.equal(errorOf(add), 'forbidden')
}))

test('handoff: open items move to the target, the source archives and hides from the phone; repeat is idempotent; cross-node 403', () => withHub(async h => {
  const p = await phone(h)
  const A = await reg(h, 'pc', 'dev', 'sid-a')
  const B = await reg(h, 'pc', 'review', 'sid-b')
  const m = await reg(h, 'mac', 'mace', 'sid-mac')
  await tset(h, A, { project: '/work/app', items: [{ title: 'open one' }, { title: 'open two', status: 'doing' }, { title: 'done one', status: 'done' }], base_revision: 0 })
  await tadd(h, B, { title: 'b work', project: '/work/app', base_revision: 0 })

  const moved = await thandoff(h, A, `pc/${B.name}`)
  assert.equal(moved.status, 200, JSON.stringify(moved.body))
  assert.equal(moved.body.moved, 2); assert.equal(moved.body.already, false)
  assert.ok(moved.body.list.archived_at)
  assert.deepEqual(moved.body.list.items.map(it => it.status), ['done'])

  const bGot = await tlist(h, B)
  assert.deepEqual(bGot.body.own.items.map(it => [it.title, it.status]), [['b work', 'todo'], ['open one', 'todo'], ['open two', 'doing']])

  // the archived source is never shown on the phone, even while the session is active
  const pv = await phoneTasks(h, p, `pc/${A.name}`)
  assert.equal(pv.status, 200)
  assert.equal(pv.body.own, null)
  assert.deepEqual(pv.body.others, [])

  const again = await thandoff(h, A, `pc/${B.name}`)
  assert.equal(again.status, 200)
  assert.equal(again.body.moved, 0); assert.equal(again.body.already, true)

  // a different session cannot cross the node boundary
  const H2 = await reg(h, 'pc', 'hand', 'sid-hand')
  await tadd(h, H2, { title: 'to move' })
  const cross = await thandoff(h, H2, `mac/${m.name}`)
  assert.equal(cross.status, 403); assert.equal(errorOf(cross), 'cross_node')
}))

test('handoff to a legacy session (registered without a session id) resolves to its legacy key', () => withHub(async h => {
  const p = await phone(h)
  const A = await reg(h, 'pc', 'dev', 'sid-a')
  const legacy = await h.call('pc', 'POST', '/v1/register', { session: 'oldschool' })
  assert.equal(legacy.status, 200, JSON.stringify(legacy.body))
  await tadd(h, A, { title: 'carry me', project: '/work/app', base_revision: 0 })

  const r = await thandoff(h, A, 'pc/oldschool')
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.equal(r.body.moved, 1)
  const pv = await phoneTasks(h, p, 'pc/oldschool')
  assert.equal(pv.status, 200)
  assert.deepEqual(pv.body.own.items.map(it => it.title), ['carry me'])
}))

test('text safety: a fake token in a title is redacted before it is stored', () => withHub(async h => {
  const dev = await reg(h, 'pc', 'dev', 'sid-dev')
  const secret = 'sk-ant-api03-' + 'a'.repeat(40)
  const r = await tadd(h, dev, { title: `fix ${secret} now` })
  assert.equal(r.status, 200)
  assert.equal(r.body.item.title, 'fix [redacted] now')
  const got = await tlist(h, dev)
  assert.equal(got.body.own.items[0].title, 'fix [redacted] now')
}))

test('persistence: the list survives a hub restart on the same data dir', async () => {
  const clock = { t: T0 }
  const dir = tmpDir('tasks-hub-')
  const nodes = { pc: { trust: 'ask-human' } }
  let h = await startHub({ nodes, dataDir: dir, now: () => clock.t })
  const a = await reg(h, 'pc', 'dev', 'sid-dev')
  const made = await tadd(h, a, { title: 'persisted', base_revision: 0 })
  assert.equal(made.status, 200)
  await h.stop()

  clock.t += 2 * MIN            // past the online window: the record may register again without its old token
  h = await startHub({ nodes, dataDir: dir, now: () => clock.t })
  try {
    const b = await reg(h, 'pc', 'dev', 'sid-dev')
    assert.equal(b.conversation_id, a.conversation_id)
    const got = await tlist(h, b)
    assert.equal(got.status, 200)
    assert.deepEqual(got.body.own.items.map(it => it.title), ['persisted'])
    assert.equal(got.body.own.revision, made.body.list.revision)
  } finally { await h.stop() }
})

test('phone route: 401/403 without the chat token; own list only (no sibling lists); idle peer -> own null', () => withHub(async h => {
  const p = await phone(h)
  const A = await reg(h, 'pc', 'dev', 'sid-a')
  const B = await reg(h, 'pc', 'review', 'sid-b')
  await tadd(h, A, { title: 'a1', project: '/work/app', base_revision: 0 })
  await tadd(h, B, { title: 'b1', project: '/work/app', base_revision: 0 })

  const noToken = await h.call('phone', 'GET', '/v1/chat/tasks?session=mobile&peer=pc/dev')
  assert.equal(noToken.status, 401); assert.equal(errorOf(noToken), 'bad_token')
  const wrongToken = await h.call('phone', 'GET', '/v1/chat/tasks?session=mobile&peer=pc/dev', undefined, { 'x-mesh-token': 'nope' })
  assert.equal(wrongToken.status, 401)

  // a non-chat session on the same node is refused
  const worker = await reg(h, 'phone', 'worker', 'sid-worker')
  const notChat = await h.call('phone', 'GET', '/v1/chat/tasks?session=worker&peer=pc/dev', undefined, worker.headers)
  assert.equal(notChat.status, 403); assert.equal(errorOf(notChat), 'not_chat')

  const view = await phoneTasks(h, p, 'pc/dev')
  assert.equal(view.status, 200, JSON.stringify(view.body))
  assert.equal(view.body.peer, 'pc/dev')
  assert.equal(view.body.active, true)
  assert.deepEqual(view.body.own.items.map(it => it.title), ['a1'])
  assert.equal(view.body.own.session, 'dev')
  assert.deepEqual(view.body.others, [], 'no sibling list is shown')

  // an idle peer's list is shown nowhere
  await idle(h, A)
  const hidden = await phoneTasks(h, p, 'pc/dev')
  assert.equal(hidden.status, 200)
  assert.equal(hidden.body.active, false)
  assert.equal(hidden.body.own, null)
  assert.deepEqual(hidden.body.others, [])
}))

test('phone route: a viewed active session WITHOUT a list sees no sibling lists either (others always [])', () => withHub(async h => {
  const p = await phone(h)
  const A = await reg(h, 'pc', 'dev', 'sid-a', { project: '/work/app' })
  const B = await reg(h, 'pc', 'review', 'sid-b', { project: '/work/app' })
  const C = await reg(h, 'pc', 'other', 'sid-c', { project: '/work/elsewhere' })
  const D = await reg(h, 'pc', 'nolist', 'sid-d')          // no project known: nothing to match
  await tadd(h, B, { title: 'b1', project: '/work/app', base_revision: 0 })
  await tadd(h, C, { title: 'c1', project: '/work/elsewhere', base_revision: 0 })

  const view = await phoneTasks(h, p, 'pc/dev')
  assert.equal(view.status, 200)
  assert.equal(view.body.active, true)
  assert.equal(view.body.own, null)
  assert.deepEqual(view.body.others, [])
  assert.deepEqual((await phoneTasks(h, p, 'pc/nolist')).body.others, [])
  await idle(h, A)
  assert.deepEqual((await phoneTasks(h, p, 'pc/dev')).body.others, [])      // an idle viewed session shows nothing
  assert.ok(A && C && D)
}))

test('nudge: an active list untouched for 11 minutes puts one task_nudge on the next pointers poll; a write re-arms it', () => withHub(async (h, clock) => {
  const dev = await reg(h, 'pc', 'dev', 'sid-dev')
  await tadd(h, dev, { title: 'open one', base_revision: 0 })
  assert.equal((await beat(h, dev)).body.task_nudge, undefined)          // fresh list: no nudge
  clock.t += 11 * MIN
  const first = await beat(h, dev)
  assert.match(first.body.task_nudge, /1 open item and was last updated 11 min ago/)
  assert.deepEqual(first.body.pointers, [])
  assert.equal((await beat(h, dev)).body.task_nudge, undefined)          // once per untouched stretch
  await tadd(h, dev, { title: 'second' })                               // a write moves touched_at
  clock.t += 11 * MIN
  assert.match((await beat(h, dev)).body.task_nudge, /2 open items/)
  const lone = await reg(h, 'pc', 'lone', 'sid-lone')                    // no list: nothing to nudge
  clock.t += 30 * MIN
  assert.equal((await beat(h, lone)).body.task_nudge, undefined)
  await idle(h, dev)
  clock.t += 30 * MIN
  assert.equal((await beat(h, dev)).body.task_nudge, undefined)          // an idle session is not nudged
}))

test('stale: an active list with open items untouched for 11 minutes is flagged, a heartbeat keeps it active', () => withHub(async (h, clock) => {
  const dev = await reg(h, 'pc', 'dev', 'sid-dev')
  await tadd(h, dev, { title: 'still open', base_revision: 0 })

  clock.t += 11 * MIN
  const beatR = await beat(h, dev)          // keep the session online across the jump
  assert.equal(beatR.status, 200)
  const r = await tlist(h, dev)
  assert.equal(r.status, 200)
  assert.equal(r.body.own.active, true)
  assert.equal(r.body.own.stale, true)
  assert.equal(r.body.own.counts.open, 1)

  // a write refreshes touched_at: no longer stale
  await tadd(h, dev, { title: 'fresh', base_revision: 1 })
  const after = await tlist(h, dev)
  assert.equal(after.body.own.stale, false)
}))

test('retention: the sweep removes a done item after 30 days', () => withHub(async (h, clock) => {
  const dev = await reg(h, 'pc', 'dev', 'sid-dev')
  const done = await tadd(h, dev, { title: 'old', status: 'done', base_revision: 0 })
  await tadd(h, dev, { title: 'still open', base_revision: 1 })
  assert.equal(done.status, 200)

  clock.t += 31 * DAY
  assert.equal((await beat(h, dev)).status, 200)   // a live token/heartbeat: the session itself is not swept
  h.hub.sweep()
  const r = await tlist(h, dev)
  assert.equal(r.status, 200)
  assert.deepEqual(r.body.own.items.map(it => it.title), ['still open'])
}))
