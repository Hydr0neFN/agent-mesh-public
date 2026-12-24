// Mesh is for main sessions only: a Claude Code teammate process (--agent-id / --parent-session-id) must not
// register, claim a name, write lineage, reach the hub or serve tools (mcp/mesh-mcp.js, channel/mesh-channel.js).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { teammateFromArgs, findTeammateAncestor } from '../lib/claude-session.js'
import { tmpDir } from './helpers.js'

const MCP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'mcp', 'mesh-mcp.js')

test('teammateFromArgs: the real teammate command line, flag forms, and a main session', () => {
  assert.equal(teammateFromArgs('/x/claude --agent-id builder-p2@session-7eb2d933 --agent-name builder-p2 --team-name session-7eb2d933 --parent-session-id 7eb2d933-aaaa'), true)
  assert.equal(teammateFromArgs('claude --parent-session-id=7eb2d933-aaaa-bbbb-cccc-0123456789ab'), true)
  assert.equal(teammateFromArgs('claude --agent-id=a@b --team-name t'), true)
  assert.equal(teammateFromArgs('/Users/me/.local/bin/claude --dangerously-skip-permissions'), false)
  assert.equal(teammateFromArgs('claude --resume 7eb2d933-0000-0000-0000-000000000000'), false)
  assert.equal(teammateFromArgs('claude -p "explain the --agent-id flag"'), false)   // inside a quoted prompt
  // ps prints a prompt without its quotes: prompt text naming a teammate flag is still a main session
  assert.equal(teammateFromArgs('claude fix the --agent-id parsing'), false)
  assert.equal(teammateFromArgs('claude fix --agent-id and --parent-session-id handling'), false)
  assert.equal(teammateFromArgs('claude explain --agent-id a@b please'), false, 'no --team-name')
  assert.equal(teammateFromArgs('claude --parent-session-id'), false)
  assert.equal(teammateFromArgs(null), false)
})

test('findTeammateAncestor: parent and grandparent only, unreadable args are a main session', () => {
  const args = { 10: '/x/claude --agent-id a@b --team-name t', 20: 'node wrapper.js', 30: 'claude --agent-id a@b --team-name t' }
  const rd = pid => args[pid] ?? null
  assert.equal(findTeammateAncestor({ ancestors: [10, 5], readArgs: rd }), 10)
  assert.equal(findTeammateAncestor({ ancestors: [20, 10], readArgs: rd }), 10)
  assert.equal(findTeammateAncestor({ ancestors: [20, 99, 30], readArgs: rd }), null, 'a teammate three levels up (a test run inside one) does not count')
  assert.equal(findTeammateAncestor({ ancestors: [99], readArgs: () => null }), null)
  assert.equal(findTeammateAncestor({ ancestors: [1], readArgs: () => { throw new Error('boom') } }), null)
})

// A fake `claude` (its command line carries `flags`) that spawns mesh-mcp.js like Claude Code does, asks for the tool list and prints it.
function runUnder(flags, { hubUrl, home }) {
  const dir = tmpDir('mesh-tm-')
  const fake = path.join(dir, 'fake-claude.js')
  fs.writeFileSync(fake, `
const { spawn } = require('node:child_process')
const c = spawn(process.execPath, [process.env.MCP], { stdio: ['pipe', 'pipe', 'inherit'] })
let buf = ''
c.stdout.on('data', d => { buf += d; for (const l of buf.split('\\n')) { try { const m = JSON.parse(l); if (m.id === 2) { console.log(JSON.stringify(m.result)); c.stdin.end(); setTimeout(() => process.exit(0), 300) } } catch {} } })
c.on('exit', () => process.exit(0))
const send = m => c.stdin.write(JSON.stringify(m) + '\\n')
send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake', version: '1' } } })
setTimeout(() => { send({ jsonrpc: '2.0', method: 'notifications/initialized' }); send({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) }, 300)
`)
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [fake, ...flags], { env: { ...process.env, MCP, MESH_HOME: home, MESH_HUB_URL: hubUrl, CLAUDE_CODE_SESSION_ID: 'dad2be29-0000-0000-0000-000000000000', MESH_SESSION: '', HOME: dir }, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    p.stdout.on('data', d => { out += d })
    const t = setTimeout(() => { p.kill(); reject(new Error('timeout')) }, 20000)
    p.on('exit', () => { clearTimeout(t); resolve(out) })
  })
}

async function withCountingHub(fn) {
  const hits = []
  const srv = http.createServer((req, res) => { hits.push(`${req.method} ${req.url}`); res.writeHead(500); res.end('{}') })
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  try { return await fn(`http://127.0.0.1:${srv.address().port}`, hits) } finally { srv.close(); srv.closeAllConnections?.() }
}

test('mesh-mcp under a teammate claude: no tools, no hub request, no session or lineage record', async () => {
  await withCountingHub(async (hubUrl, hits) => {
    const home = tmpDir('mesh-tm-home-')
    const out = await runUnder(['--agent-id', 'builder-p2@session-7eb2d933', '--team-name', 'session-7eb2d933', '--parent-session-id', '7eb2d933-aaaa-bbbb-cccc-0123456789ab'], { hubUrl, home })
    assert.deepEqual(JSON.parse(out.trim().split('\n').pop()).tools, [])
    await new Promise(r => setTimeout(r, 500))
    assert.deepEqual(hits, [])
    const written = fs.existsSync(home) ? fs.readdirSync(home, { recursive: true }) : []
    assert.deepEqual(written, [], 'nothing under MESH_HOME (no sessions/ lineage record)')
  })
})

test('mesh-mcp under a main claude (no teammate flags): lists tools and registers with the hub', async () => {
  await withCountingHub(async (hubUrl, hits) => {
    const home = tmpDir('mesh-tm-home-')
    const out = await runUnder(['--dangerously-skip-permissions'], { hubUrl, home })
    assert.ok(JSON.parse(out.trim().split('\n').pop()).tools.length > 5)
    assert.ok(hits.some(h => h.startsWith('POST /v1/register')), JSON.stringify(hits))
  })
})
