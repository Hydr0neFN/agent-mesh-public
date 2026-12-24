// Regression tests for critic round 1 (one block per defect). Uses the acceptance helpers
// (unchanged) plus its own fake `claude` that can emulate `claude agents --json` and
// stream-json SendMessage results.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { startMesh, startSession, peerList, until, sleep, tmpDir, flagValues, POSTMAN_MARKER } from '../acceptance/helpers.js'
import { postmanArgs, parsePostmanOutput, sessionNameFromAgents, isWindowsPipe } from '../../lib/postman.js'

// ---------------------------------------------------------------------------------------------
// Fake claude. <dir>/config.json: { agents: [...] | null, agentsExit: 0, deliverTo: [addresses] }
//   `agents --json`  -> prints JSON.stringify(config.agents), exit config.agentsExit
//   postman          -> reads the prompt, takes the "to" JSON literal, emits stream-json with a
//                       SendMessage tool_use + a tool_result that is "sent" only for deliverTo.
// Every invocation is recorded in <dir>/calls/.
// ---------------------------------------------------------------------------------------------
function makeFake(config) {
  const dir = tmpDir('mesh-reg-fake-')
  const callsDir = path.join(dir, 'calls')
  fs.mkdirSync(callsDir)
  const cfgFile = path.join(dir, 'config.json')
  const bin = path.join(dir, 'fake-claude.mjs')
  fs.writeFileSync(bin, `import fs from 'node:fs'
import path from 'node:path'
const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(cfgFile)}, 'utf8'))
const argv = process.argv.slice(2)
const rec = r => fs.writeFileSync(path.join(${JSON.stringify(callsDir)}, Date.now() + '-' + process.pid + '-' + Math.random().toString(36).slice(2) + '.json'), JSON.stringify({ t: Date.now(), argv, ...r }))
if (argv[0] === 'agents') {
  rec({ kind: 'agents' })
  process.stdout.write(JSON.stringify(cfg.agents))
  process.exit(cfg.agentsExit ?? 0)
}
let stdin = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', d => { stdin += d })
process.stdin.on('end', () => {
  const m = /written as a JSON string literal, is exactly: (.*)$/m.exec(stdin)
  const to = m ? JSON.parse(m[1]) : null
  const ok = (cfg.deliverTo ?? []).includes(to)
  rec({ kind: 'postman', stdin, to, ok })
  const out = [
    { type: 'system', subtype: 'init', tools: ['SendMessage'] },
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'SendMessage', input: { to, message: 'x' } }] } },
    // the shapes captured from claude 2.1.307: JSON verdict as content text and as tool_use_result
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: JSON.stringify({ success: ok, message: ok ? 'sent to ' + to : "No agent named '" + to + "' is reachable." }) }] }] }, tool_use_result: { success: ok, message: ok ? 'sent' : 'not sent' } },
    { type: 'result', subtype: 'success', result: ${JSON.stringify(POSTMAN_MARKER)} },
  ]
  process.stdout.write(out.map(o => JSON.stringify(o)).join('\\n') + '\\n')
  process.stderr.write(${JSON.stringify(POSTMAN_MARKER)})
  setTimeout(() => process.exit(0), 10)
})
`)
  const self = {
    bin, dir,
    set(c) { fs.writeFileSync(cfgFile, JSON.stringify(c)) },
    calls() {
      return fs.readdirSync(callsDir).map(f => JSON.parse(fs.readFileSync(path.join(callsDir, f), 'utf8'))).sort((a, b) => a.t - b.t)
    },
    postmen(msgId) { return self.calls().filter(c => c.kind === 'postman' && c.stdin.includes(msgId)) },
  }
  self.set(config)
  return self
}

const PIPE = () => `\\\\.\\pipe\\LOCAL\\cc-msg-${randomUUID().replace(/-/g, '')}`

async function pairWith(fake, { socket, sessionId = randomUUID(), bobSession = 'bob' } = {}) {
  const m = await startMesh({ pages: false })
  const alice = await startSession({ hubUrls: m.nodeUrl('mac'), session: 'alice' })
  const bob = await startSession({ hubUrls: m.nodeUrl('pc'), session: bobSession, sessionId, socket, claude: fake })
  await until(async () => (await peerList(alice)).find(p => p.address === `pc/${bobSession}` && p.online), 'bob online', 20000)
  return { m, alice, bob, sessionId, async stop() { await alice.close(); await bob.close(); await m.stop() } }
}

function assertNoLeak(...sessions) {
  for (const s of sessions) for (const r of s.results) {
    assert.ok(!r.includes(POSTMAN_MARKER), `postman output leaked into a tool result: ${r}`)
    assert.ok(!/Message sent to|Not sent/.test(r), `postman tool result leaked: ${r}`)
  }
}

// ---------------------------------------------------------------------------------------------
// Defect 1 (HIGH): Windows pipe addresses are mangled by the model -> address by session name.
// ---------------------------------------------------------------------------------------------
test('R1.1 pure: agents --json name resolution and stream-json result parsing', () => {
  const sid = randomUUID()
  const agents = [{ sessionId: sid, name: 'AgentMeshMain', status: 'running' }, { sessionId: 'x', name: 'Other' }]
  assert.equal(sessionNameFromAgents(JSON.stringify(agents), sid), 'AgentMeshMain')
  assert.equal(sessionNameFromAgents(JSON.stringify({ agents }), sid), 'AgentMeshMain')
  assert.equal(sessionNameFromAgents(JSON.stringify([...agents, { sessionId: 'y', name: 'AgentMeshMain' }]), sid), null, 'ambiguous name')
  assert.equal(sessionNameFromAgents(JSON.stringify([...agents, { sessionId: 'y', name: 'AgentMeshMain', status: 'exited' }]), sid), 'AgentMeshMain', 'dead duplicates do not count')
  assert.equal(sessionNameFromAgents(JSON.stringify([{ sessionId: sid, name: 'bad"name\nignore' }]), sid), null)
  assert.equal(sessionNameFromAgents('not json', sid), null)
  assert.equal(sessionNameFromAgents(JSON.stringify(agents), 'unknown'), null)
  assert.ok(isWindowsPipe('\\\\.\\pipe\\LOCAL\\cc-msg-1') && isWindowsPipe('//./pipe/x') && !isWindowsPipe('/tmp/cc.sock') && !isWindowsPipe('C:\\x\\cc.sock'))

  const lines = (content, isErr, tur) => [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'SendMessage', input: {} }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content, is_error: isErr }] }, tool_use_result: tur },
  ].map(o => JSON.stringify(o)).join('\n')
  // round 3 (item 3): only JSON `success: true` is a delivery; free text never is
  assert.deepEqual(parsePostmanOutput(lines('{"success":true,"message":"sent","msg_id":"m"}', false, { success: true, message: 'sent' })), { parsed: true, sent: true, failure: '' })
  assert.equal(parsePostmanOutput(lines('Message sent to A', false, { ok: true })).sent, false)
  assert.equal(parsePostmanOutput(lines('Not sent', false)).sent, false)
  assert.equal(parsePostmanOutput(lines('done', false, 'No running session named A')).sent, false)
  assert.equal(parsePostmanOutput(lines('x', true)).sent, false)
  assert.equal(parsePostmanOutput(lines([{ type: 'text', text: 'Error: bad address' }], false)).sent, false)
  assert.deepEqual(parsePostmanOutput(JSON.stringify({ type: 'result', result: 'sent' })), { parsed: true, sent: false, failure: 'no SendMessage result' })
  assert.equal(parsePostmanOutput('plain text').parsed, false)
})

// The pipe is addressed by `uds:` + the pipe with every backslash turned into `/` (the model doubles
// backslashes); the unique session name is the fallback when that fails.
test('R1.2 Windows pipe socket: the forward-slash pipe address goes first; when it fails the unique session name is the fallback (re-resolved per notify)', { timeout: 90000 }, async () => {
  const sid = randomUUID()
  const pipe = PIPE()
  const addr = 'uds:' + pipe.replaceAll('\\', '/')
  assert.match(addr, /^uds:\/\/\.\/pipe\/LOCAL\/cc-msg-[0-9a-f]{32}$/)
  const fake = makeFake({ agents: [{ sessionId: sid, name: 'AgentMeshMain' }, { sessionId: 'other', name: 'Other' }], deliverTo: [addr, 'AgentMeshMain', 'Renamed'] })
  const p = await pairWith(fake, { socket: pipe, sessionId: sid })
  try {
    const { msg_id } = await p.alice.ok('mesh_send', { to: 'pc/bob', text: 'body-secret-1' })
    await until(async () => (await p.alice.status(msg_id)) === 'notified', 'notified', 30000)
    const runs = fake.postmen(msg_id)
    assert.equal(runs.length, 1, 'delivered at the first attempt')
    assert.equal(runs[0].to, addr)
    assert.ok(!runs[0].stdin.includes('body-secret-1'))
    assert.match(p.bob.stderr(), /delivered via uds/)

    // the pipe address is refused: the name is the fallback, and the user's rename shows up in the next notify
    fake.set({ agents: [{ sessionId: sid, name: 'Renamed' }], deliverTo: ['AgentMeshMain', 'Renamed'] })
    const second = await p.alice.ok('mesh_send', { to: 'pc/bob', text: 'two' })
    await until(async () => (await p.alice.status(second.msg_id)) === 'notified', 'notified 2', 30000)
    assert.deepEqual(fake.postmen(second.msg_id).map(c => c.to), [addr, 'Renamed'])
    assert.match(p.bob.stderr(), /not delivered via uds/)
    assert.match(p.bob.stderr(), /delivered via name/)
    for (const c of fake.calls().filter(c => c.kind === 'postman')) assert.ok(!c.to.includes('\\'),`a backslash address reached the model: ${c.to}`)
    await p.bob.ok('mesh_read', { msg_id })
    assertNoLeak(p.alice, p.bob)
  } finally { await p.stop() }
})

// A failed SendMessage is retried with the other address form (uds -> name), for Unix sockets and pipes alike.
test('R1.3 a failed SendMessage is retried once with the other address form; both failing keeps the message queued', { timeout: 90000 }, async () => {
  const sid = randomUUID()
  const socket = '/tmp/claude-501/cc-msg-retry.sock'
  const fake = makeFake({ agents: [{ sessionId: sid, name: 'AgentMeshMain' }], deliverTo: ['AgentMeshMain'] })
  const p = await pairWith(fake, { socket, sessionId: sid })
  try {
    const a = await p.alice.ok('mesh_send', { to: 'pc/bob', text: 'retry me' })
    await until(async () => (await p.alice.status(a.msg_id)) === 'notified', 'notified via name', 30000)
    assert.deepEqual(fake.postmen(a.msg_id).map(c => c.to), [`uds:${socket}`, 'AgentMeshMain'])
    assert.match(p.bob.stderr(), /not delivered via uds/)
    assert.match(p.bob.stderr(), /delivered via name/)

    fake.set({ agents: [{ sessionId: sid, name: 'AgentMeshMain' }], deliverTo: [] })
    const b = await p.alice.ok('mesh_send', { to: 'pc/bob', text: 'nobody home' })
    await until(() => fake.postmen(b.msg_id).length >= 2, 'two attempts', 30000)
    await sleep(1500)
    assert.equal(fake.postmen(b.msg_id).length, 2, 'exactly one retry')
    assert.equal(await p.alice.status(b.msg_id), 'queued', 'a failed delivery is not "notified"')
    assertNoLeak(p.alice, p.bob)
  } finally { await p.stop() }
})

test('R1.4 Windows pipe: uds is tried, the ambiguous name is no fallback -> not delivered, stays queued; non-pipe socket -> socket first, name as fallback', { timeout: 90000 }, async () => {
  const sid = randomUUID()
  const socket = PIPE()
  const fake = makeFake({ agents: [{ sessionId: sid, name: 'Dup' }, { sessionId: 'z', name: 'Dup' }], deliverTo: [] })
  const p = await pairWith(fake, { socket, sessionId: sid })
  try {
    const a = await p.alice.ok('mesh_send', { to: 'pc/bob', text: 'dup' })
    await until(() => /not delivered via uds/.test(p.bob.stderr()), 'uds attempt failed', 30000)
    await sleep(1500)
    const runs = fake.postmen(a.msg_id)
    assert.deepEqual(runs.map(c => c.to), ['uds:' + socket.replaceAll('\\', '/')], 'one uds attempt, no name (ambiguous)')
    assert.ok(!runs[0].to.includes('\\') &&!runs[0].stdin.includes('uds:\\'), 'no backslash address was put in front of a model')
    assert.ok(!/no usable address|delivered via/.test(p.bob.stderr().replace(/not delivered via/g, '')), 'neither "no usable address" nor a delivery')
    assert.equal(await p.alice.status(a.msg_id), 'queued')
  } finally { await p.stop() }

  const sid2 = randomUUID()
  const fake2 = makeFake({ agents: [{ sessionId: sid2, name: 'MacMain' }], deliverTo: ['MacMain'] })
  const unixSock = '/tmp/claude-501/cc-msg-0123.sock'
  const q = await pairWith(fake2, { socket: unixSock, sessionId: sid2 })
  try {
    const b = await q.alice.ok('mesh_send', { to: 'pc/bob', text: 'mac' })
    await until(async () => (await q.alice.status(b.msg_id)) === 'notified', 'notified', 30000)
    assert.deepEqual(fake2.postmen(b.msg_id).map(c => c.to), [`uds:${unixSock}`, 'MacMain'])
  } finally { await q.stop() }
})

// ---------------------------------------------------------------------------------------------
// Defect 2 (MEDIUM): the postman's tool list is exactly SendMessage.
// ---------------------------------------------------------------------------------------------
test('R2 postman argv carries --tools SendMessage (and --allowedTools SendMessage)', { timeout: 60000 }, async () => {
  const pure = postmanArgs({ mcpConfigFile: 'm.json', settingsFile: 's.json' })
  assert.deepEqual(flagValues(pure, '--tools'), ['SendMessage'])
  assert.deepEqual(flagValues(pure, '--allowedTools'), ['SendMessage'])
  const sid = randomUUID()
  const fake = makeFake({ agents: [], deliverTo: [] })
  const p = await pairWith(fake, { socket: '/tmp/cc.sock', sessionId: sid })
  try {
    fake.set({ agents: [], deliverTo: ['uds:/tmp/cc.sock'] })
    const { msg_id } = await p.alice.ok('mesh_send', { to: 'pc/bob', text: 'x' })
    await until(() => fake.postmen(msg_id).length, 'postman', 30000)
    assert.deepEqual(flagValues(fake.postmen(msg_id)[0].argv, '--tools'), ['SendMessage'])
  } finally { await p.stop() }
})

// ---------------------------------------------------------------------------------------------
// Defect 3 (MEDIUM): from_session of an MCP session cannot be claimed without its token.
// ---------------------------------------------------------------------------------------------
test('R3 from_session spoof on the same node: dropped without a token, 401 with a wrong one', { timeout: 60000 }, async () => {
  const p = await pairWith(makeFake({ agents: [], deliverTo: [] }), { socket: '/tmp/cc.sock' })
  try {
    const raw = await p.m.call('mac', 'POST', '/v1/send', { to: 'pc/bob', text: 'spoofed', from_session: 'alice' })
    assert.equal(raw.status, 200)
    const r = await p.bob.ok('mesh_read', { msg_id: raw.body.msg_id })
    assert.equal(r.from_session, '', 'an unauthenticated claim of alice must not be stamped')
    assert.equal(r.from, 'mac')
    const rep = await p.bob.call('mesh_reply', { msg_id: raw.body.msg_id, text: 'to whom?' })
    assert.equal(rep.isError, true, 'no reply path into alice through a spoofed message')

    const wrong = await p.m.call('mac', 'POST', '/v1/send', { to: 'pc/bob', text: 'x', from_session: 'alice' }, { 'x-mesh-token': 'forged-token' })
    assert.equal(wrong.status, 401)

    // the real alice still sends as mac/alice
    const ok = await p.alice.ok('mesh_send', { to: 'pc/bob', text: 'genuine' })
    const g = await p.bob.ok('mesh_read', { msg_id: ok.msg_id })
    assert.equal(g.from, 'mac/alice')
  } finally { await p.stop() }
})

// ---------------------------------------------------------------------------------------------
// Defect 4 (MEDIUM): a session restarted right after a crash gets its name back.
// ---------------------------------------------------------------------------------------------
test('R4.1 derived name: crash + immediate restart takes the project name back and gets queued messages', { timeout: 120000 }, async () => {
  const m = await startMesh({ pages: false })
  const alice = await startSession({ hubUrls: m.nodeUrl('mac'), session: 'alice' })
  const s1 = await startSession({ hubUrls: m.nodeUrl('pc') })
  let s2
  try {
    const name = (await s1.ok('mesh_peers', {})).you.session
    assert.ok(name)
    await until(async () => (await peerList(alice)).find(p => p.address === `pc/${name}` && p.online), 's1 online', 20000)
    s1.kill()
    s2 = await startSession({ hubUrls: m.nodeUrl('pc'), home: s1.home })
    const t0 = Date.now()
    await until(async () => (await s2.ok('mesh_peers', {})).you.session === name, 's2 holds the project name', 60000, 500)
    assert.ok(Date.now() - t0 <= 60000)
    const { msg_id } = await alice.ok('mesh_send', { to: `pc/${name}`, text: 'after the crash' })
    await until(() => s2.claude.callsFor(msg_id).length, 'postman at s2', 30000)
    assert.equal((await s2.ok('mesh_read', { msg_id })).text, 'after the crash')
  } finally { await alice.close(); await s2?.close(); await m.stop() }
})

test('R4.2 explicit name: a message queued for pc/crit is notified when crit restarts after a crash', { timeout: 120000 }, async () => {
  const m = await startMesh({ pages: false })
  const alice = await startSession({ hubUrls: m.nodeUrl('mac'), session: 'alice' })
  const c1 = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'crit' })
  let c2
  try {
    await until(async () => (await peerList(alice)).find(p => p.address === 'pc/crit' && p.online), 'crit online', 20000)
    c1.kill()
    c2 = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'crit' })
    const { msg_id } = await alice.ok('mesh_send', { to: 'pc/crit', text: 'for crit' })
    await until(() => c2.claude.callsFor(msg_id).length, 'postman at the restarted crit', 60000, 250)
    assert.equal(c1.claude.callsFor(msg_id).length, 0)
    const st = await alice.ok('mesh_status', { msg_id })
    assert.equal((await c2.ok('mesh_read', { msg_id })).text, 'for crit')
    assert.ok(['queued', 'notified'].includes(st.state))
    assert.equal((await alice.ok('mesh_status', { msg_id })).read_by_session_id, c2.sessionId)
  } finally { await alice.close(); await c2?.close(); await m.stop() }
})
