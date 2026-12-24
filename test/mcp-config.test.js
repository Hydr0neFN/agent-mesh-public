// config_propose / config_status through the real MCP server against a stub hub: proposal files are read from MESH_HOME,
// auto-approval arguments are refused before any hub call, the assertion file is written only for a well-formed approved answer.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { startSession, tmpDir } from './acceptance/helpers.js'

const ID = 'cfg_abcdef0123'
const META = {
  id: ID, project_root: '/home/o/.claude', files: ['CLAUDE.md'], base_hashes: { 'CLAUDE.md': 'a'.repeat(64) },
  tier: 1, summary: 'adds a comment line — tést', nonce: '0123456789abcdef0123456789abcdef', created_at: 1790000000,
}
const PATCH = '--- a/CLAUDE.md\n+++ b/CLAUDE.md\n@@ -1,2 +1,3 @@\n line one\n line two\n+<!-- tést 中文 -->\n'
const ASSERTION = { credential_id: 'Y3JlZA', authenticatorData: 'YXV0aERhdGE', clientDataJSON: 'Y2xpZW50RGF0YQ', signature: 'U0lHTkFUVVJFLUJZVEVT' }

// A stub hub: registers any session, records every /v1/config/* request, answers with what the test set.
async function stubHub() {
  const state = { requests: [], propose: null, status: null }
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', d => { raw += d })
    req.on('end', () => {
      const url = new URL(req.url, 'http://x')
      let body = null
      try { body = raw ? JSON.parse(raw) : null } catch {}
      const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)) }
      if (url.pathname.startsWith('/v1/config/')) state.requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body, token: req.headers['x-mesh-token'] })
      if (url.pathname === '/v1/register') return send(200, { ok: true, token: 'tok-1', address: `pc/${body.session}`, name: body.session, node: 'pc' })
      if (url.pathname === '/v1/config/propose') return send(200, state.propose ?? { ok: true })
      if (url.pathname === '/v1/config/status') return send(200, state.status ?? { ok: true })
      send(200, { ok: true })
    })
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  return { state, url: `http://127.0.0.1:${server.address().port}`, stop: () => new Promise(r => { server.close(r); server.closeAllConnections?.() }) }
}

async function withSession(fn) {
  const hub = await stubHub()
  const home = tmpDir('mcp-config-home-')
  const s = await startSession({ hubUrls: hub.url, home, session: 'dev' })
  try { return await fn({ hub, home, s, dir: path.join(home, 'pending-config') }) } finally { await s.close(); await hub.stop() }
}

function writeProposal(dir, id = ID) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(META))
  fs.writeFileSync(path.join(dir, `${id}.patch`), PATCH)
}

test('config_propose / config_status are listed, id is the only parameter of config_propose', async () => {
  await withSession(async ({ s }) => {
    const { tools } = await s.client.listTools()
    const p = tools.find(t => t.name === 'config_propose'), st = tools.find(t => t.name === 'config_status')
    assert.ok(p && st, 'both listed')
    assert.deepEqual(Object.keys(p.inputSchema.properties), ['id'])
    assert.deepEqual(p.inputSchema.required, ['id'])
    assert.match(s.client.getInstructions() ?? '', /config_propose\/config_status/)
  })
})

test('config_propose sends meta + patch read from MESH_HOME and returns the hub fields', async () => {
  await withSession(async ({ hub, s, dir }) => {
    writeProposal(dir)
    hub.state.propose = { ok: true, id: ID, status: 'pending', expires_at: 1790000600, challenge: 'zzz', phone_path: `/chat/config?id=${ID}` }
    const r = await s.ok('config_propose', { id: ID })
    assert.equal(r.id, ID)
    assert.equal(r.status, 'pending')
    assert.equal(r.expires_at, 1790000600)
    assert.equal(r.phone_path, `/chat/config?id=${ID}`)
    assert.match(r.note, /config-broker\.py apply <id>/)
    assert.match(r.note, /not a merge or deploy approval/)
    assert.equal('challenge' in r, false)
    const reqs = hub.state.requests.filter(q => q.path === '/v1/config/propose')
    assert.equal(reqs.length, 1)
    assert.equal(reqs[0].method, 'POST')
    assert.deepEqual(reqs[0].body.meta, META)
    assert.equal(reqs[0].body.patch, PATCH)
    assert.equal(reqs[0].body.session, 'dev')
    assert.equal(reqs[0].token, 'tok-1')
    assert.equal('auto_after_s' in reqs[0].body || 'risk' in reqs[0].body, false)
  })
})

test('config_propose with auto_after_s or risk is refused and the hub is never called', async () => {
  await withSession(async ({ hub, s, dir }) => {
    writeProposal(dir)
    for (const extra of [{ auto_after_s: 600 }, { risk: 'low' }, { risk: 'high' }, { auto_after_s: null }]) {
      const r = await s.call('config_propose', { id: ID, ...extra })
      assert.equal(r.isError, true, JSON.stringify(extra))
      assert.match(r.text, /config proposals can never be auto-approved/)
    }
    assert.deepEqual(hub.state.requests, [])
  })
})

test('config_propose: a missing proposal file is an error and nothing reaches the hub', async () => {
  await withSession(async ({ hub, s }) => {
    const r = await s.call('config_propose', { id: ID })
    assert.equal(r.isError, true)
    assert.match(r.text, /no proposal meta/)
    assert.deepEqual(hub.state.requests, [])
  })
})

test('config_status pending: no assertion file', async () => {
  await withSession(async ({ hub, s, dir }) => {
    hub.state.status = { ok: true, id: ID, status: 'pending' }
    const r = await s.ok('config_status', { id: ID })
    assert.equal(r.id, ID)
    assert.equal(r.status, 'pending')
    assert.ok(r.note)
    assert.equal('assertion_path' in r, false)
    assert.equal(fs.existsSync(path.join(dir, `${ID}.assertion.json`)), false)
    const q = hub.state.requests.find(x => x.path === '/v1/config/status')
    assert.equal(q.method, 'GET')
    assert.deepEqual(q.query, { session: 'dev', id: ID })
  })
})

test('config_status approved: assertion file mode 0600 with exactly the 4 keys; the result does not carry the signature', async () => {
  await withSession(async ({ hub, s, dir }) => {
    hub.state.status = { ok: true, id: ID, status: 'approved', decided_at: 1790000100, assertion: ASSERTION }
    const r = await s.ok('config_status', { id: ID })
    const file = path.join(dir, `${ID}.assertion.json`)
    assert.deepEqual(r, { id: ID, status: 'approved', assertion_path: file, next: `python3 ~/.claude/bin/config-broker.py apply ${ID}` })
    assert.equal(fs.statSync(file).mode & 0o777, 0o600)
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), ASSERTION)
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8'))).sort(), ['authenticatorData', 'clientDataJSON', 'credential_id', 'signature'])
    for (const v of Object.values(ASSERTION)) assert.equal(JSON.stringify(r).includes(v), false, 'no assertion bytes in the result')
    assert.deepEqual(fs.readdirSync(dir), [`${ID}.assertion.json`], 'no temp file left')
  })
})

test('config_status approved with an extra key, a missing field or a bad value: error and no file', async () => {
  await withSession(async ({ hub, s, dir }) => {
    const file = path.join(dir, `${ID}.assertion.json`)
    const bad = [
      { ...ASSERTION, approved: true },
      (({ signature, ...rest }) => rest)(ASSERTION),
      { ...ASSERTION, signature: 'not base64url!' },
      { ...ASSERTION, signature: 'A'.repeat(4097) },
      { ...ASSERTION, credential_id: '' },
      null,
    ]
    for (const assertion of bad) {
      hub.state.status = { ok: true, id: ID, status: 'approved', assertion }
      const r = await s.call('config_status', { id: ID })
      assert.equal(r.isError, true, JSON.stringify(assertion))
      assert.equal(fs.existsSync(file), false)
    }
  })
})

test('invalid ids (path traversal and others) are refused before any file or hub access', async () => {
  await withSession(async ({ hub, s, home }) => {
    fs.writeFileSync(path.join(home, 'x.json'), JSON.stringify(META))
    fs.writeFileSync(path.join(home, 'x.patch'), PATCH)
    for (const id of ['../x', 'cfg_../x', 'cfg_ABCDEF0123', 'cfg_short', `cfg_${'a'.repeat(33)}`, '', 5]) {
      for (const tool of ['config_propose', 'config_status']) {
        const r = await s.call(tool, { id })
        assert.equal(r.isError, true, `${tool} ${id}`)
      }
    }
    assert.deepEqual(hub.state.requests, [])
  })
})
