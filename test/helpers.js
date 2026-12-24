// Test helpers: a hub on 127.0.0.1 with a stubbed identity resolver.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { createHub, normalizeConfig } from '../hub/meshd.js'
import { createAuthenticator } from './software-authenticator.js'

export function tmpDir(prefix = 'mesh-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

export const quiet = () => {}

// Stub identity: the `x-test-node` / `x-test-user` headers pick who the caller "is". Callers without
// the header (the channel process) are `pc`. `x-test-node: stranger` is not on the allowlist,
// `x-test-node: none` is not a tailnet address at all (resolver returns null).
export function stubIdentify({ req }) {
  const node = req.headers['x-test-node'] ?? 'pc'
  if (node === 'none') return null
  return { node, user: req.headers['x-test-user'] ?? `${node}@example.com` }
}

export const DEFAULT_NODES = {
  pc: { trust: 'ask-human' },
  mac: { trust: 'auto' },
  pi: { trust: 'read-only' },
}

// The phone UI exists only on the public passkey origin (the loopback "remote" listener). A hub that has a node
// called `phone` therefore also gets that listener, one enrolled software passkey, a logged-in session, and a
// small local proxy (`phoneUrl`) that adds the Host / Origin / cookie a browser would send. `call()` sends the
// phone-only routes (/v1/chat/*, the chat registration) through it when the caller is the phone node.
const PHONE_HOST = 'phone.test'
const PHONE_ORIGIN = `https://${PHONE_HOST}`
const phoneOnlyRoute = (p, body) => p.startsWith('/v1/chat/') || (p === '/v1/register' && body?.chat === true)

function rawRequest(port, method, p, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body)
    const hs = { host: PHONE_HOST, origin: PHONE_ORIGIN, ...headers }
    if (data !== undefined || method !== 'GET') hs['content-type'] = 'application/json'
    if (data !== undefined) hs['content-length'] = Buffer.byteLength(data)
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: hs }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => { const text = Buffer.concat(chunks).toString(); let json = null; try { json = JSON.parse(text) } catch { /* not json */ } resolve({ status: res.statusCode, headers: res.headers, json }) })
    })
    r.on('error', reject)
    r.end(data)
  })
}

// The ports fetch refuses ("bad port") that a listen on port 0 can return (Windows can be set to hand out low ones).
export const FETCH_BLOCKED_PORTS = new Set([1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080])
export async function listenFetchable(server) {
  for (;;) {
    await new Promise(r => server.listen(0, '127.0.0.1', r))
    if (!FETCH_BLOCKED_PORTS.has(server.address().port)) return
    await new Promise(r => server.close(r))
  }
}

async function phoneBridge(hub, tailnetCall) {
  const remote = await hub.listenRemote('127.0.0.1', 0)
  const auth = createAuthenticator()
  const code = (await tailnetCall('phone', 'POST', '/v1/remote/enroll-code', {})).body.code
  const o = await rawRequest(remote.port, 'POST', '/chat/enroll/options', { body: { code } })
  const reg = auth.create({ challenge: o.json.options.challenge, origin: PHONE_ORIGIN, rpId: PHONE_HOST })
  await rawRequest(remote.port, 'POST', '/chat/enroll/verify', { body: { code, challenge_id: o.json.challenge_id, name: 'test phone', response: reg.response } })
  const lo = await rawRequest(remote.port, 'POST', '/chat/login/options', { body: {} })
  const a = auth.get({ challenge: lo.json.options.challenge, origin: PHONE_ORIGIN, rpId: PHONE_HOST })
  const lv = await rawRequest(remote.port, 'POST', '/chat/login/verify', { body: { challenge_id: lo.json.challenge_id, response: { id: a.id, ...a.response } } })
  const cookie = [].concat(lv.headers['set-cookie'])[0].split(';')[0]
  // proxy: everything is forwarded with the browser headers added (streams included)
  const proxy = http.createServer((req, res) => {
    const headers = { ...req.headers, host: PHONE_HOST, cookie }
    delete headers['x-test-node']
    if (req.method !== 'GET' && req.method !== 'HEAD' && !headers.origin) headers.origin = PHONE_ORIGIN      // a test can send a foreign one
    const up = http.request({ host: '127.0.0.1', port: remote.port, method: req.method, path: req.url, headers }, r => { res.writeHead(r.statusCode, r.headers); r.pipe(res) })
    up.on('error', () => res.destroy())
    res.on('close', () => up.destroy())
    req.pipe(up)
  })
  await listenFetchable(proxy)
  return { url: `http://127.0.0.1:${proxy.address().port}`, close: () => { proxy.closeAllConnections?.(); return new Promise(r => proxy.close(r)) } }
}

export async function startHub({ nodes = DEFAULT_NODES, dataDir = tmpDir(), now, ttl_seconds, identify = stubIdentify, port = 0, config: extraConfig = {}, hubOptions = {} } = {}) {
  const withPhone = !!nodes.phone && extraConfig.remote_host === undefined
  if (withPhone) extraConfig = { ...extraConfig, remote_host: PHONE_HOST, remote_phone_node: 'phone', remote_enroll_nodes: ['phone'] }
  let config = normalizeConfig({ nodes, ttl_seconds, ...extraConfig })
  let hub, addr
  for (;;) {
    hub = createHub({ getConfig: () => config, dataDir, identify, now, logger: quiet, ...hubOptions })
    addr = await hub.listen('127.0.0.1', port)
    if (port || !FETCH_BLOCKED_PORTS.has(addr.port)) break
    await hub.close()
  }
  const url = `http://127.0.0.1:${addr.port}`
  const tailnetCall = async (node, method, p, body, extraHeaders = {}) => {
    const headers = { 'x-test-node': node, ...extraHeaders }
    if (body !== undefined || method !== 'GET') headers['content-type'] = 'application/json'
    const res = await fetch(url + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    return { status: res.status, body: await res.json().catch(() => null) }
  }
  const bridge = withPhone ? await phoneBridge(hub, tailnetCall) : null
  const h = {
    hub, url, dataDir,
    // the phone's origin (passkey session already logged in); only with a node called "phone"
    phoneUrl: bridge?.url,
    setConfig(raw) { config = normalizeConfig({ ...extraConfig, ...raw }) },
    // Call the hub as a given node. Returns { status, body }. The phone node's phone-only routes go over the phone origin.
    async call(node, method, p, body, extraHeaders = {}) {
      if (bridge && node === 'phone' && phoneOnlyRoute(p, body)) {
        const headers = { ...extraHeaders }
        if (body !== undefined || method !== 'GET') headers['content-type'] = 'application/json'
        const res = await fetch(bridge.url + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
        return { status: res.status, body: await res.json().catch(() => null) }
      }
      return tailnetCall(node, method, p, body, extraHeaders)
    },
    async stop() { await bridge?.close(); return hub.close() },
  }
  return h
}
