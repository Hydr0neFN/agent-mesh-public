// Signed asks + approval_check sha/consume + config_propose ask_id through the real MCP server against a stub hub (no network).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { startSession, tmpDir } from './acceptance/helpers.js'

const ID = 'cfg_abcdef0123'
const META = { id: ID, project_root: '/TEST_MOCK_home/.claude', files: ['CLAUDE.md'], base_hashes: { 'CLAUDE.md': 'a'.repeat(64) }, tier: 1, summary: 'TEST_MOCK summary', nonce: '0123456789abcdef0123456789abcdef', created_at: 1790000000 }
const PATCH = '--- a/CLAUDE.md\n+++ b/CLAUDE.md\n@@ -1,2 +1,3 @@\n line one\n line two\n+TEST_MOCK\n'
const DEPLOY = { scope: 'deploy', target: { project: '/TEST_MOCK_proj', sha: 'abcdef1' }, details: 'x', approve: 0, reject: 1 }

async function stubHub() {
  const state = { requests: [], ask: null, check: null, propose: null }
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', d => { raw += d })
    req.on('end', () => {
      const url = new URL(req.url, 'http://x')
      let body = null
      try { body = raw ? JSON.parse(raw) : null } catch {}
      const send = (obj) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)) }
      if (url.pathname !== '/v1/register') state.requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body })
      if (url.pathname === '/v1/register') return send({ ok: true, token: 'tok-1', address: `pc/${body.session}`, name: body.session, node: 'pc' })
      if (url.pathname === '/v1/asks') return send(state.ask ?? { ok: true, ask_id: 'ask_TESTMOCK0001', status: 'open' })
      if (url.pathname === '/v1/standing/check') return send(state.check ?? { ok: true, approved: false, scope: null, project: process.cwd(), record: null, records: [], signed: [], signed_approved: false })
      if (url.pathname === '/v1/config/propose') return send(state.propose ?? { ok: true })
      send({ ok: true })
    })
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  return { state, url: `http://127.0.0.1:${server.address().port}`, stop: () => new Promise(r => { server.close(r); server.closeAllConnections?.() }) }
}

async function withSession(fn) {
  const hub = await stubHub()
  const home = tmpDir('mcp-signed-home-')
  const s = await startSession({ hubUrls: hub.url, home, session: 'dev' })
  const reqs = path => hub.state.requests.filter(q => q.path === path)
  try { return await fn({ hub, home, s, reqs, dir: path.join(home, 'pending-config') }) } finally { await s.close(); await hub.stop() }
}

const ask = (extra) => ({ question: 'Deploy TEST_MOCK?', dedupe_key: 'k-test-mock', options: ['Approve', 'Reject'], ...extra })

function writeProposal(dir) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, `${ID}.json`), JSON.stringify(META))
  fs.writeFileSync(path.join(dir, `${ID}.patch`), PATCH)
}

test('ask_post passes a valid deploy signed object through to the hub body', async () => {
  await withSession(async ({ s, reqs }) => {
    const r = await s.ok('ask_post', ask({ signed: DEPLOY }))
    assert.equal(r.ask_id, 'ask_TESTMOCK0001')
    assert.deepEqual(reqs('/v1/asks')[0].body.signed, DEPLOY)
  })
})

test('ask_post refuses a bad signed scope before any hub call', async () => {
  await withSession(async ({ s, reqs }) => {
    const r = await s.call('ask_post', ask({ signed: { scope: 'bogus', target: 'x' } }))
    assert.equal(r.isError, true)
    assert.match(r.text, /signed/)
    assert.equal(reqs('/v1/asks').length, 0)
  })
})

test('ask_post: merge needs a branch; config with a cfg id passes through', async () => {
  await withSession(async ({ s, reqs }) => {
    const bad = await s.call('ask_post', ask({ signed: { scope: 'merge', target: { project: '/TEST_MOCK_proj', sha: 'abcdef1' } } }))
    assert.equal(bad.isError, true)
    assert.equal(reqs('/v1/asks').length, 0)
    const cfg = { scope: 'config', target: 'cfg_abcdef0123' }
    await s.ok('ask_post', ask({ dedupe_key: 'k-cfg', signed: cfg }))
    assert.deepEqual(reqs('/v1/asks')[0].body.signed, cfg)
  })
})

test('ask_post: a deploy target accepts Windows drive paths and refuses a relative path', async () => {
  await withSession(async ({ s, reqs }) => {
    for (const project of ['C:\\TEST_MOCK\\proj', 'C:/TEST_MOCK/proj']) {
      const sg = { scope: 'deploy', target: { project, sha: 'abcdef1' } }
      await s.ok('ask_post', ask({ dedupe_key: 'k-win-' + project.length + project[2], signed: sg }))
    }
    const posts = () => reqs('/v1/asks').filter(r => r.body && r.body.signed)
    const sent = posts().map(r => r.body.signed.target.project)
    assert.deepEqual(sent, ['C:\\TEST_MOCK\\proj', 'C:/TEST_MOCK/proj'])
    const bad = await s.call('ask_post', ask({ dedupe_key: 'k-rel', signed: { scope: 'deploy', target: { project: 'rel/path', sha: 'abcdef1' } } }))
    assert.equal(bad.isError, true)
    assert.match(bad.text, /absolute path/)
    assert.equal(posts().length, 2, 'the relative path never reaches the hub')
  })
})

test('ask_post refuses signed.details over 4000 characters', async () => {
  await withSession(async ({ s, reqs }) => {
    const r = await s.call('ask_post', ask({ signed: { ...DEPLOY, details: 'a'.repeat(4001) } }))
    assert.equal(r.isError, true)
    assert.equal(reqs('/v1/asks').length, 0)
  })
})

test('ask_post without signed sends no signed key', async () => {
  await withSession(async ({ s, reqs }) => {
    await s.ok('ask_post', ask())
    assert.equal('signed' in reqs('/v1/asks')[0].body, false)
  })
})

test('ask_post schema lists signed with the scope enum; required unchanged', async () => {
  await withSession(async ({ s }) => {
    const t = (await s.client.listTools()).tools.find(x => x.name === 'ask_post')
    assert.deepEqual(t.inputSchema.properties.signed.properties.scope.enum, ['config', 'deploy', 'merge'])
    assert.deepEqual(t.inputSchema.required, ['question', 'dedupe_key'])
  })
})

test('approval_check: sha without scope is refused before any hub call', async () => {
  await withSession(async ({ s, reqs }) => {
    const r = await s.call('approval_check', { sha: 'abcdef1' })
    assert.equal(r.isError, true)
    assert.match(r.text, /scope/)
    assert.equal(reqs('/v1/standing/check').length, 0)
  })
})

test('approval_check: scope + sha + consume go in the query; a signed approval is passed through with a signed note', async () => {
  await withSession(async ({ hub, s, reqs }) => {
    const signed = [{ ask_id: 'ask_TESTMOCK0002', id: 'ask_TESTMOCK0002', scope: 'deploy', project: '/TEST_MOCK_proj', sha: 'abcdef1', branch: null, approved_at: 1790000000, expires_at: 1790043200 }]
    hub.state.check = { ok: true, approved: true, scope: 'deploy', project: '/TEST_MOCK_proj', record: null, records: [], signed, signed_approved: true }
    const r = await s.ok('approval_check', { scope: 'deploy', sha: 'abcdef1', consume: true })
    const q = reqs('/v1/standing/check')[0].query
    assert.equal(q.sha, 'abcdef1')
    assert.equal(q.consume, '1')
    assert.equal(q.scope, 'deploy')
    assert.ok(q.project, 'project is sent')
    assert.equal(r.approved, true)
    assert.equal(r.signed_approved, true)
    assert.deepEqual(r.signed, signed)
    assert.match(r.note, /ask_TESTMOCK0002/)
    assert.match(r.note, /single use/)
    assert.match(r.note, /this project/)
    assert.match(r.note, /never a merge or deploy/)
  })
})

test('approval_check without sha sends no sha or consume', async () => {
  await withSession(async ({ s, reqs }) => {
    const r = await s.ok('approval_check', { scope: 'merge' })
    const q = reqs('/v1/standing/check')[0].query
    assert.equal('sha' in q, false)
    assert.equal('consume' in q, false)
    assert.deepEqual(r.signed, [])
    assert.equal(r.signed_approved, false)
  })
})

test('config_propose returns ask_id and the in-card passkey note; keeps phone_path', async () => {
  await withSession(async ({ hub, s, dir }) => {
    writeProposal(dir)
    hub.state.propose = { ok: true, id: ID, status: 'pending', expires_at: 1790000600, ask_id: 'ask_TESTMOCK0003', phone_path: `/chat/config?id=${ID}` }
    const r = await s.ok('config_propose', { id: ID })
    assert.equal(r.ask_id, 'ask_TESTMOCK0003')
    assert.equal(r.phone_path, `/chat/config?id=${ID}`)
    assert.match(r.note, /passkey/)
    assert.match(r.note, /ask card/)
    assert.match(r.note, /not a merge or deploy approval/)
    assert.match(r.note, /config-broker\.py apply <id>/)
    assert.match(r.note, /Poll config_status/)
  })
})

test('config_propose: no ask_id from the hub -> ask_id null', async () => {
  await withSession(async ({ hub, s, dir }) => {
    writeProposal(dir)
    hub.state.propose = { ok: true, id: ID, status: 'pending', expires_at: 1790000600, phone_path: `/chat/config?id=${ID}` }
    assert.equal((await s.ok('config_propose', { id: ID })).ask_id, null)
  })
})
