// Local (no Pi, no Cloudflare) parts of S3: pages server loopback-only (S3.1), clients following the
// ordered hub URL list with a replicated data dir (S3.4/S3.5 drill, simulated), `mesh failover
// --dry-run` (S3.5) and a documented rollback command (S3.6). Live checks: test/live/*.sh.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  startMesh, startSession, identityProxy, peerList, until, sleep, freePort, tmpDir, run, spawnHubProcess,
  MESH_CLI, REPO, PAGES_HOST, fs, path,
} from './helpers.js'
import { startHub } from '../helpers.js'

// ------------------------------------------------------------------------------------- S3.1
test('S3.1 hub.listenPages only binds loopback', async () => {
  const h = await startHub()
  try {
    assert.equal(typeof h.hub.listenPages, 'function', 'hub.listenPages(host, port) missing')
    for (const host of ['0.0.0.0', '::', '100.64.0.1']) {
      await assert.rejects(async () => h.hub.listenPages(host, 0), /loopback|wildcard|127\.0\.0\.1/i, host)
    }
    const a = await h.hub.listenPages('127.0.0.1', 0)
    assert.equal((await fetch(`http://127.0.0.1:${a.port}/p/nope/`)).status, 404)
  } finally { await h.stop() }
})

function hubEnv(dir, extra = {}) {
  fs.writeFileSync(path.join(dir, 'hub.json'), JSON.stringify({ nodes: { pc: {} } }))
  return { MESH_HUB_CONFIG: path.join(dir, 'hub.json'), MESH_DATA_DIR: path.join(dir, 'data'), ...extra }
}

test('S3.1 `node hub/meshd.js` starts the read-only pages server on MESH_PAGES_LISTEN (loopback)', async () => {
  const dir = tmpDir('mesh-acc-proc-')
  const hubPort = await freePort(), pagesPort = await freePort()
  const p = spawnHubProcess(hubEnv(dir, { MESH_HUB_LISTEN: `127.0.0.1:${hubPort}`, MESH_PAGES_LISTEN: `127.0.0.1:${pagesPort}` }))
  try {
    const status = await until(async () => (await fetch(`http://127.0.0.1:${pagesPort}/p/unknownpage/`)).status, `pages server up (hub output: ${p.output()})`, 15000)
    assert.equal(status, 404)
    assert.equal((await fetch(`http://127.0.0.1:${pagesPort}/p/unknownpage/`, { method: 'POST', body: 'x' })).status, 405)
    assert.equal((await fetch(`http://127.0.0.1:${pagesPort}/v1/peers`)).status, 404, 'hub API is not exposed on the public pages port')
  } finally { p.kill() }
})

test('S3.1 the hub process refuses a non-loopback MESH_PAGES_LISTEN', async () => {
  const dir = tmpDir('mesh-acc-proc-')
  const hubPort = await freePort(), pagesPort = await freePort()
  const p = spawnHubProcess(hubEnv(dir, { MESH_HUB_LISTEN: `127.0.0.1:${hubPort}`, MESH_PAGES_LISTEN: `0.0.0.0:${pagesPort}` }))
  try {
    const code = await Promise.race([p.exited, sleep(10000).then(() => 'still running')])
    assert.notEqual(code, 'still running', 'hub must refuse to start with a public pages bind')
    assert.notEqual(code, 0)
    assert.match(p.output(), /loopback|127\.0\.0\.1|wildcard/i)
  } finally { p.kill() }
})

test('S3.1 MESH_PAGES_LISTEN defaults to 127.0.0.1:7711', async t => {
  const net = await import('node:net')
  const free = await new Promise(r => {
    const srv = net.createServer().once('error', () => r(false)).listen(7711, '127.0.0.1', () => srv.close(() => r(true)))
  })
  if (!free) return t.skip('port 7711 is in use on this machine')
  const dir = tmpDir('mesh-acc-proc-')
  const hubPort = await freePort()
  const p = spawnHubProcess(hubEnv(dir, { MESH_HUB_LISTEN: `127.0.0.1:${hubPort}` }))
  try {
    const status = await until(async () => (await fetch('http://127.0.0.1:7711/p/unknownpage/')).status, `default pages port (hub output: ${p.output()})`, 15000)
    assert.equal(status, 404)
  } finally { p.kill() }
})

// ------------------------------------------------------------------------------------- S3.4/S3.5 simulated drill
test('S3.5 drill (simulated): clients follow the ordered hub URL list; a page and a queued message survive primary -> standby -> primary', { timeout: 180000 }, async () => {
  const dead = `http://127.0.0.1:${await freePort()}`
  const site = { primary: null, standby: null }      // current hub URL per site (null = down)
  const proxies = []
  const url = {}
  for (const s of ['primary', 'standby']) for (const node of ['pc', 'mac']) {
    const p = identityProxy(() => site[s] ?? dead, node)
    proxies.push(p)
    url[`${s}:${node}`] = await p.listen()
  }
  const list = node => [url[`primary:${node}`], url[`standby:${node}`]]
  const primaryDir = tmpDir('mesh-acc-primary-'), standbyDir = tmpDir('mesh-acc-standby-')
  let primary = await startMesh({ dataDir: primaryDir, proxyNodes: [] })
  site.primary = primary.url
  let standby, bob, bob2
  const alice = await startSession({ hubUrls: list('mac'), session: 'alice' })
  try {
    bob = await startSession({ hubUrls: list('pc'), session: 'bob' })
    await until(async () => (await peerList(alice)).find(p => p.address === 'pc/bob' && p.online), 'bob online on primary', 20000)
    const page = await alice.ok('mesh_publish', { html: '<p>primary v1</p>', title: 'drill' })
    await bob.close()
    const { msg_id } = await alice.ok('mesh_send', { to: 'pc/bob', text: 'survive the failover' })
    assert.equal(await alice.status(msg_id), 'queued')

    // --- failover to standby: primary stops, replicated data comes up on standby
    await primary.stop(); site.primary = null
    fs.cpSync(primaryDir, standbyDir, { recursive: true })
    standby = await startMesh({ dataDir: standbyDir, proxyNodes: [] })
    site.standby = standby.url
    assert.equal(await until(async () => (await alice.status(msg_id)) === 'queued' && 'queued', 'status via standby', 60000, 500), 'queued')
    assert.equal(await (await fetch(`${standby.pagesUrl}/p/${page.page_id}/`)).text(), '<p>primary v1</p>')
    const v2 = await alice.ok('mesh_publish', { html: '<p>standby v2</p>', title: 'drill', page_id: page.page_id })
    assert.equal(v2.version, 2)

    // --- failback to primary
    await standby.stop(); site.standby = null
    fs.cpSync(standbyDir, primaryDir, { recursive: true, force: true })
    primary = await startMesh({ dataDir: primaryDir, proxyNodes: [] })
    site.primary = primary.url
    assert.equal(await until(async () => (await alice.status(msg_id)) === 'queued' && 'queued', 'status via primary again', 60000, 500), 'queued')
    assert.equal(await (await fetch(`${primary.pagesUrl}/p/${page.page_id}/`)).text(), '<p>standby v2</p>')
    assert.equal(await (await fetch(`${primary.pagesUrl}/p/${page.page_id}/v/1/`)).text(), '<p>primary v1</p>')

    // the queued message is still delivered end-to-end
    bob2 = await startSession({ hubUrls: list('pc'), session: 'bob' })
    await until(() => bob2.claude.callsFor(msg_id).length, 'postman after failback', 60000)
    assert.equal((await bob2.ok('mesh_read', { msg_id })).text, 'survive the failover')
    assert.equal(await alice.status(msg_id), 'read')
  } finally {
    await alice.close(); await bob?.close(); await bob2?.close()
    await primary?.stop().catch(() => {}); await standby?.stop().catch(() => {})
    for (const p of proxies) await p.close()
  }
})

test('S3.5 a running session switches to the next hub URL when the first is down from the start', { timeout: 60000 }, async () => {
  const m = await startMesh({ pages: false })
  const dead = `http://127.0.0.1:${await freePort()}`
  const s = await startSession({ hubUrls: [dead, m.nodeUrl('pc')], session: 'fallback' })
  const w = await startSession({ hubUrls: m.nodeUrl('mac'), session: 'w' })
  try {
    await until(async () => (await peerList(w)).find(p => p.address === 'pc/fallback' && p.online), 'registered via second URL', 30000)
    await s.ok('mesh_send', { to: 'mac/w', text: 'via fallback' })
  } finally { await s.close(); await w.close(); await m.stop() }
})

// ------------------------------------------------------------------------------------- S3.5 CLI dry run
const SHIMS = ['cf', 'systemctl', 'ssh', 'scp', 'rsync', 'tailscale', 'cloudflared', 'curl', 'wrangler']

function shimDir() {
  const dir = tmpDir('mesh-acc-shims-')
  const log = path.join(dir, 'invocations.log')
  for (const n of SHIMS) {
    fs.writeFileSync(path.join(dir, n), `#!/bin/sh\necho "${n} $*" >> "${log.replace(/\\/g, '/')}"\nexit 1\n`, { mode: 0o755 })
    fs.writeFileSync(path.join(dir, `${n}.cmd`), `@echo ${n} %* >> "${log}"\r\n@exit /b 1\r\n`)
  }
  return { dir, log, invocations: () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split(/\r?\n/).filter(Boolean) : [] }
}

async function dryRun(...args) {
  const sh = shimDir()
  const r = await run([MESH_CLI, 'failover', ...args], {
    env: {
      PATH: [sh.dir, path.dirname(process.execPath)].join(path.delimiter),
      CLOUDFLARE_API_TOKEN: '', CF_API_TOKEN: '', CLOUDFLARE_ACCOUNT_ID: '',
    },
  })
  return { ...r, shims: sh.invocations() }
}

function assertTouchedNothing(shims) {
  for (const line of shims) {
    assert.ok(!/^systemctl\b/.test(line), `dry-run ran ${line}`)
    assert.ok(!/\b(update|create|delete|edit|put|post|patch|start|stop|enable|disable|restart)\b/i.test(line), `dry-run ran a mutating command: ${line}`)
  }
}

for (const [to, from] of [['standby', 'primary'], ['primary', 'standby']]) {
  test(`S3.5 mesh failover --to ${to} --dry-run prints the planned Cloudflare + systemctl actions as JSON lines and touches nothing`, async () => {
    const r = await dryRun('--to', to, '--dry-run')
    assert.equal(r.code, 0, `exit ${r.code}\n${r.stdout}\n${r.stderr}`)
    const lines = r.stdout.split(/\r?\n/).filter(l => l.trim())
    assert.ok(lines.length >= 3, `expected several planned actions, got:\n${r.stdout}`)
    const acts = lines.map(l => { try { return JSON.parse(l) } catch { assert.fail(`stdout line is not JSON: ${l}`) } })
    for (const a of acts) assert.ok(typeof a.kind === 'string' && typeof a.action === 'string', `each action has kind + action: ${JSON.stringify(a)}`)

    const cf = acts.filter(a => a.kind === 'cloudflare')
    assert.ok(cf.some(a => a.hostname === PAGES_HOST && a.role === to), `pages hostname must move to ${to}: ${JSON.stringify(cf)}`)
    const sys = acts.filter(a => a.kind === 'systemctl')
    assert.ok(sys.some(a => a.role === to && a.action === 'start' && a.unit === 'agent-mesh.service'), `start hub on ${to}: ${JSON.stringify(sys)}`)
    assert.ok(sys.some(a => a.role === from && a.action === 'stop' && a.unit === 'agent-mesh.service'), `stop hub on ${from}: ${JSON.stringify(sys)}`)
    // the phone hostname moves with the hub, exactly like pages
    assert.ok(cf.some(a => a.hostname === 'remote.example.net' && a.role === to && a.action === 'add-ingress' && a.service === 'http://127.0.0.1:7712'), `remote hostname must move to ${to}: ${JSON.stringify(cf)}`)
    // ingress changes are GET-merge-PUT on this project's two hostnames only
    for (const a of cf) if (a.hostname !== undefined) assert.ok([PAGES_HOST, 'remote.example.net'].includes(a.hostname), `failover only touches pages and remote, not ${a.hostname}`)
    assertTouchedNothing(r.shims)
  })
}

test('S3.5 mesh failover rejects a bad or missing target without doing anything', async () => {
  for (const args of [['--to', 'xx', '--dry-run'], ['--dry-run'], ['--to', 'standby; rm -rf /', '--dry-run'], ['--to', 'xx']]) {
    const r = await dryRun(...args)
    assert.notEqual(r.code, 0, `${args.join(' ')} must fail`)
    assert.deepEqual(r.shims, [], `${args.join(' ')} must not run anything`)
  }
})

// ------------------------------------------------------------------------------------- S3.6
test('S3.6 rollback is one documented command', () => {
  const docs = [path.join(REPO, 'README.md'), ...fs.readdirSync(path.join(REPO, 'docs')).filter(f => f.endsWith('.md')).map(f => path.join(REPO, 'docs', f))]
  const hits = []
  for (const f of docs) {
    const lines = fs.readFileSync(f, 'utf8').split(/\r?\n/)
    lines.forEach((l, i) => {
      if (!/^#{1,4} .*roll ?back/i.test(l)) return
      const fence = lines.slice(i + 1, i + 30).join('\n').match(/```[a-z]*\n([^`]+)```/)
      if (fence) hits.push({ f, cmd: fence[1].trim() })
    })
  }
  assert.ok(hits.length >= 1, 'README.md or docs/*.md needs a "Rollback" heading followed by a fenced command')
  const cmds = hits[0].cmd.split('\n').filter(l => l.trim() && !l.trim().startsWith('#'))
  assert.equal(cmds.length, 1, `rollback must be ONE command, got:\n${hits[0].cmd}`)
  assert.match(hits[0].cmd, /service|ingress|dns|rollback/i)
})
