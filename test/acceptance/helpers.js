// Shared helpers for the acceptance suite (docs/ACCEPTANCE.md). Public interfaces only:
// - the in-process hub from ../helpers.js (createHub + stubbed tailscale identity),
// - `node mcp/mesh-mcp.js` over stdio with the MCP SDK client,
// - `node bin/mesh.js ...` and `node hub/meshd.js` as subprocesses,
// - a fake `claude` executable (MESH_CLAUDE_BIN) that records how the postman was invoked.
// Nothing here touches the real ~/.claude, ~/.agent-mesh, tailnet or Cloudflare: every
// subprocess gets HOME/USERPROFILE pointed at a temp dir.
import fs from 'node:fs'
import os from 'node:os'
import net from 'node:net'
import http from 'node:http'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { after } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { startHub, tmpDir, DEFAULT_NODES, listenFetchable } from '../helpers.js'

export { tmpDir, DEFAULT_NODES }

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
export const MCP_SERVER = path.join(REPO, 'mcp', 'mesh-mcp.js')
export const MESH_CLI = path.join(REPO, 'bin', 'mesh.js')
export const MESHD = path.join(REPO, 'hub', 'meshd.js')
export const POSTMAN_MARKER = 'FAKE-POSTMAN-OUTPUT-7f3a9c'
export const ALL_TOOLS = ['approval_check', 'ask_consume', 'ask_get', 'ask_list', 'ask_post', 'ask_wait', 'ask_withdraw', 'config_propose', 'config_status', 'info_post', 'mesh_pages', 'mesh_peers', 'mesh_publish', 'mesh_read', 'mesh_reply', 'mesh_send', 'mesh_status', 'mesh_unpublish', 'report_post', 'report_update', 'task_add', 'task_done', 'task_handoff', 'task_list', 'task_set', 'task_update', 'todo_add', 'todo_result']
export const PAGES_HOST = 'pages.example.net'

// Everything started through these helpers is torn down after the file's tests, even when a test
// fails half-way (otherwise open sockets/processes keep the test file from exiting).
const live = new Set()
export function track(stop) { const e = { stop }; live.add(e); return () => live.delete(e) }
after(async () => {
  for (const e of [...live].reverse()) { try { await e.stop() } catch {} }
  live.clear()
})

export const sleep = ms => new Promise(r => setTimeout(r, ms))

export async function until(fn, what, ms = 15000, step = 100) {
  const end = Date.now() + ms
  let last
  for (;;) {
    try { last = await fn(); if (last) return last } catch (e) { last = e }
    if (Date.now() > end) throw new Error(`timed out after ${ms} ms waiting for ${what} (last: ${last instanceof Error ? last.message : JSON.stringify(last)})`)
    await sleep(step)
  }
}

export async function freePort() {
  const srv = net.createServer()
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  const { port } = srv.address()
  await new Promise(r => srv.close(r))
  return port
}

// ---------------------------------------------------------------------------------------------
// Hub (in-process, stubbed identity) + one HTTP proxy per tailnet node. The proxy overwrites the
// `x-test-node` header, so an MCP server process pointed at the `mac` proxy "is" node mac, and
// anything the client sends itself is ignored (it cannot spoof its node).
// ---------------------------------------------------------------------------------------------
export function identityProxy(getTarget, node) {
  const sockets = new Set()
  const server = http.createServer((req, res) => {
    const target = new URL(getTarget())
    const headers = { ...req.headers }
    delete headers['x-test-node']
    delete headers['x-test-user']
    headers['x-test-node'] = node
    headers.host = target.host
    const up = http.request({ host: target.hostname, port: target.port, method: req.method, path: req.url, headers }, ur => {
      res.writeHead(ur.statusCode, ur.headers)
      ur.pipe(res)
    })
    // Upstream down: behave like a dead hub (connection dropped), not like a live one answering 502.
    up.on('error', () => { req.socket.destroy() })
    res.on('close', () => up.destroy())
    req.pipe(up)
  })
  server.on('connection', s => { sockets.add(s); s.on('close', () => sockets.delete(s)) })
  let closed = false
  const self = {
    async listen() {
      await listenFetchable(server)
      track(() => self.close())
      return `http://127.0.0.1:${server.address().port}`
    },
    async close() {
      if (closed) return
      closed = true
      for (const s of sockets) s.destroy()
      await new Promise(r => server.close(() => r()))
    },
  }
  return self
}

// Start a hub (+ pages server unless pages:false) and identity proxies for the given nodes.
// Returns { hub, url, pagesUrl, nodeUrl(node), call(node, method, path, body), stop(), dataDir }.
export async function startMesh({ nodes = DEFAULT_NODES, dataDir = tmpDir('mesh-acc-hub-'), now, ttl_seconds, pages = true, proxyNodes = ['pc', 'mac', 'pi', 'stranger'], port = 0 } = {}) {
  let h = await startHub({ nodes, dataDir, now, ttl_seconds, port })
  track(() => h.stop())
  let pagesUrl = null
  if (pages) {
    if (typeof h.hub.listenPages !== 'function') {
      await h.stop()
      throw new Error('hub.listenPages(host, port) is not implemented (pages server missing)')
    }
    const a = await h.hub.listenPages('127.0.0.1', 0)
    pagesUrl = `http://127.0.0.1:${a.port}`
  }
  const proxies = {}
  const urls = {}
  for (const n of proxyNodes) {
    proxies[n] = identityProxy(() => h.url, n)
    urls[n] = await proxies[n].listen()
  }
  const mesh = {
    get hub() { return h.hub },
    get url() { return h.url },
    get pagesUrl() { return pagesUrl },
    dataDir,
    nodeUrl: n => { if (!urls[n]) throw new Error(`no proxy for node ${n}`); return urls[n] },
    call: (...a) => h.call(...a),
    setConfig: raw => h.setConfig(raw),
    async stopHub() { await h.stop() },
    async stop() {
      for (const p of Object.values(proxies)) await p.close().catch(() => {})
      await h.stop().catch(() => {})
    },
  }
  return mesh
}

// ---------------------------------------------------------------------------------------------
// Fake `claude` for the postman. Records argv, stdin, env, cwd and the content of every argv
// entry that names an existing file (so a temp --mcp-config/--settings file is captured even if
// it is deleted afterwards). Prints POSTMAN_MARKER on stdout and stderr, exits with the code in
// `<dir>/exitcode` (default 0).
// ---------------------------------------------------------------------------------------------
export function makeFakeClaude(dir = tmpDir('mesh-fake-claude-')) {
  const callsDir = path.join(dir, 'calls')
  fs.mkdirSync(callsDir, { recursive: true })
  const bin = path.join(dir, 'fake-claude.mjs')
  fs.writeFileSync(bin, `import fs from 'node:fs'
import path from 'node:path'
const CALLS = ${JSON.stringify(callsDir)}
const argv = process.argv.slice(2)
const files = {}
for (const a of argv) {
  for (const c of [a, a.includes('=') ? a.slice(a.indexOf('=') + 1) : null]) {
    if (!c || c.length > 1000 || c.includes('\\n')) continue
    try { if (fs.statSync(c).isFile()) files[c] = fs.readFileSync(c, 'utf8').slice(0, 65536) } catch {}
  }
}
const env = {}
for (const [k, v] of Object.entries(process.env)) if (/^(CLAUDE|MESH|ANTHROPIC)/i.test(k)) env[k] = v
let stdin = ''
let finished = false
function done() {
  if (finished) return
  finished = true
  const rec = { t: Date.now(), pid: process.pid, argv, files, stdin, cwd: process.cwd(), env }
  fs.writeFileSync(path.join(CALLS, Date.now() + '-' + process.pid + '-' + Math.random().toString(36).slice(2) + '.json'), JSON.stringify(rec))
  let code = 0
  try { code = Number(fs.readFileSync(${JSON.stringify(path.join(dir, 'exitcode'))}, 'utf8').trim()) || 0 } catch {}
  process.stdout.write(${JSON.stringify(POSTMAN_MARKER + ' stdout\n')})
  process.stderr.write(${JSON.stringify(POSTMAN_MARKER + ' stderr\n')})
  setTimeout(() => process.exit(code), 20)
}
if (process.stdin.isTTY) done()
else {
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', d => { stdin += d })
  process.stdin.on('end', done)
  process.stdin.on('error', done)
  setTimeout(done, 1500)
}
`)
  return {
    bin, dir,
    setExitCode(c) { fs.writeFileSync(path.join(dir, 'exitcode'), String(c)) },
    calls() {
      return fs.readdirSync(callsDir).filter(f => f.endsWith('.json'))
        .map(f => { try { return JSON.parse(fs.readFileSync(path.join(callsDir, f), 'utf8')) } catch { return null } })
        .filter(Boolean).sort((a, b) => a.t - b.t)
    },
    // Calls whose prompt material mentions `needle` (usually a msg_id).
    callsFor(needle) { return this.calls().filter(c => allText(c).includes(needle)) },
  }
}

// Everything the postman could see: argv, stdin and any file it was pointed at.
export function allText(call) {
  return [...call.argv, call.stdin, ...Object.values(call.files)].join('\n')
}

// Values of a CLI flag, accepting `--flag value` and `--flag=value`.
export function flagValues(argv, ...names) {
  const out = []
  for (let i = 0; i < argv.length; i++) {
    for (const n of names) {
      if (argv[i] === n && i + 1 < argv.length) out.push(argv[i + 1])
      else if (argv[i].startsWith(n + '=')) out.push(argv[i].slice(n.length + 1))
    }
  }
  return out
}

// A flag value may be inline JSON or a path to a JSON file captured by the fake.
export function jsonFlag(call, value) {
  try { return JSON.parse(value) } catch {}
  if (call.files[value] !== undefined) return JSON.parse(call.files[value])
  throw new Error(`flag value is neither JSON nor a captured file: ${value}`)
}

// ---------------------------------------------------------------------------------------------
// A "Claude Code session": the mesh MCP server spawned the way Claude Code spawns a user-scope
// MCP server, with the session's own CLAUDE_CODE_SESSION_ID / CLAUDE_CODE_MESSAGING_SOCKET.
// ---------------------------------------------------------------------------------------------
export async function startSession({ hubUrls, home = tmpDir('mesh-acc-home-'), session, sessionId = randomUUID(), socket, claude, renotifyMs, pollWaitS = 2, env = {} } = {}) {
  if (!fs.existsSync(MCP_SERVER)) throw new Error(`MCP server ${path.relative(REPO, MCP_SERVER)} does not exist (not implemented yet)`)
  socket ??= path.join(home, `cc-${sessionId.slice(0, 8)}.sock`)
  claude ??= makeFakeClaude()
  const fakeHome = path.join(home, 'userhome')
  fs.mkdirSync(fakeHome, { recursive: true })
  const childEnv = {
    HOME: fakeHome, USERPROFILE: fakeHome,
    MESH_HOME: home,
    CLAUDE_CODE_SESSION_ID: sessionId,
    CLAUDE_CODE_MESSAGING_SOCKET: socket,
    MESH_CLAUDE_BIN: claude.bin,
    MESH_HAIKU_FALLBACK: '1',
    MESH_LEGACY_SEND_TOOLS: '1',
    MESH_POLL_WAIT_S: String(pollWaitS),
    ...(hubUrls ? { MESH_HUB_URLS: Array.isArray(hubUrls) ? hubUrls.join(',') : hubUrls } : {}),
    ...(session ? { MESH_SESSION: session } : {}),
    ...(renotifyMs ? { MESH_RENOTIFY_MS: String(renotifyMs) } : {}),
    ...env,
  }
  const transport = new StdioClientTransport({ command: process.execPath, args: [MCP_SERVER], env: childEnv, stderr: 'pipe' })
  let stderr = ''
  transport.stderr?.on('data', d => { stderr += d })
  const client = new Client({ name: 'acceptance', version: '0.0.0' }, { capabilities: {} })
  const notifications = []
  client.fallbackNotificationHandler = async n => { notifications.push(n) }
  track(() => client.close().catch(() => {}).then(() => { try { process.kill(transport.pid, 'SIGKILL') } catch {} }))
  await client.connect(transport)
  const results = []   // every tool result text, to check nothing leaks into the session context
  const s = {
    client, transport, home, session, sessionId, socket, claude, notifications, results,
    get pid() { return transport.pid },
    stderr: () => stderr,
    async call(name, args = {}) {
      const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 120000 })
      const text = (r.content ?? []).map(c => c.text ?? '').join('\n')
      results.push(text)
      let json = null
      try { json = JSON.parse(text) } catch {}
      return { isError: !!r.isError, text, json, raw: r }
    },
    // Call a tool that must succeed and return a JSON object.
    async ok(name, args = {}) {
      const r = await s.call(name, args)
      assert.equal(r.isError, false, `${name} failed: ${r.text}`)
      assert.ok(r.json && typeof r.json === 'object', `${name} must return a JSON object as text, got: ${r.text}`)
      return r.json
    },
    async status(msgId) { return (await s.ok('mesh_status', { msg_id: msgId })).state },
    async close() { await client.close().catch(() => {}) },
    kill() { try { process.kill(transport.pid, 'SIGKILL') } catch {} },
  }
  return s
}

export async function peerList(sess) {
  const j = await sess.ok('mesh_peers', { verbose: true })
  assert.ok(Array.isArray(j.peers), `mesh_peers must return {peers: [...]}, got ${JSON.stringify(j)}`)
  return j.peers
}

// ---------------------------------------------------------------------------------------------
// Subprocesses (CLI / hub) with a sandboxed HOME.
// ---------------------------------------------------------------------------------------------
// Merge env over process.env; a PATH override replaces every case variant (Windows has `Path`).
export function mergeEnv(base, extra) {
  const out = { ...base }
  for (const k of Object.keys(extra)) for (const b of Object.keys(out)) if (b !== k && b.toUpperCase() === k.toUpperCase()) delete out[b]
  return { ...out, ...extra }
}

export function run(args, { env = {}, cwd = REPO, timeout = 30000, input } = {}) {
  const fakeHome = env.HOME ?? tmpDir('mesh-acc-cli-home-')
  return new Promise(resolve => {
    const child = spawn(process.execPath, args, {
      cwd, env: mergeEnv(process.env, { HOME: fakeHome, USERPROFILE: fakeHome, MESH_HOME: path.join(fakeHome, '.agent-mesh'), ...env }),
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    })
    let stdout = '', stderr = ''
    child.stdout.on('data', d => { stdout += d })
    child.stderr.on('data', d => { stderr += d })
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout)
    child.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr, home: fakeHome }) })
    child.stdin.end(input ?? '')
  })
}

export function spawnHubProcess(env) {
  const fakeHome = tmpDir('mesh-acc-hubproc-home-')
  const child = spawn(process.execPath, [MESHD], {
    cwd: REPO, env: mergeEnv(process.env, { HOME: fakeHome, USERPROFILE: fakeHome, MESH_HOME: path.join(fakeHome, '.agent-mesh'), ...env }),
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  })
  let out = ''
  child.stdout.on('data', d => { out += d })
  child.stderr.on('data', d => { out += d })
  const exited = new Promise(r => child.on('exit', code => r(code)))
  track(() => { try { child.kill('SIGKILL') } catch {} })
  return { child, output: () => out, exited, kill: () => { try { child.kill('SIGKILL') } catch {} } }
}

// Raw HTTP request that does NOT normalise the path (fetch would collapse `..`).
export function rawRequest(baseUrl, method, rawPath, { body, headers = {} } = {}) {
  const u = new URL(baseUrl)
  return new Promise((resolve, reject) => {
    const req = http.request({ host: u.hostname, port: u.port, method, path: rawPath, headers }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end(body)
  })
}

export const b64 = s => Buffer.from(s).toString('base64')
export const nonce = (p = 'n') => `${p}-${randomUUID().replace(/-/g, '').slice(0, 16)}`
export { randomUUID, os, path, fs }
