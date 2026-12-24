import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { createTodoStore } from '../hub/todos.js'
import { sha256 } from '../hub/conversations.js'
import { startHub, tmpDir } from './helpers.js'
import { createAuthenticator } from './software-authenticator.js'

const HOST = 'remote.test', ORIGIN = `https://${HOST}`
const DAY = 24 * 3600_000
const ISSUER = 'todo-test-issuer'
const NODES = { 'my-phone': { trust: 'auto' }, pc: { trust: 'ask-human', ds_issuer_sha256: sha256(ISSUER) }, mac: { trust: 'auto' } }
const CONFIG = { remote_host: HOST, remote_phone_node: 'my-phone', remote_enroll_nodes: ['my-phone'] }
const CHAT = '/v1/chat/todos'
const UNKNOWN = 'td_000000000000'

async function setup(t, { dataDir = tmpDir(), clock = { t: Date.now() }, auth } = {}) {
  const h = await startHub({ nodes: NODES, config: CONFIG, dataDir, now: () => clock.t, hubOptions: { pushOptions: { allowInsecure: true } } })
  let stopped = false
  const stop = async () => { if (!stopped) { stopped = true; await h.stop() } }
  t.after(stop)
  const addr = await h.hub.listenRemote('127.0.0.1', 0)
  const rq = (method, p, { body, cookie, origin = ORIGIN } = {}) => new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body)
    const headers = { host: HOST }
    if (data !== undefined) { headers['content-type'] = 'application/json'; headers['content-length'] = Buffer.byteLength(data) }
    if (origin) headers.origin = origin
    if (cookie) headers.cookie = cookie
    const req = http.request({ host: '127.0.0.1', port: addr.port, method, path: p, headers }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => {
        let json = null
        try { json = JSON.parse(Buffer.concat(chunks).toString()) } catch { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, body: json })
      })
    })
    req.on('error', reject)
    req.end(data)
  })
  if (!auth) {
    auth = createAuthenticator()
    const { code } = (await h.call('my-phone', 'POST', '/v1/remote/enroll-code', {})).body
    const { body: o } = await rq('POST', '/chat/enroll/options', { body: { code } })
    const reg = auth.create({ challenge: o.options.challenge, origin: ORIGIN, rpId: HOST })
    assert.equal((await rq('POST', '/chat/enroll/verify', { body: { code, challenge_id: o.challenge_id, name: 'test phone', response: reg.response } })).status, 200)
  }
  const { body: o } = await rq('POST', '/chat/login/options', { body: {} })
  const a = auth.get({ challenge: o.options.challenge, origin: ORIGIN, rpId: HOST })
  const lv = await rq('POST', '/chat/login/verify', { body: { challenge_id: o.challenge_id, response: { id: a.id, ...a.response } } })
  assert.equal(lv.status, 200)
  const cookie = lv.headers['set-cookie'][0].split(';')[0]
  const phone = (method, p, body, origin) => rq(method, p, { body, cookie, origin })
  return { h, auth, clock, stop, phone, rq, post: (op, body) => phone('POST', `${CHAT}/${op}`, body), list: () => phone('GET', CHAT) }
}

async function agent(h, node, session) {
  const r = await h.call(node, 'POST', '/v1/register', { session, session_id: `sid-${node}-${session}`, conversation_id: null })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  const hd = { 'x-mesh-token': r.body.token, 'x-mesh-session-id': r.body.session_id }
  return {
    conv: r.body.conversation_id,
    post: (op, body) => h.call(node, 'POST', `/v1/todos/${op}`, { ...body, session }, hd),
    pointers: () => h.call(node, 'GET', `/v1/pointers?session=${session}&wait=0`, undefined, hd),
    poll: () => h.call(node, 'GET', '/v1/control/poll?session=agentd&wait=0', undefined, hd),
    answer: (id, body) => h.call(node, 'POST', '/v1/control/result', { session, id, ...body }, hd),
  }
}

async function nextRequest(d) {
  for (let i = 0; i < 100; i++) {
    const [req] = (await d.poll()).body.requests
    if (req) return req
    await sleep(20)
  }
}

function error(r, status, code) {
  assert.equal(r.status, status, JSON.stringify(r.body))
  assert.equal(r.body.error, code)
}

test('phone add, list, update and status work without a fresh assertion', async t => {
  const x = await setup(t)
  x.clock.t += 3600_000
  error(await x.rq('GET', CHAT), 401, 'login_required')
  const source = { kind: 'report', ref: 'r1', peer: 'pc/dev' }
  const add = await x.post('add', { title: '  Ne\u0000xt\r\n\u202est\u001bep\u2069\u007f  ', handoff: 'notes', target: { node: 'PC', dir: '/work', model: 'opus', effort: 'xhigh', mode: 'headless' }, source, origin: { kind: 'session' }, status: 'done' })
  assert.equal(add.status, 200)
  const { id } = add.body.todo
  assert.match(id, /^td_[0-9a-f]{12}$/)
  assert.deepEqual(add.body.todo, { id, title: 'Next step', handoff: 'notes', target: { node: 'PC', dir: '/work', model: 'opus', effort: 'xhigh', mode: 'headless' },
    source, origin: { kind: 'owner' }, status: 'open', runs: [], created_at: x.clock.t, updated_at: x.clock.t })
  assert.deepEqual((await x.list()).body, { todos: [add.body.todo] })

  x.clock.t++
  const other = (await x.post('add', { title: 'Other' })).body.todo
  x.clock.t++
  const updated = await x.post('update', { id, title: 'Ed\tited\u202a\u2066', handoff: '', target: { model: 'sonnet' } })
  assert.equal(updated.status, 200)
  assert.deepEqual(updated.body.todo, { ...add.body.todo, title: 'Edited', handoff: '', target: { model: 'sonnet' }, updated_at: x.clock.t })
  assert.deepEqual((await x.list()).body.todos.map(it => it.id), [id, other.id])
  assert.deepEqual((await x.post('update', { id, target: null })).body.todo.target, {})
  const done = await x.post('status', { id, status: 'done' })
  assert.equal(done.status, 200)
  assert.equal(done.body.todo.closed_at, x.clock.t)
  assert.deepEqual((await x.list()).body.todos.map(it => it.id), [other.id, id])
  const reopened = (await x.post('status', { id, status: 'open' })).body.todo
  assert.equal(reopened.status, 'open')
  assert.ok(!Object.hasOwn(reopened, 'closed_at'))
})

test('phone errors and CSRF do not write todos', async t => {
  const x = await setup(t)
  error(await x.post('add', { title: '  \n ' }), 400, 'bad_title')
  error(await x.post('add', { title: 'test', handoff: 'x'.repeat(8001) }), 400, 'handoff_too_long')
  for (const target of [{ node: 'a/b' }, { dir: '' }, { model: 'bad model' }, { effort: 'min' }, { mode: 'other' }]) {
    error(await x.post('add', { title: 'test', target }), 400, 'bad_target')
  }
  error(await x.post('update', { id: UNKNOWN, title: 'test' }), 404, 'no_todo')
  error(await x.post('status', { id: UNKNOWN, status: 'dropped' }), 404, 'no_todo')
  for (const origin of [null, 'https://other.test']) {
    error(await x.phone('POST', `${CHAT}/add`, { title: 'test' }, origin), 403, 'forbidden')
  }
  assert.deepEqual((await x.list()).body.todos, [])
})

test('todos persist across restart and load prunes a 31-day-old done item', async t => {
  const dataDir = tmpDir()
  const x = await setup(t, { dataDir })
  const kept = (await x.post('add', { title: 'Keep me', key: 'keep' })).body.todo
  const old = (await x.post('add', { title: 'Prune me' })).body.todo
  assert.equal((await x.post('status', { id: old.id, status: 'done' })).status, 200)
  await x.stop()
  x.clock.t += 31 * DAY
  const y = await setup(t, { dataDir, clock: x.clock, auth: x.auth })
  assert.deepEqual((await y.list()).body.todos, [kept])
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDir, 'todos.json'), 'utf8')), { schema: 1, items: [kept] })
})

test('session identity, idempotency and rate limit use the authenticated conversation', async t => {
  const x = await setup(t)
  const owner = await x.post('add', { title: 'Owner', key: 'same' })
  assert.equal((await x.post('add', { title: 'Retry', key: 'same' })).body.todo.id, owner.body.todo.id)
  const a = await agent(x.h, 'pc', 'dev')
  error(await x.h.call('pc', 'POST', '/v1/todos/add', { session: 'dev', title: 'No token' }), 401, 'bad_token')
  const added = await a.post('add', { title: 'Park it', key: 'same', origin: { kind: 'owner' }, target: { dir: '/work', mode: 'invalid' }, source: { kind: 'report', ref: 'r1' } })
  assert.equal(added.status, 200)
  const todo = added.body.todo
  assert.notEqual(todo.id, owner.body.todo.id)
  assert.deepEqual(todo.origin, { kind: 'session', node: 'pc', conv: a.conv, name: 'dev' })
  assert.deepEqual(todo.target, { node: 'pc', dir: '/work' })
  assert.ok(!Object.hasOwn(todo, 'source'))
  x.clock.t += 10 * 60_000
  const again = await a.post('add', { title: 'New after window', key: 'same' })
  assert.equal(again.status, 200)
  assert.notEqual(again.body.todo.id, todo.id)
  for (let i = 2; i < 10; i++) assert.equal((await a.post('add', { title: `Park ${i}` })).status, 200)
  assert.equal((await x.post('status', { id: todo.id, status: 'dropped' })).status, 200)
  error(await a.post('add', { title: 'Eleventh' }), 429, 'todo_rate')
  x.clock.t += DAY - 10 * 60_000
  assert.equal((await a.post('add', { title: 'Slot freed' })).status, 200)
})

test('scoped tokens are refused for todo routes just like worker routes', async t => {
  const { h, list } = await setup(t)
  await agent(h, 'pc', 'dev')
  const grant = await h.call('pc', 'POST', '/v1/scoped/issue', { session: 'dev', job_id: 'todo-test' }, { 'x-mesh-issuer': ISSUER })
  assert.equal(grant.status, 200)
  const scoped = (method, p, body) => h.call('pc', method, p, body, { 'x-mesh-scope-token': grant.body.token })
  const worker = await scoped('POST', '/v1/worker/submit', {})
  error(worker, 403, 'scope_denied')
  for (const [method, p, body] of [['GET', '/v1/todos?status=all'], ['POST', '/v1/todos/add', { title: 'Park it' }],
    ['POST', '/v1/todos/result', { id: UNKNOWN, text: 'Finished' }]]) {
    const r = await scoped(method, p, body)
    assert.equal(r.status, worker.status)
    assert.deepEqual(r.body, worker.body)
  }
  assert.deepEqual((await list()).body.todos, [])
})

test('CLI adds have a node origin and share the rolling per-node rate limit with sessions', async t => {
  const x = await setup(t)
  const cliAdd = body => x.h.call('pc', 'POST', '/v1/todos/add', body)
  error(await cliAdd({ title: 'Invalid name', from_name: 123 }), 400, 'bad_from_name')
  const devs = await Promise.all(['one', 'two', 'three'].map(name => agent(x.h, 'pc', name)))
  for (let i = 0; i < 11; i++) {
    const name = i === 0 ? '  daily\n\u0000 cron  ' : i === 1 ? 'x'.repeat(65) : '\t\u007f '
    const r = await cliAdd({ title: `CLI item ${i}`, from_name: name, origin: { kind: 'owner' } })
    assert.equal(r.status, 200)
    assert.deepEqual(r.body.todo.origin, { kind: 'node', node: 'pc', via: 'cli', ...(i === 0 ? { name: 'daily cron' } : i === 1 ? { name: 'x'.repeat(60) } : {}) })
    assert.equal((await x.post('status', { id: r.body.todo.id, status: 'done' })).status, 200)
    x.clock.t++
  }
  for (const [dev, count] of [[devs[0], 10], [devs[1], 9]]) {
    for (let i = 0; i < count; i++) {
      const r = await dev.post('add', { title: `Session item ${i}`, target: { node: 'mac' } })
      assert.equal(r.status, 200)
      assert.equal((await x.post('status', { id: r.body.todo.id, status: 'done' })).status, 200)
      x.clock.t++
    }
  }
  x.clock.t += DAY - 31
  error(await cliAdd({ title: 'One too many from CLI' }), 429, 'todo_rate')
  error(await devs[2].post('add', { title: 'One too many from a session' }), 429, 'todo_rate')
  const other = await agent(x.h, 'mac', 'dev')
  assert.equal((await other.post('add', { title: 'Other node' })).status, 200)
  x.clock.t++
  assert.equal((await devs[2].post('add', { title: 'One slot freed' })).status, 200)
  error(await cliAdd({ title: 'One too many again' }), 429, 'todo_rate')
})

test('total and per-node open caps return todo_full for session adds', async t => {
  const dataDir = tmpDir()
  const store = createTodoStore()
  for (let i = 0; i < 300; i++) store.add({ title: `Item ${i}` })
  fs.writeFileSync(path.join(dataDir, 'todos.json'), JSON.stringify({ schema: 1, items: store.list() }))
  const x = await setup(t, { dataDir })
  error(await x.post('add', { title: 'One too many' }), 409, 'todo_full')

  const y = await setup(t)
  const devs = await Promise.all(['one', 'two', 'three', 'four'].map(name => agent(y.h, 'pc', name)))
  let last
  for (const dev of devs.slice(0, 3)) {
    for (let i = 0; i < 10; i++) {
      const r = await dev.post('add', { title: `Session item ${i}` })
      assert.equal(r.status, 200)
      last = r.body.todo.id
    }
  }
  y.clock.t += DAY
  error(await devs[3].post('add', { title: 'One too many' }), 409, 'todo_full')
  const other = await agent(y.h, 'mac', 'dev')
  assert.equal((await other.post('add', { title: 'Other node unaffected' })).status, 200)
  assert.equal((await y.post('add', { title: 'Owner unaffected' })).status, 200)
  assert.equal((await y.post('status', { id: last, status: 'done' })).status, 200)
  assert.equal((await devs[3].post('add', { title: 'One slot open' })).status, 200)
  error(await y.post('status', { id: last, status: 'open' }), 409, 'todo_full')
})

test('node-origin adds and reopens share the open cap with session todos on the same node', async t => {
  const x = await setup(t)
  const dev = await agent(x.h, 'pc', 'dev')
  const cliAdd = title => x.h.call('pc', 'POST', '/v1/todos/add', { title, target: { node: 'mac' } })
  assert.equal((await dev.post('add', { title: 'From a session' })).status, 200)
  let id
  for (let i = 0; i < 29; i++) {
    const r = await cliAdd(`CLI item ${i}`)
    assert.equal(r.status, 200)
    id = r.body.todo.id
  }
  x.clock.t += DAY
  error(await cliAdd('One too many'), 409, 'todo_full')
  assert.equal((await x.post('add', { title: 'Owner unaffected', target: { node: 'pc' } })).status, 200)
  assert.equal((await x.post('status', { id, status: 'done' })).status, 200)
  assert.equal((await dev.post('add', { title: 'One slot open' })).status, 200)
  error(await x.post('status', { id, status: 'open' }), 409, 'todo_full')
})

test('start validates before calling agentd and links a successful run; results require an open todo on the caller node', async t => {
  const x = await setup(t)
  const d = await agent(x.h, 'pc', 'agentd')
  const a = await agent(x.h, 'pc', 'dev'), b = await agent(x.h, 'mac', 'dev')
  const start = todo => x.phone('POST', '/v1/agentd/start', { node: 'pc', dir: '/work', todo })
  assert.equal((await d.poll()).status, 200)     // make agentd online before testing rejected starts
  for (const id of [UNKNOWN, 'bad-format', null]) error(await start(id), 400, 'bad_todo')
  assert.deepEqual((await d.poll()).body.requests, [])
  const { id } = (await x.post('add', { title: 'Start me' })).body.todo
  const cliResult = (node, text) => x.h.call(node, 'POST', '/v1/todos/result', { id, text })
  error(await a.post('result', { id, text: 'Too soon' }), 403, 'not_todo_run')
  error(await cliResult('pc', 'Too soon'), 403, 'not_todo_run')
  x.clock.t++
  const started = start(id)
  const req = await nextRequest(d)
  assert.equal(req?.action, 'start')
  assert.deepEqual(req.params, { dir: '/work' })
  const run = '0123456789abcdef'
  assert.equal((await d.answer(req.id, { ok: true, result: { id: run, dir: '/work' } })).status, 200)
  const sr = await started
  assert.equal(sr.status, 200)
  assert.deepEqual(sr.body, { ok: true, id: run, dir: '/work' })
  const linked = (await x.list()).body.todos[0]
  assert.deepEqual(linked.runs, [{ node: 'pc', id: run, at: x.clock.t }])
  assert.equal(linked.updated_at, x.clock.t)
  error(await b.post('result', { id, text: 'Wrong node' }), 403, 'not_todo_run')
  error(await a.post('result', { id, text: '' }), 400, 'bad_text')
  const result = await a.post('result', { id, text: 'Finished' })
  assert.equal(result.status, 200)
  assert.deepEqual(result.body, { ok: true })
  const reported = (await x.list()).body.todos[0]
  assert.equal(reported.status, 'open')
  assert.deepEqual(reported.result, { text: 'Finished', at: x.clock.t, by: `pc/${a.conv}` })
  error(await cliResult('mac', 'Wrong node'), 403, 'not_todo_run')
  assert.deepEqual(await cliResult('pc', 'Finished from CLI'), { status: 200, body: { ok: true } })
  assert.deepEqual((await x.list()).body.todos[0].result, { text: 'Finished from CLI', at: x.clock.t, by: 'pc/cli' })
  await x.post('status', { id, status: 'done' })
  error(await a.post('result', { id, text: 'Closed' }), 403, 'not_todo_run')
  error(await cliResult('pc', 'Closed'), 403, 'not_todo_run')
})

test('agentd send validates the todo before calling agentd and links the session id on success', async t => {
  const x = await setup(t)
  const d = await agent(x.h, 'pc', 'agentd')
  const id = '0123456789abcdef'
  const send = todo => x.phone('POST', '/v1/agentd/send', { node: 'pc', id, text: 'Continue', todo })
  assert.equal((await d.poll()).status, 200)
  error(await send(UNKNOWN), 400, 'bad_todo')
  assert.deepEqual((await d.poll()).body.requests, [])
  const todo = (await x.post('add', { title: 'Send me' })).body.todo
  const sent = send(todo.id)
  const req = await nextRequest(d)
  assert.deepEqual([req?.action, req?.params], ['send', { id, text: 'Continue' }])
  assert.equal((await d.answer(req.id, { ok: true, result: { status: 'queued' } })).status, 200)
  assert.deepEqual((await sent).body, { ok: true, status: 'queued' })
  assert.deepEqual((await x.list()).body.todos[0].runs, [{ node: 'pc', id, at: x.clock.t }])
})

test('phone send links the peer and message id, while node sends ignore the todo field', async t => {
  const x = await setup(t)
  const dev = await agent(x.h, 'pc', 'dev')
  const to = 'pc/dev', text = 'Continue'
  const send = todo => x.phone('POST', '/v1/send', { to, text, todo })
  error(await send(UNKNOWN), 400, 'bad_todo')
  assert.deepEqual((await dev.pointers()).body.pointers, [])
  const { id } = (await x.post('add', { title: 'Send me' })).body.todo
  const sent = await send(id)
  assert.equal(sent.status, 200, JSON.stringify(sent.body))
  for (const todo of [id, UNKNOWN]) {
    assert.equal((await x.h.call('mac', 'POST', '/v1/send', { to, text, todo })).status, 200)
  }
  assert.deepEqual((await x.list()).body.todos[0].runs, [{ node: 'pc', id: sent.body.msg_id, at: x.clock.t, peer: to }])
})

test('GET todos matches target, origin or run on the caller node, with status and update ordering', async t => {
  const dataDir = tmpDir(), clock = { t: Date.now() }
  const store = createTodoStore({ file: path.join(dataDir, 'todos.json'), now: () => clock.t++ })
  const targeted = store.add({ title: 'Targeted', target: { node: 'pc' } })
  const authored = store.add({ title: 'Authored', target: { node: 'mac' } }, { kind: 'node', node: 'pc', via: 'cli' })
  const linked = store.add({ title: 'Linked' })
  store.addRun(linked.id, { node: 'pc', id: 'message', peer: 'pc/dev' })
  const dropped = store.add({ title: 'Dropped', target: { node: 'pc' } })
  store.setStatus(dropped.id, 'dropped')
  store.setStatus(authored.id, 'done')
  store.add({ title: 'Not on pc', target: { node: 'mac' } })
  const { h } = await setup(t, { dataDir, clock })
  for (const [query, expected] of [['', [linked.id, targeted.id]], ['?status=open', [linked.id, targeted.id]], ['?status=done', [authored.id]],
    ['?status=dropped', [dropped.id]], ['?status=all', [authored.id, dropped.id, linked.id, targeted.id]]]) {
    const r = await h.call('pc', 'GET', `/v1/todos${query}`)
    assert.equal(r.status, 200)
    assert.equal(r.body.ok, true)
    assert.deepEqual(r.body.todos.map(it => it.id), expected)
  }
  error(await h.call('pc', 'GET', '/v1/todos?status=waiting'), 400, 'bad_status')
})

test('repeated agentd ids and mesh peers move to the end of the run list without duplicates', () => {
  let at = 0
  const store = createTodoStore({ now: () => at++ })
  const { id } = store.add({ title: 'Runs' })
  store.addRun(id, { node: 'pc', id: 'agentd' })
  store.addRun(id, { node: 'mac', id: 'agentd' })
  store.addRun(id, { node: 'pc', id: 'msg1', peer: 'pc/dev' })
  store.addRun(id, { node: 'pc', id: 'agentd' })
  assert.deepEqual(store.get(id).runs.map(r => [r.node, r.id]), [['mac', 'agentd'], ['pc', 'msg1'], ['pc', 'agentd']])
  store.addRun(id, { node: 'pc', id: 'msg2', peer: 'pc/dev' })
  assert.deepEqual(store.get(id).runs, [{ node: 'mac', id: 'agentd', at: 2 }, { node: 'pc', id: 'agentd', at: 4 },
    { node: 'pc', id: 'msg2', at: 6, peer: 'pc/dev' }])   // store.get() also reads the clock
})

test('the node list is limited to the newest 100 matching todos', () => {
  let at = 0
  const store = createTodoStore({ now: () => at++ })
  const todos = Array.from({ length: 101 }, (_, i) => store.add({ title: `Todo ${i}`, target: { node: 'pc' } }))
  assert.deepEqual(store.listForNode('pc'), todos.slice(1).reverse())
})

test('the store skips an invalid record without losing a valid record on the next add', () => {
  const file = path.join(tmpDir(), 'todos.json'), logs = []
  const good = createTodoStore().add({ title: 'Keep me' })
  fs.writeFileSync(file, JSON.stringify({ schema: 1, items: [{ id: 'bad' }, good] }))
  const store = createTodoStore({ file, logger: (_tag, msg) => logs.push(msg) })
  assert.deepEqual(store.list(), [good])
  assert.equal(logs.length, 1)
  assert.match(logs[0], /skipping an unreadable todo/)
  const fresh = store.add({ title: 'Fresh' })
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).items, [good, fresh])
})

test('store backs up corrupt files, keeps the newest 20 runs, and prunes on a write', () => {
  const file = path.join(tmpDir(), 'todos.json')
  let time = Date.now()
  const logs = []
  const store = createTodoStore({ file, now: () => time, logger: (_tag, msg) => logs.push(msg) })
  assert.deepEqual(store.list(), [])
  fs.writeFileSync(file, '{torn')
  store.load()
  assert.deepEqual(store.list(), [])
  assert.match(logs[0], /todos\.json unreadable/)
  assert.ok(!fs.existsSync(file))
  const run = store.add({ title: 'Runs' })
  assert.equal(fs.readFileSync(`${file}.bad-${time}`, 'utf8'), '{torn')
  for (let i = 0; i < 21; i++) store.addRun(run.id, { node: 'pc', id: String(i) })
  assert.deepEqual(store.get(run.id).runs.map(r => r.id), Array.from({ length: 20 }, (_, i) => String(i + 1)))
  store.setStatus(run.id, 'dropped')
  time += 31 * DAY
  const fresh = store.add({ title: 'Fresh' })
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).items, [fresh])
})

test('notify_at: add, update, clear and validation over the phone routes', async t => {
  const x = await setup(t)
  const when = x.clock.t + 3600_000
  const add = await x.post('add', { title: 'Remind me', notify_at: when })
  assert.equal(add.status, 200)
  assert.equal(add.body.todo.notify_at, when)
  assert.equal(add.body.todo.notified_at, undefined)
  const { id } = add.body.todo

  for (const notify_at of [0, -5, 1.5, '1700000000000', 4_200_000_000_000, true, {}]) {
    error(await x.post('update', { id, notify_at }), 400, 'bad_notify_at')
    error(await x.post('add', { title: 'x', notify_at }), 400, 'bad_notify_at')
  }
  assert.equal((await x.list()).body.todos[0].notify_at, when, 'a rejected update changes nothing')

  // an update without the field keeps the time; a new time replaces it; null clears it
  assert.equal((await x.post('update', { id, title: 'Renamed' })).body.todo.notify_at, when)
  const later = when + 60_000
  assert.equal((await x.post('update', { id, notify_at: later })).body.todo.notify_at, later)
  const cleared = (await x.post('update', { id, notify_at: null })).body.todo
  assert.equal('notify_at' in cleared, false)
  assert.equal('notified_at' in cleared, false)
  const nul = (await x.post('add', { title: 'No time', notify_at: null })).body.todo
  assert.equal('notify_at' in nul, false)
  error(await x.post('update', { id: UNKNOWN, notify_at: later }), 404, 'no_todo')
})

test('notify_at: the update route needs the passkey session and the same origin as add', async t => {
  const x = await setup(t)
  const { id } = (await x.post('add', { title: 'Mine' })).body.todo
  const at = x.clock.t + 60_000
  error(await x.rq('POST', `${CHAT}/update`, { body: { id, notify_at: at } }), 401, 'login_required')
  for (const origin of [null, 'https://other.test']) {
    error(await x.phone('POST', `${CHAT}/update`, { id, notify_at: at }, origin), 403, 'forbidden')
  }
  assert.equal((await x.list()).body.todos[0].notify_at, undefined)
})

test('notify_at: a session add cannot set it, and the store re-arms only on a changed time', () => {
  let time = 1_000_000
  const store = createTodoStore({ now: () => time })
  const fromSession = store.add({ title: 'From a session', notify_at: time + 1000 }, { kind: 'session', node: 'pc', conv: 'c1' })
  assert.equal('notify_at' in fromSession, false)
  const td = store.add({ title: 'Mine', notify_at: time + 1000 })
  assert.deepEqual(store.dueNotify(time), [])
  time += 1000
  assert.deepEqual(store.dueNotify(time).map(it => it.id), [td.id])
  assert.equal(store.markNotified(td.id, time), true)
  assert.equal(store.markNotified(td.id, time), false, 'once')
  assert.deepEqual(store.dueNotify(time + 1), [])
  store.update(td.id, { notify_at: td.notify_at })       // the same time again: not re-armed
  assert.deepEqual(store.dueNotify(time + 1), [])
  store.update(td.id, { notify_at: time + 5000 })        // a new time: re-armed
  assert.equal(store.get(td.id).notified_at, undefined)
  assert.deepEqual(store.dueNotify(time + 5000).map(it => it.id), [td.id])
  store.setStatus(td.id, 'done')
  assert.deepEqual(store.dueNotify(time + 9000), [], 'a closed todo is not reminded')
})

test('a moved conversation keeps the ids it had; an add from another conversation is not a move', () => {
  const store = createTodoStore({})
  const origin = conv => ({ kind: 'node', node: 'pc', via: 'cli', name: 'cron', conv })
  const body = { title: 'Park it', key: 'k', questions: [{ q: 'Ship?' }] }
  const was = () => store.list()[0].origin.was
  store.add(body, origin('conv-a'))
  store.moveConv('conv-a', 'conv-b')
  store.moveConv('conv-b', 'conv-c')
  assert.equal(store.list()[0].origin.conv, 'conv-c')
  assert.deepEqual(was(), ['conv-a', 'conv-b'])
  store.add(body, origin('conv-c'))
  assert.deepEqual(was(), ['conv-a', 'conv-b'])
  store.add(body, origin('conv-other'))
  assert.equal(store.list()[0].origin.conv, 'conv-other')
  assert.equal(was(), undefined)
})
