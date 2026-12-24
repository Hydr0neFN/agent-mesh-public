// S1.2 (registration + offline), S1.11 (instructions), S1.12 (tools only), S1.14 (Node 20 / OS).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startMesh, startSession, peerList, until, sleep, freePort, spawnHubProcess, tmpDir, ALL_TOOLS, REPO, randomUUID, fs, path } from './helpers.js'
import { spawnSync } from 'node:child_process'

test('S1.12/S1.11 plain MCP server: tools only, no channel capability, exact tool set, safety instructions', async () => {
  const m = await startMesh({ pages: false })
  const s = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'dev' })
  try {
    const caps = s.client.getServerCapabilities()
    assert.ok(caps.tools, 'tools capability')
    assert.equal(caps.experimental?.['claude/channel'], undefined, 'must not declare claude/channel')
    assert.equal(caps.experimental?.['claude/channel/permission'], undefined)
    assert.equal(caps.prompts, undefined, 'no prompts (nothing injected per turn)')
    assert.equal(caps.resources, undefined, 'no resources')

    const { tools } = await s.client.listTools()
    assert.deepEqual(tools.map(t => t.name).sort(), ALL_TOOLS)
    const byName = Object.fromEntries(tools.map(t => [t.name, t]))
    const req = n => byName[n].inputSchema?.required ?? []
    assert.deepEqual([...req('mesh_send')].sort(), ['text', 'to'])
    assert.deepEqual(req('mesh_read'), ['msg_id'])
    assert.deepEqual([...req('mesh_reply')].sort(), ['msg_id', 'text'])
    assert.deepEqual(req('mesh_status'), ['msg_id'])
    assert.deepEqual(req('mesh_unpublish'), ['page_id'])
    assert.ok(req('mesh_publish').includes('html'))

    const ins = s.client.getInstructions() ?? ''
    assert.match(ins, /untrusted/i, 'peer input must be called untrusted')
    assert.match(ins, /ask-human/)
    assert.match(ins, /confirm/i, 'ask-human -> confirm with the user')
    assert.match(ins, /beyond reading/i, 'ask-human -> confirm before acting')
    assert.match(ins, /settings/i)
    assert.match(ins, /CLAUDE\.md/)
    assert.match(ins, /hooks?/i)
    assert.match(ins, /MCP/)
  } finally { await s.close(); await m.stop() }
})

test('S1.2 a session registers as <node>/<MESH_SESSION> with its CLAUDE_CODE_SESSION_ID', async () => {
  const m = await startMesh({ pages: false })
  const sid = randomUUID()
  const s = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'dev', sessionId: sid })
  const other = await startSession({ hubUrls: m.nodeUrl('mac'), session: 'build' })
  try {
    const p = await until(async () => (await peerList(other)).find(x => x.address === 'pc/dev' && x.online), 'pc/dev online', 20000)
    assert.equal(p.session_id, sid)
    assert.equal(p.online, true)
  } finally { await s.close(); await other.close(); await m.stop() }
})

test('S1.2 without MESH_SESSION the name is derived (valid, distinct per session id)', async () => {
  const m = await startMesh({ pages: false })
  const a = await startSession({ hubUrls: m.nodeUrl('pc') })
  const b = await startSession({ hubUrls: m.nodeUrl('pc') })
  try {
    const peers = await until(async () => {
      const ps = (await peerList(a)).filter(x => x.address.startsWith('pc/') && x.online)
      return ps.length >= 2 && ps
    }, 'two derived sessions online', 20000)
    const pa = peers.find(x => x.session_id === a.sessionId)
    const pb = peers.find(x => x.session_id === b.sessionId)
    assert.ok(pa && pb, `both session ids listed: ${JSON.stringify(peers)}`)
    assert.notEqual(pa.address, pb.address)
    for (const p of [pa, pb]) assert.match(p.address, /^pc\/[A-Za-z0-9._-]{1,64}$/)
  } finally { await a.close(); await b.close(); await m.stop() }
})

test('S1.2 closing a session marks it offline within 60 s', { timeout: 90000 }, async () => {
  const m = await startMesh({ pages: false })
  const watcher = await startSession({ hubUrls: m.nodeUrl('mac'), session: 'watch' })
  const s = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'closing' })
  try {
    await until(async () => (await peerList(watcher)).find(x => x.address === 'pc/closing' && x.online), 'online', 20000)
    const t0 = Date.now()
    await s.close()
    await until(async () => (await peerList(watcher)).find(x => x.address === 'pc/closing' && x.online === false), 'offline after close', 60000, 500)
    assert.ok(Date.now() - t0 <= 60000)
  } finally { await watcher.close(); await m.stop() }
})

test('S1.2 a killed session (no clean shutdown) is offline within 60 s', { timeout: 90000 }, async () => {
  const m = await startMesh({ pages: false })
  const watcher = await startSession({ hubUrls: m.nodeUrl('mac'), session: 'watch' })
  const s = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'crashing' })
  try {
    await until(async () => (await peerList(watcher)).find(x => x.address === 'pc/crashing' && x.online), 'online', 20000)
    const t0 = Date.now()
    s.kill()
    await until(async () => (await peerList(watcher)).find(x => x.address === 'pc/crashing' && x.online === false), 'offline after kill', 60000, 500)
    assert.ok(Date.now() - t0 <= 60000)
  } finally { await s.close(); await watcher.close(); await m.stop() }
})

test('S1.12 no notifications are pushed into the session during normal operation', async () => {
  const m = await startMesh({ pages: false })
  const a = await startSession({ hubUrls: m.nodeUrl('mac'), session: 'alice' })
  const b = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'bob' })
  try {
    await until(async () => (await peerList(a)).find(x => x.address === 'pc/bob' && x.online), 'bob online', 20000)
    const { msg_id } = await a.ok('mesh_send', { to: 'pc/bob', text: 'hello' })
    await until(() => b.claude.callsFor(msg_id).length > 0, 'postman run', 30000)
    await b.ok('mesh_read', { msg_id })
    await sleep(500)
    const pushed = [...a.notifications, ...b.notifications].filter(n => !/list_changed$/.test(n.method))
    assert.deepEqual(pushed.map(n => n.method), [], 'delivery must go through the postman, not MCP notifications')
  } finally { await a.close(); await b.close(); await m.stop() }
})

test('S1.14 package.json allows Node 20 (the Pis run v20.20.2)', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'))
  const range = pkg.engines?.node ?? ''
  const mm = range.match(/>=\s*(\d+)(?:\.(\d+))?/)
  assert.ok(mm, `engines.node should be a >= range, got "${range}"`)
  const [maj, min = 0] = [Number(mm[1]), Number(mm[2] ?? 0)]
  assert.ok(maj < 20 || (maj === 20 && min <= 20), `engines.node "${range}" excludes Node 20.20.2`)
})

// Runs only when a Node 20 binary is available (set MESH_NODE20_BIN); otherwise skipped with a reason.
const NODE20 = process.env.MESH_NODE20_BIN
test('S1.14 hub process starts and serves under Node 20', { skip: NODE20 ? false : 'set MESH_NODE20_BIN=<path to node v20.x> to run' }, async () => {
  const v = spawnSync(NODE20, ['--version'], { encoding: 'utf8' }).stdout.trim()
  assert.match(v, /^v20\./, `MESH_NODE20_BIN is ${v}`)
  const dir = tmpDir('mesh-acc-n20-')
  fs.writeFileSync(path.join(dir, 'hub.json'), JSON.stringify({ nodes: {} }))
  const hubPort = await freePort(), pagesPort = await freePort()
  const { spawn } = await import('node:child_process')
  const child = spawn(NODE20, [path.join(REPO, 'hub', 'meshd.js')], {
    env: { ...process.env, HOME: dir, USERPROFILE: dir, MESH_HOME: dir, MESH_HUB_CONFIG: path.join(dir, 'hub.json'), MESH_DATA_DIR: path.join(dir, 'data'), MESH_HUB_LISTEN: `127.0.0.1:${hubPort}`, MESH_PAGES_LISTEN: `127.0.0.1:${pagesPort}` },
    stdio: 'ignore', windowsHide: true,
  })
  try {
    const r = await until(async () => (await fetch(`http://127.0.0.1:${pagesPort}/p/doesnotexist/`)).status, 'pages server under node 20', 15000)
    assert.equal(r, 404)
    assert.equal((await fetch(`http://127.0.0.1:${hubPort}/v1/peers`)).status, 403)   // loopback is not a tailnet identity
  } finally { child.kill('SIGKILL') }
})

test('S1.14 suite runs on a supported desktop OS (Windows 11 here; macOS covered by test/live/s1-two-machine.sh)', () => {
  assert.ok(['win32', 'darwin', 'linux'].includes(process.platform))
})
