// S4 Activity feed end to end: a real mesh-mcp process tails its Claude Code transcript and the phone
// reads the compact events from the hub; MESH_ACTIVITY=0 turns it off; nothing sensitive gets through.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startMesh, startSession, until, tmpDir, fs, path, DEFAULT_NODES } from './helpers.js'

const NODES = { ...DEFAULT_NODES, phone: { trust: 'auto' } }
const line = (uuid, content, type = 'assistant') => JSON.stringify({ type, uuid, timestamp: new Date().toISOString(), message: { role: type, content } }) + '\n'

async function phoneOn(m) {
  const r = await m.call('phone', 'POST', '/v1/register', { session: 'mobile', session_id: 'web-acc', chat: true, poll_wait_s: 0 })
  assert.equal(r.status, 200)
  const headers = { 'x-mesh-token': r.body.token, 'x-mesh-session-id': 'web-acc' }
  return peer => m.call('phone', 'GET', `/v1/chat/activity?session=mobile&peer=${encodeURIComponent(peer)}`, undefined, headers)
}

function transcriptFor(sessionId, body) {
  const cfg = tmpDir('mesh-acc-claude-')
  fs.mkdirSync(path.join(cfg, 'projects', 'some-project'), { recursive: true })
  fs.mkdirSync(path.join(cfg, 'sessions'), { recursive: true })
  const file = path.join(cfg, 'projects', 'some-project', `${sessionId}.jsonl`)
  fs.writeFileSync(file, body)
  fs.writeFileSync(path.join(cfg, 'sessions', '4242.json'), JSON.stringify({ pid: 4242, sessionId, status: 'busy', statusUpdatedAt: Date.now() }))
  return { cfg, file }
}

test('S4.1 the MCP server pushes the transcript as redacted compact events, live, with the session status', { timeout: 60000 }, async () => {
  const m = await startMesh({ nodes: NODES, pages: false, proxyNodes: ['mac', 'phone'] })
  let alice
  try {
    const sessionId = '9d2c0a52-1111-4222-8333-444455556666'
    const secret = 'ghp_' + 'K'.repeat(36)
    const { cfg, file } = transcriptFor(sessionId,
      line('u1', 'fix the build', 'user') +
      line('a1', [{ type: 'thinking', thinking: 'PRIVATE THOUGHTS' }]) +
      line('a2', [{ type: 'text', text: `Looking at it. token ${secret}` }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm run build', description: 'Build' } }]) +
      line('u2', [{ type: 'tool_result', tool_use_id: 't1', content: 'TOOL OUTPUT BODY must stay home' }], 'user'))
    alice = await startSession({ hubUrls: m.nodeUrl('mac'), session: 'alice', sessionId, env: { CLAUDE_CONFIG_DIR: cfg } })
    const read = await phoneOn(m)
    const got = await until(async () => { const r = await read('mac/alice'); return r.body.events.length >= 3 && r.body }, 'activity events', 20000, 200)
    assert.deepEqual(got.events.map(e => [e.k, e.text ?? e.name]), [['user', 'fix the build'], ['assistant', 'Looking at it. token [redacted]'], ['tool', 'Bash']])
    assert.equal(got.events[2].arg, 'npm run build')
    assert.equal(got.status, 'busy')
    const all = JSON.stringify(got)
    for (const banned of ['PRIVATE THOUGHTS', 'TOOL OUTPUT BODY', secret]) assert.ok(!all.includes(banned), banned)

    // live: a line appended later is on the hub within a few seconds
    fs.appendFileSync(file, line('a3', [{ type: 'text', text: 'build is green' }]))
    await until(async () => (await read('mac/alice')).body.events.some(e => e.text === 'build is green'), 'live event', 8000, 100)
    // the registry status follows
    fs.writeFileSync(path.join(cfg, 'sessions', '4242.json'), JSON.stringify({ pid: 4242, sessionId, status: 'idle', statusUpdatedAt: Date.now() }))
    await until(async () => (await read('mac/alice')).body.status === 'idle', 'idle status', 8000, 200)
  } finally { await alice?.close(); await m.stop() }
})

test('S4.2 MESH_ACTIVITY=0: nothing is tailed or sent', { timeout: 40000 }, async () => {
  const m = await startMesh({ nodes: NODES, pages: false, proxyNodes: ['mac', 'phone'] })
  let bob
  try {
    const sessionId = '1b2c3d4e-1111-4222-8333-444455556666'
    const { cfg } = transcriptFor(sessionId, line('u1', 'private prompt', 'user'))
    bob = await startSession({ hubUrls: m.nodeUrl('mac'), session: 'bob', sessionId, env: { CLAUDE_CONFIG_DIR: cfg, MESH_ACTIVITY: '0' } })
    const read = await phoneOn(m)
    await bob.ok('mesh_peers', {})
    await new Promise(r => setTimeout(r, 3500))
    const r = await read('mac/bob')
    assert.equal(r.status, 200)
    assert.deepEqual(r.body.events, [])
    assert.equal(r.body.status, null)
  } finally { await bob?.close(); await m.stop() }
})
