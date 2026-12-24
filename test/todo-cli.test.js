import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createTodoStore } from '../hub/todos.js'
import { startMesh, run, tmpDir, MESH_CLI, fs, path } from './acceptance/helpers.js'

const cli = (m, args, o = {}) => run([MESH_CLI, 'todo', ...args], { env: { MESH_HUB_URL: m.nodeUrl('mac'), MESH_HUB_URLS: '' }, ...o })
const forms = ['mesh todo add', 'mesh todo list', 'mesh todo result']

test('CLI: add takes inline, file or stdin handoffs and refuses an oversized handoff before posting', async t => {
  const m = await startMesh({ pages: false })
  t.after(() => m.stop())
  const file = path.join(m.dataDir, 'handoff.txt')
  fs.writeFileSync(file, 'From a file\n')
  const inline = await cli(m, ['add', '--title', 'Inline', '--handoff', 'notes', '--node', 'pc', '--dir', '/work',
    '--model', 'opus', '--effort', 'high', '--key', 'inline-1', '--from', 'cron'])
  assert.equal(inline.code, 0, inline.stderr)
  assert.match(inline.stdout.trim(), /^todo td_[a-f0-9]{12} added$/)
  const fromFile = await cli(m, ['add', '--title', 'File', file, '--json'])
  assert.equal(fromFile.code, 0, fromFile.stderr)
  const fromStdin = await cli(m, ['add', '--title', 'Stdin', '-'], { input: 'From stdin\n' })
  assert.equal(fromStdin.code, 0, fromStdin.stderr)
  const tooLong = await cli(m, ['add', '--title', 'Too long', '-'], { input: 'x'.repeat(8001) })
  assert.equal(tooLong.code, 1)
  assert.match(tooLong.stderr, /handoff is longer than 8000 characters/)
  const { body } = await m.call('mac', 'GET', '/v1/todos')
  assert.equal(body.todos.length, 3)
  const by = Object.fromEntries(body.todos.map(it => [it.title, it]))
  assert.equal(inline.stdout.trim(), `todo ${by.Inline.id} added`)
  assert.deepEqual(by.Inline.target, { node: 'pc', dir: '/work', model: 'opus', effort: 'high' })
  assert.deepEqual(by.Inline.origin, { kind: 'node', node: 'mac', via: 'cli', name: 'cron' })
  assert.equal(by.Inline.key, 'inline-1')
  assert.deepEqual([by.Inline.handoff, by.File.handoff, by.Stdin.handoff], ['notes', 'From a file\n', 'From stdin\n'])
  assert.deepEqual(JSON.parse(fromFile.stdout).data, { ok: true, todo: by.File })
})

test('CLI: missing todo handoff and report body files return NOT_FOUND in JSON', async () => {
  const file = path.join(tmpDir('mesh-todo-cli-'), 'missing.txt')
  for (const cmd of [['todo', 'add'], ['report']]) {
    const bad = await run([MESH_CLI, ...cmd, '--title', 'Missing file', file, '--json'])
    assert.equal(bad.code, 6, bad.stderr)
    const body = JSON.parse(bad.stdout)
    assert.equal(body.ok, false)
    assert.equal(body.code, 'NOT_FOUND')
    assert.match(body.message, /cannot read .*missing\.txt: ENOENT/)
  }
})

test('CLI: list prints the origin, target and status in text mode or returns the hub body in JSON; result reports as the node', async t => {
  const dataDir = tmpDir('mesh-todo-cli-')
  let at = Date.now() - 1000
  const store = createTodoStore({ file: path.join(dataDir, 'todos.json'), now: () => at++ })
  const linked = store.add({ title: 'Linked' })
  store.addRun(linked.id, { node: 'mac', id: 'run' })
  const targeted = store.add({ title: 'Targeted', target: { node: 'mac' } })
  const cliNamed = store.add({ title: 'Scheduled\u001b\u007f\r\nwork\u202e\u2069' }, { kind: 'node', node: 'mac', via: 'cli', name: 'cron' })
  const cliUnnamed = store.add({ title: 'Queued' }, { kind: 'node', node: 'mac', via: 'cli' })
  const sessionNamed = store.add({ title: 'Parked' }, { kind: 'session', node: 'mac', name: 'dev', conv: 'c1' })
  const sessionUnnamed = store.add({ title: 'Later' }, { kind: 'session', node: 'mac', conv: 'c2' })
  const m = await startMesh({ dataDir, pages: false })
  t.after(() => m.stop())
  const human = await cli(m, ['list'])
  assert.equal(human.code, 0, human.stderr)
  assert.equal(human.stdout.trim(), [
    `${sessionUnnamed.id}  open  Later (from mac/c2)  [mac]`,
    `${sessionNamed.id}  open  Parked (from mac/dev)  [mac]`,
    `${cliUnnamed.id}  open  Queued (from mac/cli)`,
    `${cliNamed.id}  open  Scheduled work (from mac/cron)`,
    `${targeted.id}  open  Targeted  [mac]`,
    `${linked.id}  open  Linked`,
  ].join('\n'))
  const empty = await cli(m, ['list', '--status', 'done'])
  assert.equal(empty.code, 0, empty.stderr)
  assert.equal(empty.stdout.trim(), 'no todos')
  const json = await cli(m, ['list', '--status=all', '--json'])
  assert.equal(json.code, 0, json.stderr)
  assert.deepEqual(JSON.parse(json.stdout), { ok: true, code: 'OK', message: 'ok', data: { ok: true, todos: [sessionUnnamed, sessionNamed, cliUnnamed, cliNamed, targeted, store.get(linked.id)] } })
  const result = await cli(m, ['result', '--id', linked.id, '--text', 'Finished'])
  assert.equal(result.code, 0, result.stderr)
  assert.equal(result.stdout.trim(), 'ok')
  const { body } = await m.call('mac', 'GET', '/v1/todos')
  const { text, by } = body.todos.find(it => it.id === linked.id).result
  assert.deepEqual([text, by], ['Finished', 'mac/cli'])
})

test('CLI: unknown todo subcommand is a usage error and --help shows all forms', async () => {
  const bad = await run([MESH_CLI, 'todo', 'unknown'])
  assert.equal(bad.code, 2)
  assert.match(bad.stderr, /usage:/)
  const help = await run([MESH_CLI, '--help'])
  assert.equal(help.code, 0)
  for (const form of forms) {
    assert.ok(bad.stderr.includes(form), bad.stderr)
    assert.ok(help.stderr.includes(form), help.stderr)
  }
})

test('CLI: inside a mesh session the todo names that conversation, so the phone defaults to it', async t => {
  const m = await startMesh({ pages: false })
  t.after(() => m.stop())
  const reg = await (await fetch(`${m.nodeUrl('mac')}/v1/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session: 'dev', session_id: 'sid-mac-dev', conversation_id: null }) })).json()
  const home = tmpDir(), questions = path.join(home, 'q.json')
  fs.writeFileSync(questions, JSON.stringify([{ q: 'Go?' }]))
  fs.mkdirSync(path.join(home, 'conversations'))
  fs.writeFileSync(path.join(home, 'conversations', 'sid-mac-dev.json'), JSON.stringify({ session_id: 'sid-mac-dev', conversation_id: reg.conversation_id, resume_token: reg.resume_token }))
  // an empty Claude config dir: this test may itself run inside a Claude session, whose record must not be picked up
  const env = { MESH_HUB_URL: m.nodeUrl('mac'), MESH_HUB_URLS: '', MESH_HOME: home, CLAUDE_CONFIG_DIR: tmpDir(), CLAUDE_CODE_SESSION_ID: 'sid-mac-dev' }
  const add = async (title, extra = {}) => {
    const r = await cli(m, ['add', '--title', title, '--questions-file', questions, '--json'], { env: { ...env, ...extra } })
    assert.equal(r.code, 0, r.stderr)
  }
  const stored = () => createTodoStore({ file: path.join(m.dataDir, 'todos.json') }).list()
  await add('Inside')
  await add('Outside', { CLAUDE_CODE_SESSION_ID: '' })
  const origin = title => stored().find(x => x.title === title).origin
  assert.equal(origin('Inside').conv, reg.conversation_id)
  assert.equal(origin('Inside').kind, 'node')
  assert.equal(origin('Outside').conv, undefined)
  assert.ok(reg.resume_token && !JSON.stringify(stored()).includes(reg.resume_token), 'the token is not stored')
})
