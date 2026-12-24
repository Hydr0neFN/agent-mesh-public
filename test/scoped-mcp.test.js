// Scoped (DeepSeek) mode of mcp/mesh-mcp.js: only SCOPED_TOOLS are listed and callable, the helper never
// registers, it answers as the parent session through the hub (from_agent ds/<job_id>), and the token never
// leaks. Also the default tool list (mesh_send / mesh_reply listed) and the MESH_SEND_TOOLS=0 opt-out.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startHub } from './helpers.js'
import { startSession, ALL_TOOLS as BASE_TOOLS } from './acceptance/helpers.js'
import { SCOPED_TOOLS } from '../hub/scoped.js'
import { sha256 } from '../hub/conversations.js'

const ALL_TOOLS = [...new Set([...BASE_TOOLS, 'worker_cancel', 'worker_status', 'worker_submit', 'worker_wait'])].sort()

const NODES = {
  pc: { trust: 'ask-human', ds_issuer_sha256: sha256('issuer-secret') },
  mac: { trust: 'auto' },
}
const ISSUER = { 'x-mesh-issuer': 'issuer-secret' }

async function reg(h, node, session, extra = {}) {
  const r = await h.call(node, 'POST', '/v1/register', { session, session_id: `sid-${node}-${session}`, ...extra })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body
}

async function issue(h, node, session, body = {}) {
  const r = await h.call(node, 'POST', '/v1/scoped/issue', { job_id: 'job1', session, ...body }, ISSUER)
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body
}

async function withHub(fn) {
  const h = await startHub({ nodes: NODES })
  try { return await fn(h) } finally { await h.stop() }
}

test('scoped: ListTools is exactly SCOPED_TOOLS and never the denied tools', async () => {
  await withHub(async h => {
    await reg(h, 'pc', 'dev')
    const g = await issue(h, 'pc', 'dev')
    const s = await startSession({ hubUrls: h.url, env: { MESH_SCOPE_TOKEN: g.token } })
    try {
      const { tools } = await s.client.listTools()
      assert.deepEqual(tools.map(t => t.name).sort(), [...SCOPED_TOOLS].sort())
      for (const n of ['mesh_send', 'mesh_reply', 'mesh_publish', 'mesh_unpublish', 'mesh_read', 'ask_consume', 'ask_withdraw', 'task_handoff']) {
        assert.ok(!tools.some(t => t.name === n), `${n} must not be listed`)
      }
    } finally { await s.close() }
  })
})

test('scoped: a hidden tool is refused as unknown before its handler runs', async () => {
  await withHub(async h => {
    await reg(h, 'pc', 'dev')
    const g = await issue(h, 'pc', 'dev')
    const s = await startSession({ hubUrls: h.url, env: { MESH_SCOPE_TOKEN: g.token } })
    try {
      const r = await s.call('mesh_send', { to: 'pc/dev', text: 'hi' })
      assert.equal(r.isError, true)
      assert.match(r.text, /unknown tool: mesh_send/)
    } finally { await s.close() }
  })
})

test('scoped: ask_post end to end, seen by the parent session as from_agent ds/<job_id>', async () => {
  await withHub(async h => {
    const dev = await reg(h, 'pc', 'dev')
    const g = await issue(h, 'pc', 'dev')
    const s = await startSession({ hubUrls: h.url, env: { MESH_SCOPE_TOKEN: g.token } })
    try {
      const a = await s.ok('ask_post', { question: 'Which branch?', dedupe_key: 'k1', options: ['main', 'next'] })
      assert.ok(a.ask_id)
      const list = await h.call('pc', 'GET', '/v1/asks?session=dev&scope=project', undefined, { 'x-mesh-token': dev.token, 'x-mesh-session-id': dev.session_id })
      assert.equal(list.status, 200, JSON.stringify(list.body))
      const ask = list.body.asks.find(x => x.ask_id === a.ask_id)
      assert.ok(ask, JSON.stringify(list.body))
      assert.equal(ask.from_agent, 'ds/job1')
      assert.equal(ask.from_session, 'dev')
    } finally { await s.close() }
  })
})

test('scoped: the helper never registers a session of its own', async () => {
  await withHub(async h => {
    await reg(h, 'pc', 'dev')
    const g = await issue(h, 'pc', 'dev')
    const before = (await h.call('pc', 'GET', '/v1/peers')).body.peers.map(p => p.address).sort()
    const s = await startSession({ hubUrls: h.url, env: { MESH_SCOPE_TOKEN: g.token } })
    try {
      await s.ok('ask_post', { question: 'Still there?', dedupe_key: 'k2' })
      const after = (await h.call('pc', 'GET', '/v1/peers')).body.peers.map(p => p.address).sort()
      assert.deepEqual(after, before)
    } finally { await s.close() }
  })
})

test('scoped: the token never shows up in stderr or in a tool result', async () => {
  await withHub(async h => {
    await reg(h, 'pc', 'dev')
    const g = await issue(h, 'pc', 'dev')
    const s = await startSession({ hubUrls: h.url, env: { MESH_SCOPE_TOKEN: g.token } })
    try {
      await s.ok('ask_post', { question: 'Where to?', dedupe_key: 'k3' })
      const bad = await s.call('ask_get', { ask_id: 'nope' })
      assert.equal(bad.isError, true)
      assert.ok(!s.stderr().includes(g.token), 'token in stderr')
      assert.ok(!s.results.some(t => t.includes(g.token)), 'token in a tool result')
    } finally { await s.close() }
  })
})

test('default MCP list carries mesh_send and mesh_reply; MESH_SEND_TOOLS=0 hides them; MESH_LEGACY_SEND_TOOLS=1 changes nothing', async () => {
  await withHub(async h => {
    const d = await startSession({ hubUrls: h.url, session: 'default', env: { MESH_LEGACY_SEND_TOOLS: '', MESH_SEND_TOOLS: '' } })
    try {
      const tools = (await d.client.listTools()).tools
      assert.deepEqual(tools.map(t => t.name).sort(), ALL_TOOLS)
      const desc = tools.find(t => t.name === 'mesh_send').description
      assert.match(desc, /THE way to message a session on another machine/)
      assert.match(desc, /SendMessage/)
      assert.match(desc, /mesh_peers/)
      assert.match(desc, /case-insensitive/)
      assert.match(desc, /25 MiB/)
      assert.match(d.client.getInstructions() ?? '', /mesh_send \{to: "<node>\/<session>", text, files\?\}/)
    } finally { await d.close() }
    const legacy = await startSession({ hubUrls: h.url, session: 'legacy', env: { MESH_LEGACY_SEND_TOOLS: '1' } })
    try {
      assert.deepEqual((await legacy.client.listTools()).tools.map(t => t.name).sort(), ALL_TOOLS)
    } finally { await legacy.close() }
    const off = await startSession({ hubUrls: h.url, session: 'off', env: { MESH_SEND_TOOLS: '0' } })
    try {
      const names = (await off.client.listTools()).tools.map(t => t.name).sort()
      assert.deepEqual(names, ALL_TOOLS.filter(n => n !== 'mesh_send' && n !== 'mesh_reply'))
      const r = await off.call('mesh_send', { to: 'pc/default', text: 'x' })
      assert.equal(r.isError, true)
      assert.match(r.text, /unknown tool: mesh_send/)
    } finally { await off.close() }
  })
})

test('scoped: mesh_peers and mesh_pages go out with the scope token (not as the bare node)', async () => {
  await withHub(async h => {
    await reg(h, 'pc', 'dev')
    const g = await issue(h, 'pc', 'dev')
    const s = await startSession({ hubUrls: h.url, env: { MESH_SCOPE_TOKEN: g.token } })
    try {
      await s.ok('mesh_peers', {})
      await s.ok('mesh_pages', {})
      await h.call('pc', 'POST', '/v1/scoped/revoke', { grant_id: g.grant_id }, ISSUER)
      const r = await s.call('mesh_peers', {})
      assert.equal(r.isError, true)
      assert.match(r.text, /bad_scope_token/)
    } finally { await s.close() }
  })
})
