// End-to-end harness (docs/ACCEPTANCE.md "End-to-end suite", `npm run test:e2e`).
//
// One real hub (hub/meshd.js createHub, the same code `mesh hub` runs) on a free loopback port and a temp data dir, with the
// phone's passkey origin in front of it. Everything around the hub is the real client side:
//  - Claude Code sessions are the real `mcp/mesh-mcp.js` over stdio (the MCP SDK client), one process per fake session;
//  - the phone is the real HTTP API on the passkey origin (logged in with the test software authenticator, never a real credential)
//    and, in the browser tests, the real /chat page in a headless Edge / Chrome;
//  - the push service is a local HTTP server that decrypts what the hub sends (a fake sender with the real encryption);
//  - the agentd is the real `bin/mesh-agentd.js` with a stand-in `claude`.
// No real network, no live hub, no real credentials. Everything lives under one temp root that stop() removes.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { startHub } from '../helpers.js'
import { identityProxy, startSession, makeFakeClaude, mergeEnv, until as accUntil } from '../acceptance/helpers.js'
import { decryptPayload } from '../../hub/push.js'

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
export const sleep = ms => new Promise(r => setTimeout(r, ms))
export const until = accUntil
export const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'auto' } }

const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })

// ---- push service stand-in --------------------------------------------------------------------------------------------
function pushService() {
  const reqs = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => { reqs.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks) }); res.statusCode = 201; res.end() })
  })
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({
    reqs, url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise(r => { server.closeAllConnections(); server.close(() => r()) }),
  })))
}

export function phoneKeys() {
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys()
  return { priv: ecdh.getPrivateKey(), p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') }
}

// ---- the whole stack --------------------------------------------------------------------------------------------------
// opts.clock: a controllable hub clock (x.clock.t, x.advance(ms)); opts.config: extra hub config; opts.windowMs: push coalescing window
export async function startE2E({ clock = false, config = {}, windowMs = 20, hubOptions = {}, phoneSession = 'mobile', registerPhone = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-e2e-'))
  const closers = []
  const svc = await pushService()
  closers.push(() => svc.close())
  const clk = { t: Date.now() }
  const h = await startHub({
    nodes: NODES, dataDir: path.join(root, 'hub'), config,
    ...(clock ? { now: () => clk.t } : {}),
    hubOptions: { pushOptions: { allowInsecure: true }, notifyOptions: { windowMs }, ...hubOptions },
  })
  fs.mkdirSync(path.join(root, 'hub'), { recursive: true })
  const pcProxy = identityProxy(() => h.url, 'pc')
  const pcUrl = await pcProxy.listen()
  closers.push(() => pcProxy.close())

  // The page runs on a local URL, but the hub accepts a state-changing request only with Origin exactly https://phone.test: this hop
  // (browser -> here -> the bridge, which adds Host and the login cookie) sets that Origin like the tunnel would present it.
  const originProxy = { url: null }
  {
    const srv = http.createServer((req, res) => {
      const headers = { ...req.headers }
      if (headers.origin) headers.origin = 'https://phone.test'
      const up = http.request(new URL(req.url, h.phoneUrl), { method: req.method, headers }, r => { res.writeHead(r.statusCode, r.headers); r.pipe(res) })
      up.on('error', () => res.destroy())
      res.on('close', () => up.destroy())
      req.pipe(up)
    })
    await new Promise(r => srv.listen(0, '127.0.0.1', r))
    originProxy.url = `http://127.0.0.1:${srv.address().port}`
    closers.push(() => { srv.closeAllConnections?.(); return new Promise(r => srv.close(r)) })
  }

  const x = { root, hub: h, h, svc, clock: clk, advance: ms => { clk.t += ms }, pcUrl, phoneUrl: h.phoneUrl, sessions: [], keys: null }
  // the hub's passkey-origin listener (the phone bridge already listens on it): raw requests as the tunnel would send them, with no cookie
  // unless the caller passes one. Resolves { status, headers, text, json }.
  const remotePort = h.hub.remoteServer.address().port
  x.remote = {
    port: remotePort,
    request: (method, p, { body, cookie, headers = {}, origin = 'https://phone.test', host = 'phone.test' } = {}) => new Promise((resolve, reject) => {
      const data = body === undefined ? undefined : JSON.stringify(body)
      const hs = { host, ...headers }
      if (data !== undefined || method !== 'GET') hs['content-type'] = 'application/json'
      if (data !== undefined) hs['content-length'] = Buffer.byteLength(data)
      if (origin) hs.origin = origin
      if (cookie) hs.cookie = cookie
      const r = http.request({ host: '127.0.0.1', port: remotePort, method, path: p, headers: hs }, res => {
        const chunks = []
        res.on('data', c => chunks.push(c))
        res.on('end', () => { const text = Buffer.concat(chunks).toString(); let json = null; try { json = JSON.parse(text) } catch { /* not json */ } resolve({ status: res.statusCode, headers: res.headers, text, json }) })
      })
      r.on('error', reject)
      r.end(data)
    }),
  }
  x.dir = name => { const d = path.join(root, name); fs.mkdirSync(d, { recursive: true }); return d }

  // the phone over the real HTTP API on the passkey origin (cookie + Origin added by the bridge proxy)
  const phone = { session: phoneSession, headers: null, keys: phoneKeys() }
  phone.register = async (extra = {}) => {
    const r = await h.call('phone', 'POST', '/v1/register', { session: phoneSession, session_id: `web-phone-${phoneSession}`, chat: true, poll_wait_s: 0, ...extra })
    if (r.status !== 200) throw new Error(`phone register: ${r.status} ${JSON.stringify(r.body)}`)
    phone.headers = hdr(r.body)
    return r.body
  }
  const call = async (method, p, body, headers = phone.headers) => {
    const withSession = p.startsWith('/v1/chat/') && method === 'GET' && !/[?&]session=/.test(p) ? p + (p.includes('?') ? '&' : '?') + `session=${phoneSession}` : p
    const b = method !== 'GET' && body && typeof body === 'object' && p.startsWith('/v1/chat/') && body.session === undefined ? { session: phoneSession, ...body } : body
    return h.call('phone', method, withSession, b, headers)
  }
  phone.get = p => call('GET', p)
  phone.post = (p, body = {}) => call('POST', p, body)
  // subscribe a push endpoint on the stand-in service; the decrypted payloads come back through push.sent()
  phone.subscribe = async (id = 'one') => {
    const r = await phone.post('/v1/chat/push/subscribe', { subscription: { endpoint: `${svc.url}/push/${id}`, keys: { p256dh: phone.keys.p256dh, auth: phone.keys.auth } } })
    if (r.status !== 200) throw new Error(`subscribe: ${r.status} ${JSON.stringify(r.body)}`)
    return r
  }
  x.phone = phone
  x.push = {
    // every push the hub delivered so far, decrypted (oldest first)
    all: () => svc.reqs.map(r => JSON.parse(decryptPayload(r.body, phone.keys.priv, phone.keys.p256dh, phone.keys.auth).toString())),
    count: () => svc.reqs.length,
    async waitFor(n, ms = 4000) { await until(() => svc.reqs.length >= n, `${n} push request(s) (got ${svc.reqs.length})`, ms, 15); return x.push.all() },
    // asserts that nothing more arrives within `ms` after `n` pushes
    async quiet(n, ms = 300) { await sleep(ms); if (svc.reqs.length !== n) throw new Error(`expected ${n} push request(s), got ${svc.reqs.length}: ${JSON.stringify(x.push.all().slice(n))}`) },
  }
  if (registerPhone) await phone.register()

  // a Claude Code session: the real MCP server on stdio, talking to the hub as node `pc`
  // opts.cwd: the session's working directory, hence its project (the MCP server derives it from its cwd; no git root above a temp dir =
  // the dir itself). Default: this repo, so sessions share one project.
  x.session = async (name, { sessionId = crypto.randomUUID(), env = {}, node = 'pc', cwd } = {}) => {
    if (node !== 'pc') throw new Error('only node pc has a proxy in this harness')
    const home = x.dir(`home-${name}-${sessionId.slice(0, 6)}`)
    const prev = process.cwd()
    if (cwd) process.chdir(cwd)                                   // the child inherits it at spawn
    let s
    try {
      s = await startSession({ hubUrls: pcUrl, home, session: name, sessionId, env: { MESH_RENOTIFY_MS: '600000', ...env } })
      x.sessions.push(s)                                          // from here x.stop() kills it, also when the first call throws
      await s.ok('mesh_peers', {})                                // the first tool call registers the session
    } finally { if (cwd) process.chdir(prev) }
    s.address = `pc/${name}`
    return s
  }
  // a session's own HTTP credentials (for the calls only the transcript tailer makes, e.g. /v1/activity)
  x.rawSession = async (name, extra = {}) => {
    const r = await h.call('pc', 'POST', '/v1/register', { session: name, session_id: `sid-pc-${name}`, ...extra })
    if (r.status !== 200) throw new Error(`register ${name}: ${r.status} ${JSON.stringify(r.body)}`)
    return { headers: hdr(r.body), call: (method, p, body) => h.call('pc', method, p, body, hdr(r.body)), body: r.body }
  }

  // headless browser on the phone origin (Edge / Chrome found on this machine; playwright-core drives it)
  x.openPage = async ({ viewport = { width: 390, height: 844 }, hash = '', origin = originProxy.url, serviceWorkers = 'allow' } = {}) => {
    const browser = await sharedBrowser()
    const context = await browser.newContext({ viewport, serviceWorkers, acceptDownloads: false })
    closers.push(() => context.close().catch(() => {}))
    const page = await context.newPage()
    page.setDefaultTimeout(8000)
    const errors = []
    page.on('pageerror', e => errors.push(String(e.stack || e)))
    page.errors = errors
    page.context_ = context
    await page.goto(`${origin}/chat${hash}`)
    return page
  }

  // the real agentd daemon (bin/mesh-agentd.js run) on node `pc` with a stand-in claude; see startAgentd below
  x.startAgentd = opts => startAgentd(x, opts)

  x.stop = async () => {
    for (const s of x.sessions.splice(0)) { await s.close().catch(() => {}); s.kill() }
    for (const c of closers.splice(0).reverse()) { try { await c() } catch { /* already gone */ } }
    await h.stop().catch(() => {})
    await sleep(100)
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch { /* a handle still open on Windows: the OS temp cleaner takes it */ }
  }
  return x
}

// ---- browser ----------------------------------------------------------------------------------------------------------
const BROWSER_CANDIDATES = [
  process.env.E2E_BROWSER,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge',
].filter(Boolean)
export function findBrowser() { return BROWSER_CANDIDATES.find(p => { try { return fs.statSync(p).isFile() } catch { return false } }) ?? null }
let browserP = null
export function sharedBrowser() {
  browserP ??= (async () => {
    const exe = findBrowser()
    if (!exe) throw new Error('no Edge / Chrome / Chromium found: install one or set E2E_BROWSER=<path to the executable>')
    const { chromium } = await import('playwright-core')
    return chromium.launch({ executablePath: exe, headless: true, args: ['--no-first-run', '--no-default-browser-check', '--disable-extensions'] })
  })()
  return browserP
}
export async function closeBrowser() { if (browserP) { const b = await browserP.catch(() => null); browserP = null; await b?.close().catch(() => {}) } }

// ---- agentd -----------------------------------------------------------------------------------------------------------
// A stand-in `claude -p`: logs every call (argv, cwd, stdin) and answers with the JSON of --output-format json. A prompt containing
// SLOW lasts 60 s (until the agentd kills it), anything else answers at once with `echo: <prompt>`.
export function standInClaude(dir) {
  const log = path.join(dir, 'claude-calls.jsonl')
  const script = path.join(dir, 'stand-in-claude.cjs')
  fs.writeFileSync(script, `
const fs = require('node:fs')
const args = process.argv.slice(2)
let input = ''
process.stdin.on('data', d => { input += d }).on('end', () => {
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, cwd: process.cwd(), input, pid: process.pid }) + '\\n')
  const sid = args[args.indexOf('--session-id') + 1] || args[args.indexOf('--resume') + 1]
  const done = () => console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'echo: ' + input.trim(), session_id: sid }))
  if (input.includes('SLOW')) setTimeout(done, 60000); else done()
})
`)
  return { script, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : []) }
}

// Start `node bin/mesh-agentd.js run` as a child of the test: HOME and MESH_HOME in the temp root, the hub through the pc proxy, a
// config with one project directory and the stand-in claude, headless mode. Returns { dirs, claude, config, stop(), log() }.
// presets: true lists every project as a preset directory (config dirs, label 'preset <name>'), so the picker has a Presets group.
export async function startAgentd(x, { projects = ['alpha', 'beta', 'gamma', 'delta'], presets = false } = {}) {
  const base = x.dir('agentd')
  const home = path.join(base, 'home')
  const meshHome = path.join(home, '.agent-mesh')
  fs.mkdirSync(meshHome, { recursive: true })
  const work = path.join(base, 'work')
  const dirs = Object.fromEntries(projects.map(p => { const d = path.join(work, p); fs.mkdirSync(d, { recursive: true }); return [p, fs.realpathSync.native(d)] }))
  const claude = standInClaude(base)
  const config = { roots: [fs.realpathSync.native(work)], dirs: [], mode: 'headless', permission_mode: 'bypassPermissions', claude_bin: claude.script, max_sessions: 10 }
  if (presets) config.dirs = projects.map(p => ({ path: dirs[p], label: 'preset ' + p }))
  fs.writeFileSync(path.join(meshHome, 'agentd.json'), JSON.stringify(config))
  const child = spawn(process.execPath, [path.join(REPO, 'bin', 'mesh-agentd.js'), 'run'], {
    cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    env: mergeEnv(process.env, { HOME: home, USERPROFILE: home, MESH_HOME: meshHome, MESH_HUB_URLS: x.pcUrl, CLAUDE_CODE_SESSION_ID: '', MESH_AGENTD_RUN: '' }),
  })
  let out = ''
  child.stdout.on('data', d => { out += d })
  child.stderr.on('data', d => { out += d })
  const a = {
    dirs, claude, home, meshHome, log: () => out,
    async stop() { if (child.exitCode === null) { child.kill(); await Promise.race([new Promise(r => child.once('exit', r)), sleep(3000)]); if (child.exitCode === null) child.kill('SIGKILL') } },
  }
  x.sessions.push({ close: () => a.stop(), kill: () => { try { child.kill('SIGKILL') } catch { /* gone */ } } })
  await until(() => /registered as/.test(out), `the agentd to register (log: ${out.slice(-300)})`, 15000, 100)
  return a
}

export { makeFakeClaude }
