// A phone-started session with attachments: upload -> POST /v1/agentd/start { files } -> the agentd downloads them while it
// holds the request -> the prompt names the saved paths. Real hub, passkey session, real lib/agentd.js; only claude is a fake.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { startHub, tmpDir } from './helpers.js'
import { createAuthenticator } from './software-authenticator.js'
import { createAgent, pruneRecords } from '../lib/agentd.js'

const HOST = 'remote.test', ORIGIN = `https://${HOST}`
const NODES = { 'my-phone': { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'auto' } }
const CONFIG = { remote_host: HOST, remote_phone_node: 'my-phone', remote_enroll_nodes: ['my-phone'] }
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(100, 7)])
const DOC = Buffer.from('plain notes')

async function setup({ ttlMs } = {}) {
  let clock = Date.now()
  const h = await startHub({ nodes: NODES, config: CONFIG, now: () => clock, hubOptions: { pushOptions: { allowInsecure: true }, controlOptions: ttlMs ? { ttlMs } : {} } })
  const addr = await h.hub.listenRemote('127.0.0.1', 0)
  const rq = (method, p, { body, cookie, origin = ORIGIN, extra } = {}) => new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body)
    const hs = { host: HOST, ...extra }
    if (data !== undefined || method !== 'GET') hs['content-type'] = 'application/json'
    if (data !== undefined) hs['content-length'] = Buffer.byteLength(data)
    if (origin) hs.origin = origin
    if (cookie) hs.cookie = cookie
    const r = http.request({ host: '127.0.0.1', port: addr.port, method, path: p, headers: hs }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => { const text = Buffer.concat(chunks).toString(); let json = null; try { json = JSON.parse(text) } catch { /* not json */ } resolve({ status: res.statusCode, headers: res.headers, text, body: json }) })
    })
    r.on('error', reject)
    r.end(data)
  })
  // phone: enroll a passkey with a code from the tailnet side, log in, keep the cookie
  const auth = createAuthenticator()
  const code = (await h.call('my-phone', 'POST', '/v1/remote/enroll-code', {})).body.code
  const o = await rq('POST', '/chat/enroll/options', { body: { code } })
  const reg = auth.create({ challenge: o.body.options.challenge, origin: ORIGIN, rpId: HOST })
  assert.equal((await rq('POST', '/chat/enroll/verify', { body: { code, challenge_id: o.body.challenge_id, name: 'test phone', response: reg.response } })).status, 200)
  const lo = await rq('POST', '/chat/login/options', { body: {} })
  const a = auth.get({ challenge: lo.body.options.challenge, origin: ORIGIN, rpId: HOST })
  const lv = await rq('POST', '/chat/login/verify', { body: { challenge_id: lo.body.challenge_id, response: { id: a.id, ...a.response } } })
  assert.equal(lv.status, 200)
  const cookie = [].concat(lv.headers['set-cookie'])[0].split(';')[0]
  const phone = (method, p, body, extra) => rq(method, p, { body, cookie, extra })

  // an agentd on a node: registers as <node>/agentd, then polls / answers like bin/mesh-agentd.js
  async function agentd(node) {
    const reg = await h.call(node, 'POST', '/v1/register', { session: 'agentd', session_id: `agentd-${node}`, poll_wait_s: 25 })
    assert.equal(reg.status, 200, JSON.stringify(reg.body))
    const hd = { 'x-mesh-token': reg.body.token, 'x-mesh-session-id': `agentd-${node}` }
    return {
      token: reg.body.token, headers: hd,
      poll: (wait = 0) => h.call(node, 'GET', `/v1/control/poll?session=agentd&wait=${wait}`, undefined, hd),
      answer: (id, body) => h.call(node, 'POST', '/v1/control/result', { session: 'agentd', id, ...body }, hd),
    }
  }
  // a fresh passkey assertion for the session (what the page's stepUp() does)
  async function reauth() {
    const o = await rq('POST', '/chat/reauth', { body: {}, cookie })
    const g = auth.get({ challenge: o.body.options.challenge, origin: ORIGIN, rpId: HOST })
    return rq('POST', '/chat/reauth', { body: { challenge_id: o.body.challenge_id, response: { id: g.id, ...g.response } }, cookie })
  }
  const audit = () => h.hub.audit.list(100).reverse()     // oldest first
  h.fetchFile = async (node, headers, id, n, target) => {
    const res = await fetch(`${h.url}/v1/control/file?session=agentd&id=${id}&n=${n}`, { headers: { 'x-test-node': node, ...headers } })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    fs.writeFileSync(target, Buffer.from(await res.arrayBuffer()))
    return { size: fs.statSync(target).size }
  }
  return { port: async () => addr.port, h, rq, phone, agentd, cookie, reauth, audit, advance: ms => { clock += ms }, stop: () => h.stop() }
}


async function rig() {
  const x = await setup()
  try { return await rigOn(x) } catch (e) { await x.stop(); throw e }
}
async function rigOn(x) {
  const d = await x.agentd('pc')
  await d.poll(0)
  const reg = await x.phone('POST', '/v1/register', { session: 'mobile', session_id: 'sid-mobile', chat: true, poll_wait_s: 0 })
  assert.equal(reg.status, 200, reg.text)
  const upload = async (name, data) => {
    const port = await x.port()
    return new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port, method: 'POST', path: `/v1/upload?session=mobile&name=${encodeURIComponent(name)}`, headers: { host: HOST, origin: ORIGIN, cookie: x.cookie, 'content-type': 'application/octet-stream', 'content-length': data.length, 'x-mesh-token': reg.body.token, 'x-mesh-session-id': 'sid-mobile' } }, res => {
        let t = ''; res.on('data', c => { t += c }); res.on('end', () => { const b = JSON.parse(t); assert.equal(res.statusCode, 200, t); resolve({ name, blob: b.blob }) })
      })
      r.on('error', reject); r.end(data)
    })
  }
  const next = async () => {
    for (const end = Date.now() + 3000; Date.now() < end;) {
      const r = (await d.poll(0)).body.requests
      if (r.length) return r[0]
      await new Promise(s => setTimeout(s, 20))
    }
    throw new Error('no request')
  }
  const meshDir = tmpDir('start-files-'), dir = fs.realpathSync(tmpDir('start-files-work-'))
  const runs = []
  const spawnImpl = (command, args) => { const run = { args, stdin: '' }; runs.push(run); return { on() {}, once() {}, unref() {}, pid: 999999, stdin: { on() {}, end(t) { run.stdin = t } }, stdout: { on() {} }, stderr: { on() {} } } }
  const cfg = { dirs: [], roots: ['*'], problems: [], max_sessions: 5, claude_bin: 'claude', mode: 'headless', permission_mode: 'default' }
  const gate = { wait: null }
  const get = (id, n, target) => x.h.fetchFile('pc', d.headers, id, n, target)
  const agent = createAgent({ home: path.join(meshDir, 'agentd'), loadConfigImpl: () => cfg, spawnImpl, env: {}, registryDir: path.join(meshDir, 'none'), fetchFile: async ({ id, n, target }) => { await gate.wait; return get(id, n, target) } })
  const blobs = () => fs.readdirSync(path.join(x.h.dataDir, 'blobs'))
  return { x, d, upload, next, agent, runs, dir, meshDir, blobs, get, cfg, gate, mobile: { 'x-mesh-token': reg.body.token, 'x-mesh-session-id': 'sid-mobile' } }
}

test('start with attachments: the files are on the machine before claude runs, the prompt names them, the hub drops its copy', async () => {
  const g = await rig()
  try {
    const files = [await g.upload('shot.png', PNG), await g.upload('../notes.txt', DOC)]
    const call = g.x.phone('POST', '/v1/agentd/start', { node: 'pc', dir: g.dir, prompt: 'look at this', files })
    const req = await g.next()
    assert.equal(req.action, 'start_files')
    assert.equal(JSON.stringify(req.params).includes(files[0].blob), false, 'the agentd never sees the upload id')
    const out = await g.agent.handle(req.action, req.params, { deadline: Date.now() + req.expires_in_ms, request: req.id })
    assert.equal(out.ok, true, JSON.stringify(out))
    await g.d.answer(req.id, out)
    assert.equal((await call).status, 200)
    const inbox = path.join(g.meshDir, 'inbox', `start-${out.result.id}`)
    const lines = g.runs[0].stdin.split('\n')
    assert.equal(lines[0], 'look at this')
    assert.equal(lines[3], `[image1] ${path.join(inbox, 'shot.png')}`)
    assert.match(lines[4], /^\[file1\] /)
    const saved = lines[4].slice('[file1] '.length)
    assert.equal(path.dirname(saved), inbox, 'a hostile name stays in the folder')
    assert.ok(fs.readFileSync(path.join(inbox, 'shot.png')).equals(PNG))
    assert.ok(fs.readFileSync(saved).equals(DOC))
    assert.equal(g.runs[0].args[g.runs[0].args.indexOf('--add-dir') + 1], inbox, 'readable outside the working directory')
    assert.deepEqual(g.blobs(), [])
    await assert.rejects(g.get(req.id, 0, path.join(g.meshDir, 'late')), /404/, 'nothing to fetch once the start is settled')
  } finally { await g.x.stop() }
})

test('attachments alone are enough for a headless session', async () => {
  const g = await rig()
  try {
    const call = g.x.phone('POST', '/v1/agentd/start', { node: 'pc', dir: g.dir, files: [await g.upload('shot.png', PNG)] })
    const req = await g.next()
    const out = await g.agent.handle(req.action, req.params, { deadline: Date.now() + 55_000, request: req.id })
    assert.equal(out.ok, true, JSON.stringify(out))
    assert.match(g.runs[0].stdin, /^Attached files, saved on this machine:\n\[image1\] /)
    await g.d.answer(req.id, out)
    assert.equal((await call).status, 200)
  } finally { await g.x.stop() }
})

test('a download that fails starts nothing and leaves no folder; the uploads stay for another try', async () => {
  const g = await rig()
  try {
    const files = [await g.upload('shot.png', PNG)]
    const call = g.x.phone('POST', '/v1/agentd/start', { node: 'pc', dir: g.dir, prompt: 'x', files })
    const req = await g.next()
    const out = await g.agent.handle(req.action, { ...req.params, files: [...req.params.files, { name: 'missing', size: 3 }] }, { deadline: Date.now() + 55_000, request: req.id })
    assert.equal(out.code, 'files_failed')
    assert.equal(g.runs.length, 0)
    assert.deepEqual(fs.readdirSync(path.join(g.meshDir, 'inbox')), [])
    await g.d.answer(req.id, out)
    assert.equal((await call).status, 422)
    const again = g.x.phone('POST', '/v1/agentd/start', { node: 'pc', dir: g.dir, prompt: 'x', files })
    const r2 = await g.next()
    await g.d.answer(r2.id, { ok: false, code: 'bad_action', message: 'unknown action' })
    const old = await again
    assert.equal(old.body.error, 'agentd_outdated', 'an old agentd refuses instead of dropping the files')
  } finally { await g.x.stop() }
})

test('only unused uploads of this phone, each once; another machine cannot fetch them', async () => {
  const g = await rig()
  try {
    const f = await g.upload('shot.png', PNG)
    for (const files of [[{ name: 'a', blob: 'f'.repeat(32) }], [f, f], [{ blob: f.blob }], 'x', Array(11).fill(f)]) {
      const r = await g.x.phone('POST', '/v1/agentd/start', { node: 'pc', dir: g.dir, prompt: 'x', files })
      assert.equal(r.status, 400, JSON.stringify(files))
      assert.equal(r.body.error, 'bad_files')
    }
    const call = g.x.phone('POST', '/v1/agentd/start', { node: 'pc', dir: g.dir, prompt: 'x', files: [f] })
    const req = await g.next()
    const mac = await g.x.agentd('mac')
    await assert.rejects(g.x.h.fetchFile('mac', mac.headers, req.id, 0, path.join(g.meshDir, 'stolen')), /404/)
    await g.d.answer(req.id, { ok: false, code: 'failed', message: 'no' })
    await call
  } finally { await g.x.stop() }
})

test('a start that is still downloading counts towards max_sessions; a blob a message claimed meanwhile stays', async () => {
  const g = await rig()
  try {
    g.cfg.max_sessions = 1
    const f = await g.upload('shot.png', PNG)
    let open
    g.gate.wait = new Promise(r => { open = r })
    const call = g.x.phone('POST', '/v1/agentd/start', { node: 'pc', dir: g.dir, prompt: 'x', files: [f] })
    const req = await g.next()
    const ctx = { deadline: Date.now() + 55_000, request: req.id }
    const first = g.agent.handle(req.action, req.params, ctx)
    assert.equal((await g.agent.handle(req.action, req.params, ctx)).code, 'too_many_sessions')
    open()
    const out = await first
    assert.equal(out.ok, true, JSON.stringify(out))
    assert.equal(g.runs.length, 1)
    assert.equal((await g.x.h.call('pc', 'POST', '/v1/register', { session: 'dev', session_id: 'sid-dev' })).status, 200)
    const sent = await g.x.phone('POST', '/v1/send', { to: 'pc/dev', text: 'same file', files: [f], from_session: 'mobile' }, g.mobile)
    assert.equal(sent.status, 200, sent.text)
    await g.d.answer(req.id, out)
    assert.equal((await call).status, 200)
    assert.deepEqual(g.blobs(), [f.blob])
  } finally { await g.x.stop() }
})

test('too little time left starts nothing; old attachment folders go once no session record names them', async () => {
  const g = await rig()
  try {
    const call = g.x.phone('POST', '/v1/agentd/start', { node: 'pc', dir: g.dir, prompt: 'x', files: [await g.upload('shot.png', PNG)] })
    const req = await g.next()
    const late = await g.agent.handle(req.action, req.params, { deadline: Date.now() + 5000, request: req.id })
    assert.equal(late.code, 'files_failed')
    assert.equal(g.runs.length, 0)
    const out = await g.agent.handle(req.action, req.params, { deadline: Date.now() + 55_000, request: req.id })
    await g.d.answer(req.id, out)
    await call
    const home = path.join(g.meshDir, 'agentd'), inbox = path.join(g.meshDir, 'inbox')
    const old = path.join(inbox, 'start-0123456789abcdef')
    fs.mkdirSync(old)
    const past = new Date(Date.now() - 400 * 86400_000)
    fs.utimesSync(old, past, past)
    fs.utimesSync(path.join(inbox, `start-${out.result.id}`), past, past)
    pruneRecords(home)
    assert.deepEqual(fs.readdirSync(inbox), [`start-${out.result.id}`], 'the one a record names stays')
  } finally { await g.x.stop() }
})
