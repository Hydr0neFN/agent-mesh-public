// `mesh send|peers|doctor|report --json` (docs/cli-json.md) and the hub-list bug: the CLI used to read only the singular hub_url,
// so a config with hub_urls (what `mesh install --hub-urls` writes) made `mesh send` fail with "no hub configured".
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startMesh, startSession, run, tmpDir, freePort, MESH_CLI, fs, path } from './acceptance/helpers.js'

const home = (cfg) => {
  const h = tmpDir('mesh-clijson-home-')
  fs.mkdirSync(path.join(h, '.agent-mesh'), { recursive: true })
  if (cfg) fs.writeFileSync(path.join(h, '.agent-mesh', 'config.json'), JSON.stringify(cfg))
  return h
}
const cli = (args, { cfg, env = {} } = {}) => run([MESH_CLI, ...args], { env: { HOME: home(cfg), MESH_HUB_URL: '', MESH_HUB_URLS: '', ...env } })
const one = r => { const lines = r.stdout.trim().split('\n'); assert.equal(lines.length, 1, `exactly one stdout line: ${r.stdout}`); return JSON.parse(lines[0]) }

test('regression: hub_urls in config.json is read, an unreachable first hub fails over to the next', async () => {
  const m = await startMesh({ pages: false })
  const dead = `http://127.0.0.1:${await freePort()}`
  const sess = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'dev' })
  try {
    const r = await cli(['peers'], { cfg: { hub_urls: [dead, m.nodeUrl('mac')] } })
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /^you are mac/)
    const s = await cli(['send', 'pc/dev', 'hello'], { cfg: { hub_urls: [m.nodeUrl('mac')] } })
    assert.equal(s.code, 0, s.stderr)
    assert.match(s.stdout, /^queued \S+ for pc\/dev\n$/)
  } finally { await sess.close(); await m.stop() }
})

test('regression: the singular hub_url and MESH_HUB_URL still work', async () => {
  const m = await startMesh({ pages: false })
  try {
    assert.equal((await cli(['peers'], { cfg: { hub_url: m.nodeUrl('mac') } })).code, 0)
    assert.equal((await cli(['peers'], { env: { MESH_HUB_URL: m.nodeUrl('mac') } })).code, 0)
  } finally { await m.stop() }
})

test('--json: peers and send succeed with one envelope on stdout', async () => {
  const m = await startMesh({ pages: false })
  const sess = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'dev' })
  try {
    const env = { MESH_HUB_URL: m.nodeUrl('mac') }
    const p = one(await cli(['peers', '--json'], { env }))
    assert.deepEqual([p.ok, p.code, typeof p.message], [true, 'OK', 'string'])
    assert.equal(p.data.you.node, 'mac')
    const s = await cli(['send', 'pc/dev', 'hi', '--json'], { env })
    assert.equal(s.code, 0)
    const o = one(s)
    assert.deepEqual([o.ok, o.code, o.data.to], [true, 'OK', 'pc/dev'])
    assert.match(o.data.msg_id, /\S/)
  } finally { await sess.close(); await m.stop() }
})

test('--json errors: config 3, usage 2, network 4, not found 6, hub refusal keeps the hub code', async () => {
  const noHub = await cli(['peers', '--json'])
  assert.equal(noHub.code, 3)
  assert.deepEqual([one(noHub).ok, one(noHub).code], [false, 'NO_HUB_CONFIGURED'])
  const usage = await cli(['send', '--json'])
  assert.equal(usage.code, 2)
  assert.equal(one(usage).code, 'USAGE')
  const dead = `http://127.0.0.1:${await freePort()}`
  const net = await cli(['peers', '--json'], { env: { MESH_HUB_URL: dead } })
  assert.equal(net.code, 4)
  assert.equal(one(net).code, 'HUB_UNREACHABLE')
  const m = await startMesh({ pages: false })
  try {
    const env = { MESH_HUB_URL: m.nodeUrl('mac') }
    const nf = await cli(['send', 'pc/dev', '-f', '/nonexistent/file.txt', '--json'], { env })
    assert.equal(nf.code, 6)
    assert.equal(one(nf).code, 'NOT_FOUND')
    const refused = await cli(['send', 'nonode/x', 'hi', '--json'], { env })
    const r = one(refused)
    assert.equal(r.ok, false)
    assert.match(r.code, /^HUB_[A-Z0-9_]+$|^NOT_FOUND$|^AUTH_FAILED$/)
    assert.ok(refused.code >= 1)
    assert.equal(typeof r.data.hub_code, 'string')
  } finally { await m.stop() }
})

test('--json: doctor gives findings in data; text mode output is unchanged by the flag being absent', async () => {
  const j = await cli(['doctor', '--json'])
  const o = one(j)
  assert.equal(typeof o.ok, 'boolean')
  assert.ok(Array.isArray(o.data.findings) && o.data.findings.length > 0)
  assert.equal(j.code, o.ok ? 0 : 1)
  assert.equal(o.code, o.ok ? 'OK' : 'DOCTOR_WARN')
  const t = await cli(['doctor'])
  assert.match(t.stdout, /^(ok|warn|info): /m)
  assert.doesNotMatch(t.stdout, /^\{/)
})

test('text mode: errors stay plain on stderr with exit 1, stdout empty', async () => {
  const r = await cli(['peers'])
  assert.equal(r.code, 1)
  assert.equal(r.stdout, '')
  assert.match(r.stderr, /^mesh: no hub configured/)
})

test('send: a --json word inside the message text is not the flag (text mode, word kept)', async () => {
  const m = await startMesh({ pages: false })
  const sess = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'dev' })
  try {
    const s = await cli(['send', 'pc/dev', 'fix', 'the', '--json', 'flag'], { env: { MESH_HUB_URL: m.nodeUrl('mac') } })
    assert.equal(s.code, 0, s.stderr)
    assert.match(s.stdout, /^queued \S+ for pc\/dev\n$/)
  } finally { await sess.close(); await m.stop() }
})
