#!/usr/bin/env node
// Live probe: a scripted "session" that drives mcp/mesh-mcp.js over stdio against the REAL hub.
// Its postman is a recorder (no real `claude -p` runs on the probe side), so pointers addressed to
// the probe are captured instead of being sent to a socket. Output: one JSON object on stdout.
//
// Env: MESH_HUB_URLS (required), PROBE_SESSION (default "probe"), PROBE_SESSION_ID (default random),
//      MESH_HOME (default: a fresh temp dir, so the real ~/.agent-mesh inbox is not touched).
//
// Usage:
//   mesh-probe.mjs peers
//   mesh-probe.mjs register                       # register PROBE_SESSION once, then exit (goes offline)
//   mesh-probe.mjs send <to> <text>
//   mesh-probe.mjs status <msg_id>
//   mesh-probe.mjs wait-state <msg_id> <state> [timeout_s=300]
//   mesh-probe.mjs read <msg_id>
//   mesh-probe.mjs wait-read-any [timeout_s=300]  # wait for a pointer to this session, mesh_read it
//   mesh-probe.mjs publish <title> <html-file> [page_id]
//   mesh-probe.mjs pages
//   mesh-probe.mjs unpublish <page_id>
//   mesh-probe.mjs converse <to> [timeout_s=600]  # S1.15: request -> wake -> read -> reply -> receipt
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID, randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const SERVER = path.join(REPO, 'mcp', 'mesh-mcp.js')
const sleep = ms => new Promise(r => setTimeout(r, ms))
const [cmd, ...args] = process.argv.slice(2)

if (!process.env.MESH_HUB_URLS) { console.error('MESH_HUB_URLS is required'); process.exit(2) }
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-probe-'))
const callsDir = path.join(work, 'postman-calls')
fs.mkdirSync(callsDir)
const recorder = path.join(work, 'postman.mjs')
fs.writeFileSync(recorder, `import fs from 'node:fs'
let stdin = ''; let done = false
const fin = () => { if (done) return; done = true
  fs.writeFileSync(${JSON.stringify(callsDir)} + '/' + Date.now() + '-' + process.pid + '.json', JSON.stringify({ argv: process.argv.slice(2), stdin })); process.exit(0) }
if (process.stdin.isTTY) fin(); else { process.stdin.on('data', d => stdin += d).on('end', fin); setTimeout(fin, 1500) }
`)
const pointers = () => fs.readdirSync(callsDir).sort().map(f => JSON.parse(fs.readFileSync(path.join(callsDir, f), 'utf8'))).map(c => [...c.argv, c.stdin].join('\n'))

const sessionId = process.env.PROBE_SESSION_ID || randomUUID()
const home = process.env.MESH_HOME || path.join(work, 'home')
fs.mkdirSync(home, { recursive: true })
const transport = new StdioClientTransport({
  command: process.execPath, args: [SERVER], stderr: 'pipe',
  env: {
    MESH_HUB_URLS: process.env.MESH_HUB_URLS, MESH_HOME: home, MESH_SESSION: process.env.PROBE_SESSION || 'probe',
    CLAUDE_CODE_SESSION_ID: sessionId, CLAUDE_CODE_MESSAGING_SOCKET: path.join(work, 'probe.sock'), MESH_CLAUDE_BIN: recorder,
  },
})
const client = new Client({ name: 'mesh-probe', version: '0.0.0' }, { capabilities: {} })
await client.connect(transport)

async function tool(name, a = {}) {
  const r = await client.callTool({ name, arguments: a }, undefined, { timeout: 120000 })
  const text = (r.content ?? []).map(c => c.text ?? '').join('\n')
  if (r.isError) throw new Error(`${name}: ${text}`)
  try { return JSON.parse(text) } catch { return { text } }
}
async function waitState(id, want, timeoutS) {
  const end = Date.now() + timeoutS * 1000
  let st
  for (;;) {
    st = await tool('mesh_status', { msg_id: id })
    if (want.split('|').includes(st.state)) return st
    if (Date.now() > end) throw new Error(`timeout: ${id} is ${st.state}, wanted ${want}`)
    await sleep(2000)
  }
}
// Pointers carry the msg_id somewhere in the prompt; try every id-like token until one reads.
async function waitRead(timeoutS, accept = () => true, skip = new Set()) {
  const end = Date.now() + timeoutS * 1000
  const tried = new Set(skip)
  for (;;) {
    for (const p of pointers()) {
      for (const tok of new Set(p.match(/[A-Za-z0-9_-]{8,}/g) ?? [])) {
        if (tried.has(tok)) continue
        tried.add(tok)
        try { const m = await tool('mesh_read', { msg_id: tok }); if (accept(m)) return { msg: m, pointer: p } } catch {}
      }
    }
    if (Date.now() > end) throw new Error('timeout waiting for a pointer to this probe session')
    await sleep(2000)
  }
}

let out
try {
  switch (cmd) {
    case 'peers': out = await tool('mesh_peers'); break
    case 'register': await sleep(5000); out = { session: process.env.PROBE_SESSION || 'probe', session_id: sessionId }; break
    case 'send': out = await tool('mesh_send', { to: args[0], text: args[1] }); break
    case 'status': out = await tool('mesh_status', { msg_id: args[0] }); break
    case 'wait-state': out = await waitState(args[0], args[1], Number(args[2] ?? 300)); break
    case 'read': out = await tool('mesh_read', { msg_id: args[0] }); break
    case 'wait-read-any': out = (await waitRead(Number(args[0] ?? 300))).msg; break
    case 'publish': out = await tool('mesh_publish', { title: args[0], html: fs.readFileSync(args[1], 'utf8'), ...(args[2] ? { page_id: args[2] } : {}) }); break
    case 'pages': out = await tool('mesh_pages'); break
    case 'unpublish': out = await tool('mesh_unpublish', { page_id: args[0] }); break
    case 'converse': {
      const to = args[0], timeoutS = Number(args[1] ?? 600)
      const nonce = randomBytes(6).toString('hex')
      const sent = await tool('mesh_send', { to, text: `agent-mesh live test S1.15. Please answer with mesh_reply to this message, text exactly: PONG ${nonce}` })
      console.error(`sent ${sent.msg_id} to ${to}; waiting for notified/read/reply (up to ${timeoutS}s)`)
      const notified = await waitState(sent.msg_id, 'notified|read', Math.min(120, timeoutS))
      console.error(`state ${notified.state} (wake pointer delivered)`)
      const read = await waitState(sent.msg_id, 'read', timeoutS)
      console.error(`read by session ${read.read_by_session_id}`)
      const { msg: reply } = await waitRead(timeoutS, m => m.reply_to === sent.msg_id, new Set([sent.msg_id]))
      const ok = reply.text.includes(`PONG ${nonce}`) && reply.from === to && read.state === 'read' && !!read.read_by_session_id
      out = { ok, msg_id: sent.msg_id, state: read.state, read_by_session_id: read.read_by_session_id, reply_from: reply.from, reply_text: reply.text, reply_trust: reply.trust }
      break
    }
    default: console.error('unknown command; see header'); process.exitCode = 2
  }
} catch (e) { out = { error: String(e.message ?? e) }; process.exitCode = 1 }
if (out) console.log(JSON.stringify(out))
if (out?.ok === false) process.exitCode = 1
await client.close().catch(() => {})
