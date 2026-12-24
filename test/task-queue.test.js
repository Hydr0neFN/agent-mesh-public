// The hook queue of task updates (<meshHome>/task-queue/<session_id>.jsonl): the pure helpers of lib/taskqueue.js, and the
// real MCP server applying the rows with its session token (status and the ` [step note]` marker of an item title).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { startMesh, startSession } from './acceptance/helpers.js'
import { queuePath, parseRows, composeTitle, claim, appendRows, retryRow, logDrain } from '../lib/taskqueue.js'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tqueue-'))

test('parseRows keeps valid rows in order, drops bad lines, caps at 50', () => {
  const text = [
    JSON.stringify({ ts: 1, id: 't1', status: 'doing', suffix: 'step 1/2: a' }),
    'not json',
    JSON.stringify({ id: 't2' }),                                   // neither status nor suffix
    JSON.stringify({ id: 't3', status: 'finished' }),               // unknown status
    JSON.stringify({ id: '', status: 'done' }),
    JSON.stringify({ id: 'x'.repeat(61), status: 'done' }),
    JSON.stringify({ id: 't4', suffix: 'y'.repeat(81) }),
    JSON.stringify({ id: 5, status: 'done' }),
    JSON.stringify([1]),
    '',
    JSON.stringify({ id: 't5', suffix: '', tries: 2 }),
    JSON.stringify({ id: 't6', status: 'blocked' }),
  ].join('\n')
  assert.deepEqual(parseRows(text), [
    { id: 't1', status: 'doing', suffix: 'step 1/2: a', tries: 0 },
    { id: 't5', suffix: '', tries: 2 },
    { id: 't6', status: 'blocked', tries: 0 },
  ])
  const many = Array.from({ length: 80 }, (_, i) => JSON.stringify({ id: `t${i}`, status: 'todo' })).join('\n')
  assert.equal(parseRows(many).length, 50)
  assert.deepEqual(parseRows(null), [])
})

test('composeTitle strips one trailing marker, sets a new one, keeps the title within 200 chars', () => {
  assert.equal(composeTitle('build', 'step 2/5: x'), 'build [step 2/5: x]')
  assert.equal(composeTitle('build [step 2/5: x]', 'step 3/5: y'), 'build [step 3/5: y]')
  assert.equal(composeTitle('build [step 3/5: y]', ''), 'build')
  assert.equal(composeTitle('build', ''), 'build')
  assert.equal(composeTitle('a [x] [y]', ''), 'a [x]')                 // only ONE marker
  const t = composeTitle('b'.repeat(300), 's'.repeat(80))
  assert.equal(t.length, 200)
  assert.ok(t.endsWith(` [${'s'.repeat(80)}]`))
})

test('claim takes the file atomically; appendRows and retryRow do the retry bookkeeping', () => {
  const home = tmp()
  const file = queuePath(home, 'sid-1')
  assert.equal(file, path.join(home, 'task-queue', 'sid-1.jsonl'))
  assert.equal(claim(file), null)                                       // missing
  appendRows(file, [{ id: 't1', status: 'done', tries: 0 }])
  assert.match(claim(file), /"id":"t1"/)
  assert.equal(fs.existsSync(file), false)
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [])              // the .work file is gone too
  const r0 = { id: 't1', status: 'doing', tries: 0 }
  const r1 = retryRow(r0), r2 = retryRow(r1)
  assert.equal(r1.tries, 1); assert.equal(r2.tries, 2)
  assert.equal(retryRow(r2), null)                                      // dropped at tries >= 3
  appendRows(file, [r1])
  assert.deepEqual(parseRows(fs.readFileSync(file, 'utf8')), [{ id: 't1', status: 'doing', tries: 1 }])
})

test('logDrain writes one line per row without the title and keeps one old copy past the size cap', () => {
  const dir = tmp()
  logDrain(dir, 'abcdef0123', { id: 'a1', add: true, title: 'owner text', status: 'doing' }, 'added')
  const t = fs.readFileSync(path.join(dir, 'drain.log'), 'utf8')
  assert.match(t, /^\S+Z abcdef01 a1 add\+status\+title added\n$/)
  assert.ok(!t.includes('owner text'))
  logDrain(dir, 'abcdef0123', null, 'batch\n  failed (x)', { maxBytes: 10 })
  assert.equal(fs.readFileSync(path.join(dir, 'drain.log.1'), 'utf8'), t)
  assert.match(fs.readFileSync(path.join(dir, 'drain.log'), 'utf8'), /^\S+Z abcdef01 - - batch failed \(x\)\n$/)
  logDrain(path.join(dir, 'no', '\0bad'), 's', { id: 'a1' }, 'x')                // never throws
})

// The MCP server drains the queue every 2 s and retries a failed row on the next drain: 20 s covers three tries on a slow runner.
const until = async (fn, what, ms = 20000) => {
  const end = Date.now() + ms
  for (;;) {
    let v; try { v = fn() } catch { v = null }
    if (v) return v
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`)
    await new Promise(r => setTimeout(r, 50))
  }
}
const cacheOf = s => JSON.parse(fs.readFileSync(path.join(s.home, 'tasks', `${s.sessionId}.json`), 'utf8'))
const itemOf = (s, id) => cacheOf(s).items.find(i => i.id === id)
const queueFile = s => queuePath(s.home, s.sessionId)
const queue = (s, ...rows) => {
  fs.mkdirSync(path.dirname(queueFile(s)), { recursive: true })
  fs.appendFileSync(queueFile(s), rows.map(r => (typeof r === 'string' ? r : JSON.stringify({ ts: 1, ...r })) + '\n').join(''))
}

async function withSession(fn) {
  const m = await startMesh({ pages: false })
  const s = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'dev' })
  try {
    await s.ok('task_set', { base_revision: 0, scope: 'q', items: [{ title: 'build', id: 'a' }, { title: 'review', id: 'b' }] })
    await fn(s)
  } finally { await s.close(); await m.stop() }
}

test('doing -> done: the step note is set, replaced, then stripped; no agent call needed', () => withSession(async s => {
  queue(s, { id: 'a', status: 'doing', suffix: 'step 2/5: name' })
  await until(() => itemOf(s, 'a').title === 'build [step 2/5: name]', 'marker set')
  assert.equal(itemOf(s, 'a').status, 'doing')
  queue(s, { id: 'a', suffix: 'step 3/5: other' })
  await until(() => itemOf(s, 'a').title === 'build [step 3/5: other]', 'marker replaced')
  queue(s, { id: 'a', status: 'done', suffix: '' })
  await until(() => itemOf(s, 'a').status === 'done', 'done')
  assert.equal(itemOf(s, 'a').title, 'build')
  const list = await s.ok('task_list', {})
  assert.equal(list.own.items.find(i => i.id === 'a').title, 'build')
  assert.equal(fs.existsSync(queueFile(s)), false)
}))

test('blocked is applied', () => withSession(async s => {
  queue(s, { id: 'b', status: 'blocked', suffix: 'waiting for review' })
  await until(() => itemOf(s, 'b').status === 'blocked', 'blocked')
  assert.equal(itemOf(s, 'b').title, 'review [waiting for review]')
}))

test('a done item is not reopened; an unchanged row does not bump the revision', () => withSession(async s => {
  await s.ok('task_done', { id: 'a' })
  const rev = (await s.ok('task_list', {})).own.revision
  queue(s, { id: 'a', status: 'doing' }, { id: 'b', status: 'todo' })   // reopen refused; b is already todo with that title
  await until(() => !fs.existsSync(queueFile(s)), 'queue claimed')
  const list = await s.ok('task_list', {})                              // waits for the run in flight
  assert.equal(list.own.items.find(i => i.id === 'a').status, 'done')
  assert.equal(list.own.revision, rev)
}))

test('bad rows and rows for a missing item are dropped; the rows after them are still applied', () => withSession(async s => {
  queue(s, 'garbage', { id: 'a', status: 'bogus' }, { id: 'zz', status: 'done' }, { id: 'b', status: 'doing' })
  await until(() => itemOf(s, 'b').status === 'doing', 'row after the bad ones')
  assert.equal(itemOf(s, 'a').status, 'todo')
  assert.equal(cacheOf(s).items.length, 2)
  assert.equal(fs.existsSync(queueFile(s)), false)                      // nothing put back
}))

test('every drained row leaves a drain.log line with its outcome, a dropped row with the reason', () => withSession(async s => {
  queue(s, { id: 'a', status: 'bogus' }, { id: 'zz', status: 'done' }, { id: 'b', status: 'doing' })
  const sid8 = s.sessionId.slice(0, 8)
  const file = path.join(s.home, 'task-queue', 'drain.log')
  const log = await until(() => { const t = fs.readFileSync(file, 'utf8'); return t.split('\n').filter(Boolean).length >= 3 && t }, 'three drain.log lines')
  assert.match(log, new RegExp(`^\\S+ ${sid8} a - dropped \\(unknown status\\)$`, 'm'))
  assert.match(log, new RegExp(`^\\S+ ${sid8} zz status dropped \\(no such item\\)$`, 'm'))
  assert.match(log, new RegExp(`^\\S+ ${sid8} b status applied$`, 'm'))
}))

test('two rows in one file are applied in order', () => withSession(async s => {
  queue(s, { id: 'a', status: 'doing', suffix: 'step 1/2: x' }, { id: 'a', status: 'done', suffix: '' })
  await until(() => itemOf(s, 'a').status === 'done', 'done after doing')
  assert.equal(itemOf(s, 'a').title, 'build')
}))

test("a queue file of another session id is left untouched", () => withSession(async s => {
  const other = queuePath(s.home, 'some-other-session')
  fs.mkdirSync(path.dirname(other), { recursive: true })
  const row = JSON.stringify({ ts: 1, id: 'a', status: 'done' }) + '\n'
  fs.writeFileSync(other, row)
  queue(s, { id: 'b', status: 'doing' })
  await until(() => itemOf(s, 'b').status === 'doing', 'own row applied')
  assert.equal(fs.readFileSync(other, 'utf8'), row)
  assert.equal(itemOf(s, 'a').status, 'todo')
}))

test('parseRows reports a well-formed row with an unknown status to onDrop (and still drops it)', () => {
  const seen = []
  const rows = parseRows([JSON.stringify({ id: 't1', status: 'finished' }), JSON.stringify({ id: 't2', status: 'done' }), 'junk'].join('\n'), (id, why) => seen.push([id, why]))
  assert.deepEqual(rows, [{ id: 't2', status: 'done', tries: 0 }])
  assert.deepEqual(seen, [['t1', 'unknown status']])
})

// A session whose hub traffic goes through a proxy that remembers its token: the test can then write to the hub "directly"
// (not through the MCP process), so the process's own copy of the list goes stale.
async function withDirectWriter(fn) {
  const m = await startMesh({ pages: false })
  const target = new URL(m.nodeUrl('pc'))
  let token = null
  const proxy = http.createServer((req, res) => {
    if (typeof req.headers['x-mesh-token'] === 'string') token = req.headers['x-mesh-token']
    const up = http.request({ host: target.hostname, port: target.port, method: req.method, path: req.url, headers: req.headers }, ur => { res.writeHead(ur.statusCode, ur.headers); ur.pipe(res) })
    up.on('error', () => req.socket.destroy())
    res.on('close', () => up.destroy())
    req.pipe(up)
  })
  await new Promise(r => proxy.listen(0, '127.0.0.1', r))
  const s = await startSession({ hubUrls: `http://127.0.0.1:${proxy.address().port}`, session: 'dev' })
  try {
    await s.ok('task_set', { base_revision: 0, scope: 'q', items: [{ title: 'build', id: 'a' }, { title: 'review', id: 'b' }] })
    await until(() => token, 'session token seen')
    const direct = (route, body) => fetch(`${target.origin}${route}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-test-node': 'pc', 'x-mesh-token': token, 'x-mesh-session-id': s.sessionId }, body: JSON.stringify({ session: 'dev', ...body }) }).then(r => r.json())
    await fn(s, direct)
  } finally { await s.close(); proxy.closeAllConnections?.(); await new Promise(r => proxy.close(r)); await m.stop() }
}

test('an item set to done by a direct hub write is not reopened by a queued row (stale own list)', () => withDirectWriter(async (s, direct) => {
  const w = await direct('/v1/tasks/done', { id: 'a' })
  assert.equal(w.item?.status, 'done', JSON.stringify(w))
  queue(s, { id: 'a', status: 'doing', suffix: 'step 1/2: x' }, { id: 'b', status: 'doing' })
  await until(() => itemOf(s, 'b').status === 'doing', 'row after the refused one')
  assert.equal(itemOf(s, 'a').status, 'done')
  assert.equal(itemOf(s, 'a').title, 'build')
  const list = await s.ok('task_list', {})
  assert.equal(list.own.items.find(i => i.id === 'a').status, 'done')
}))

test('a title changed by a direct hub write is the base of the composed title, not the stale one', () => withDirectWriter(async (s, direct) => {
  const w = await direct('/v1/tasks/update', { id: 'a', title: 'build v2' })
  assert.equal(w.item?.title, 'build v2', JSON.stringify(w))
  queue(s, { id: 'a', status: 'doing', suffix: 'step 1/2: x' })
  await until(() => itemOf(s, 'a').status === 'doing', 'row applied')
  assert.equal(itemOf(s, 'a').title, 'build v2 [step 1/2: x]')
}))


test('parseRows keeps add and title rows; an add row needs a title; a bad title drops the row', () => {
  const rows = parseRows([
    JSON.stringify({ id: 'a1', add: true, title: 'Auto item', status: 'doing' }),
    JSON.stringify({ id: 'a2', add: true, status: 'doing' }),
    JSON.stringify({ id: 'a3', title: 'x'.repeat(201) }),
    JSON.stringify({ id: 'a4', title: '   ' }),
    JSON.stringify({ id: 'a5', title: 'New name' }),
  ].join('\n'))
  assert.deepEqual(rows, [{ id: 'a1', add: true, status: 'doing', title: 'Auto item', tries: 0 }, { id: 'a5', title: 'New name', tries: 0 }])
})

test('an add row creates the item; a second add row and a title row update it', () => withSession(async s => {
  queue(s, { id: 'a1', add: true, title: 'Auto: first', status: 'doing' })
  await until(() => itemOf(s, 'a1'), 'added')
  assert.equal(itemOf(s, 'a1').title, 'Auto: first')
  assert.equal(itemOf(s, 'a1').status, 'doing')
  queue(s, { id: 'a1', add: true, title: 'Auto: renamed', status: 'blocked' })
  await until(() => itemOf(s, 'a1').title === 'Auto: renamed', 'renamed by add row')
  assert.equal(itemOf(s, 'a1').status, 'blocked')
  queue(s, { id: 'a1', title: 'Auto: final', status: 'done' })
  await until(() => itemOf(s, 'a1').status === 'done', 'done')
  assert.equal(itemOf(s, 'a1').title, 'Auto: final')
  assert.equal(cacheOf(s).items.filter(i => i.id === 'a1').length, 1)
  const list = await s.ok('task_list', {})
  assert.equal(list.own.items.find(i => i.id === 'a1').title, 'Auto: final')
}))

test('a title row for a missing item is dropped, the agent items stay as they are', () => withSession(async s => {
  queue(s, { id: 'zz', title: 'ghost' }, { id: 'b', status: 'doing' })
  await until(() => itemOf(s, 'b').status === 'doing', 'b doing')
  assert.equal(itemOf(s, 'zz'), undefined)
  assert.equal(itemOf(s, 'a').title, 'build')
}))

test('parseRows drops a row whose add flag is not a boolean; composeTitle never returns an empty title', () => {
  const rows = parseRows([
    JSON.stringify({ id: 'a1', add: 'true', title: 'x1' }),
    JSON.stringify({ id: 'a2', add: false, title: 'x2' }),
  ].join('\n'))
  assert.deepEqual(rows, [{ id: 'a2', title: 'x2', tries: 0 }])
  assert.equal(composeTitle(' [x]', ''), '[x]')
  assert.equal(composeTitle('Fix [x]', ''), 'Fix')
})

test('drainer writes do not make the agent base_revision stale; task_set keeps the a<N> items', () => withSession(async s => {
  const rev0 = (await s.ok('task_list', {})).own.revision
  queue(s, { id: 'a1', add: true, title: 'Auto: one', status: 'doing' })
  await until(() => itemOf(s, 'a1'), 'added')
  queue(s, { id: 'b', status: 'doing' })
  await until(() => itemOf(s, 'b').status === 'doing', 'b doing')
  const u = await s.ok('task_update', { id: 'a', status: 'doing', base_revision: rev0 })   // two drainer writes old
  assert.equal(u.item.status, 'doing')
  const set = await s.ok('task_set', { base_revision: u.base_revision, items: [{ id: 'a', title: 'build' }, { id: 'c', title: 'ship' }] })
  assert.deepEqual(set.items.map(i => i.id).sort(), ['a', 'a1', 'c'])
  assert.equal(set.items.find(i => i.id === 'a1').status, 'doing')
}))

test('an add row for an id the hub already has updates that item', () => withDirectWriter(async (s, direct) => {
  const w = await direct('/v1/tasks/add', { id: 'a1', title: 'Auto: old' })
  assert.equal(w.item?.id, 'a1', JSON.stringify(w))
  queue(s, { id: 'a1', add: true, title: 'Auto: new', status: 'done' })
  await until(() => itemOf(s, 'a1')?.status === 'done', 'a1 updated')
  assert.equal(itemOf(s, 'a1').title, 'Auto: new')
}))

test('add rows only for ids a1..a999; composeTitle never splits a surrogate pair', () => {
  const rows = parseRows(['a0', 'a01', 'a1000', 'zz', 'a7'].map(id => JSON.stringify({ id, add: true, title: 'x' })).join('\n'))
  assert.deepEqual(rows.map(r => r.id), ['a7'])
  const t = composeTitle('x'.repeat(190) + '\u{1F600}' + 'yyyy', 'note')
  assert.ok(t.length <= 200)
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(t), t)
})

test('a title row never renames a done item', () => withSession(async s => {
  queue(s, { id: 'a1', add: true, title: 'Auto: goal', status: 'done' })
  await until(() => itemOf(s, 'a1')?.status === 'done', 'a1 done')
  const rev = (await s.ok('task_list', {})).own.revision
  queue(s, { id: 'a1', title: 'Auto: renamed' }, { id: 'b', status: 'doing' })
  await until(() => itemOf(s, 'b').status === 'doing', 'b doing')
  assert.equal(itemOf(s, 'a1').title, 'Auto: goal')
  assert.equal((await s.ok('task_list', {})).own.revision, rev + 1)
}))

test('a drainer write to an item the agent writes stops the rebase (409); a stale a<N> copy in task_set takes the cached one', () => withSession(async s => {
  const rev0 = (await s.ok('task_list', {})).own.revision
  queue(s, { id: 'b', status: 'done' })
  await until(() => itemOf(s, 'b').status === 'done', 'b done')
  const r = await s.call('task_update', { id: 'b', status: 'doing', base_revision: rev0 })
  assert.equal(r.isError, true, r.text)
  assert.match(r.text, /409 conflict/)
  assert.equal(itemOf(s, 'b').status, 'done')
  queue(s, { id: 'a1', add: true, title: 'Auto: one', status: 'doing' })
  await until(() => itemOf(s, 'a1'), 'a1 added')
  const list = (await s.ok('task_list', {})).own
  queue(s, { id: 'a1', title: 'Auto: one: finished', status: 'done' })
  await until(() => itemOf(s, 'a1').status === 'done', 'a1 done')
  const set = await s.ok('task_set', { base_revision: list.revision, items: list.items.map(i => ({ id: i.id, title: i.title, status: i.status })) })
  const a1 = set.items.find(i => i.id === 'a1')
  assert.equal(a1.status, 'done')
  assert.equal(a1.title, 'Auto: one: finished')
  const drained = JSON.parse(fs.readFileSync(queueFile(s).replace(/\.jsonl$/, '') + '.drained', 'utf8'))
  assert.ok(Number.isFinite(drained.claimed_at))
}))

test('a task_set with an item that has no id is not rebased: a drainer write gives a 409', () => withSession(async s => {
  const rev0 = (await s.ok('task_list', {})).own.revision
  queue(s, { id: 'b', status: 'done' })
  await until(() => itemOf(s, 'b').status === 'done', 'b done')
  const r = await s.call('task_set', { base_revision: rev0, items: [{ id: 'a', title: 'build' }, { title: 'review' }] })
  assert.equal(r.isError, true, r.text)
  assert.match(r.text, /409 conflict/)
  assert.equal(itemOf(s, 'b').status, 'done')
}))

// A hub proxy that holds back the reply of the first GET /v1/tasks (the cache seed after the registration), read from the hub
// at once: the late reply carries the empty list from before the task_set.
async function lateSeedProxy(target, ms) {
  let held = false, released
  const seed = new Promise(r => { released = r })
  const srv = http.createServer((req, res) => {
    const late = !held && req.method === 'GET' && req.url.startsWith('/v1/tasks?')
    if (late) held = true
    const up = http.request(new URL(req.url, target), { method: req.method, headers: req.headers }, r => {
      const chunks = []
      if (!late) { res.writeHead(r.statusCode, r.headers); return r.pipe(res) }
      r.on('data', c => chunks.push(c)).on('end', () => setTimeout(() => { res.writeHead(r.statusCode, r.headers); res.end(Buffer.concat(chunks)); released() }, ms))
    })
    up.on('error', () => res.destroy())
    res.on('close', () => up.destroy())
    req.pipe(up)
  })
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  return { url: `http://127.0.0.1:${srv.address().port}`, seed, close: () => { srv.closeAllConnections(); return new Promise(r => srv.close(r)) } }
}

test('a late cache seed does not replace a newer list; the queued row is applied, not dropped', async () => {
  const m = await startMesh({ pages: false })
  const p = await lateSeedProxy(m.nodeUrl('pc'), 1500)
  let s
  try {
    s = await startSession({ hubUrls: p.url, session: 'dev' })
    await s.ok('task_set', { base_revision: 0, scope: 'q', items: [{ title: 'build', id: 'a' }] })
    await Promise.race([p.seed, new Promise((r, x) => setTimeout(() => x(new Error('no cache seed came')), 15000).unref())])
    await new Promise(r => setTimeout(r, 200))
    assert.equal(itemOf(s, 'a')?.title, 'build', 'the cache file keeps the list of the task_set')
    queue(s, { id: 'a', status: 'doing' })
    await until(() => itemOf(s, 'a').status === 'doing', 'the row applied')
  } finally { await s?.close(); await p.close(); await m.stop() }
})

test('a row for an item that only the hub knows is applied after one fresh read', () => withDirectWriter(async (s, direct) => {
  const w = await direct('/v1/tasks/add', { id: 'c', title: 'ship' })
  assert.equal(w.item?.id, 'c', JSON.stringify(w))
  assert.equal(itemOf(s, 'c'), undefined, 'the cached list does not have it yet')
  queue(s, { id: 'c', status: 'doing' })
  await until(() => itemOf(s, 'c')?.status === 'doing', 'the row applied')
}))

test('a late cache seed does not bring back a list that was handed off meanwhile', async () => {
  const m = await startMesh({ pages: false })
  const p = await lateSeedProxy(m.nodeUrl('pc'), 2500)
  let s, b
  try {
    b = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'dev-b' })
    s = await startSession({ hubUrls: p.url, session: 'dev' })
    await s.ok('task_set', { base_revision: 0, scope: 'q', items: [{ title: 'build', id: 'a' }] })
    await s.ok('task_handoff', { to: 'pc/dev-b' })
    const after = cacheOf(s)
    await p.seed
    await new Promise(r => setTimeout(r, 200))
    assert.deepEqual(cacheOf(s), after)
  } finally { await s?.close(); await b?.close(); await p.close(); await m.stop() }
})
