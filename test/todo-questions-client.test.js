// Todo questions, the session side: MCP todo_add and `mesh todo add --questions-file` / `mesh todo list`.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createTodoStore } from '../hub/todos.js'
import { startMesh, startSession, run, track, tmpDir, MESH_CLI, fs, path } from './acceptance/helpers.js'

// Forwards to the hub and keeps the body of every todo add.
async function recorder(base) {
  const adds = []
  const srv = http.createServer(async (req, res) => {
    try {
      const chunks = []
      for await (const c of req) chunks.push(c)
      const body = Buffer.concat(chunks)
      if (req.url === '/v1/todos/add') adds.push(JSON.parse(body))
      const { host, connection, 'content-length': length, ...headers } = req.headers
      const r = await fetch(base + req.url, { method: req.method, headers, body: body.length ? body : undefined })
      res.writeHead(r.status, { 'content-type': r.headers.get('content-type') ?? 'application/json' })
      res.end(Buffer.from(await r.arrayBuffer()))
    } catch { res.destroy() }
  })
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  track(() => { srv.closeAllConnections(); srv.close() })
  return { url: `http://127.0.0.1:${srv.address().port}`, adds }
}

function night(home, ageHours = 0) {
  const file = path.join(home, '.claude', 'state', 'night')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const at = new Date(Date.now() - ageHours * 3600_000)
  fs.writeFileSync(file, at.toISOString())
  fs.utimesSync(file, at, at)
}

test('MCP todo_add passes summary and questions, returns their ids, and says quiet while the night switch is on', async t => {
  const m = await startMesh({ pages: false })
  t.after(() => m.stop())
  const rec = await recorder(m.nodeUrl('mac'))
  const s = await startSession({ hubUrls: rec.url, session: 'dev' })
  t.after(() => s.close())
  const home = path.join(s.home, 'userhome')
  const questions = [{ q: 'Which port?', options: ['8080', '9090'], recommended: 0, why: 'free today' }, { q: 'Name it?' }]

  const first = await s.ok('todo_add', { title: 'Port', summary: 'Picking a port', questions, key: 'k' })
  assert.equal(first.rev, 1)
  assert.deepEqual(first.questions, [{ id: 'q1', q: 'Which port?' }, { id: 'q2', q: 'Name it?' }])
  assert.equal(rec.adds[0].summary, 'Picking a port')
  assert.equal(rec.adds[0].quiet, undefined)

  night(home)
  const second = await s.ok('todo_add', { title: 'Port', questions: [...questions, { q: 'Restart now?' }], key: 'k' })
  assert.equal(second.id, first.id)
  assert.equal(second.rev, 2)
  assert.deepEqual(second.questions.map(q => q.id), ['q1', 'q2', 'q3'])
  assert.equal(rec.adds[1].quiet, true)

  night(home, 17)
  await s.ok('todo_add', { title: 'Old night flag', questions })
  assert.equal(rec.adds[2].quiet, undefined)

  night(home)
  const plain = await s.ok('todo_add', { title: 'No questions' })
  assert.deepEqual(Object.keys(plain), ['id'])
  assert.equal(rec.adds[3].quiet, undefined)
})

test('CLI: add reads --questions-file (array or {summary, questions}), list shows the counts', async t => {
  const dataDir = tmpDir('mesh-todoq-cli-')
  const store = createTodoStore({ file: path.join(dataDir, 'todos.json') })
  const asked = store.add({ title: 'Half', questions: [{ q: 'One?' }, { q: 'Two?' }] }, { kind: 'session', node: 'mac', name: 'dev', conv: 'c1' })
  const send_id = '00000000-0000-4000-8000-000000000001'
  const checked = store.checkAnswer(asked.id, { send_id, rev: 1, answers: [{ qid: 'q1', text: 'yes' }] })
  store.beginSend(asked.id, { send_id, kind: 'session', peer: 'mac/dev' }, checked.answers)

  const m = await startMesh({ dataDir, pages: false })
  t.after(() => m.stop())
  const rec = await recorder(m.nodeUrl('mac'))
  const home = tmpDir('mesh-todoq-home-')
  const cli = args => run([MESH_CLI, 'todo', ...args], { env: { MESH_HUB_URL: rec.url, MESH_HUB_URLS: '', HOME: home, USERPROFILE: home } })
  const file = path.join(tmpDir('mesh-todoq-file-'), 'q.json')
  const write = v => fs.writeFileSync(file, JSON.stringify(v))

  write([{ q: 'Which port?', options: ['8080', '9090'] }])
  let out = await cli(['add', '--title', 'Array', '--key', 'k', '--questions-file', file])
  assert.equal(out.code, 0, out.stderr)
  assert.equal(rec.adds[0].quiet, undefined)

  night(home)
  write({ summary: 'With a summary', questions: [{ q: 'Which port?' }] })
  out = await cli(['add', '--title', 'Object', '--questions-file', file, '--json'])
  assert.equal(out.code, 0, out.stderr)
  assert.equal(rec.adds[1].quiet, true)
  assert.equal(rec.adds[1].summary, 'With a summary')
  assert.equal(JSON.parse(out.stdout).data.questions[0].id, 'q1')

  out = await cli(['list'])
  assert.match(out.stdout, /Half .*\(questions: 1 of 2 answered\)/)
  assert.match(out.stdout, /Array .*\(questions: 0 of 1 answered\)/)

  out = await cli(['add', '--title', 'x', '--questions-file', file + '.missing', '--json'])
  assert.equal(JSON.parse(out.stdout).code, 'NOT_FOUND')
  write({ summary: 'no list' })
  out = await cli(['add', '--title', 'x', '--questions-file', file])
  assert.notEqual(out.code, 0)
  assert.match(out.stderr, /holds no questions array/)
  assert.equal(rec.adds.length, 2)
})
