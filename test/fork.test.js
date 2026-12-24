// agentd "fork" action (branch a session into a new headless one with claude --fork-session) and its hub route.
// A stand-in `claude` for the -p runs, like test/send-modes.test.js. No real claude, no network.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { tmpDir, startHub } from './helpers.js'
import { createAuthenticator } from './software-authenticator.js'
import { createAgent, TITLE_PREFIX } from '../lib/agentd.js'
import { ACTIONS } from '../hub/control.js'

const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until(fn, what = 'condition', ms = 8000) {
  const end = Date.now() + ms
  for (;;) {
    let v
    try { v = await fn() } catch { v = false }
    if (v) return v
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`)
    await sleep(50)
  }
}

// ---- the agentd side: fake spawn, fake claude --------------------------------------------------------------

function layout() {
  const root = fs.realpathSync.native(tmpDir('fork-'))
  const allowed = path.join(root, 'allowed')
  fs.mkdirSync(allowed, { recursive: true })
  return { root, allowed }
}

// A stand-in `claude` for -p runs: logs argv / stdin, answers with the JSON of --output-format json.
// SLOW = lasts 60 s (until killed); CRASH = exits 2 without an answer.
function fakeClaude() {
  const root = tmpDir('fork-fake-')
  const log = path.join(root, 'claude-calls.jsonl')
  const script = path.join(root, 'fake-claude.cjs')
  fs.writeFileSync(script, `
const fs = require('node:fs')
const args = process.argv.slice(2)
let input = ''
process.stdin.on('data', d => { input += d }).on('end', () => {
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, input, cwd: process.cwd(), pid: process.pid }) + '\\n')
  const sid = args[args.indexOf('--session-id') + 1] || args[args.indexOf('--resume') + 1]
  const done = () => {
    if (input.includes('CRASH')) process.exit(2)
    console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'echo: ' + input.trim(), session_id: sid }))
  }
  if (input.includes('SLOW')) setTimeout(done, 60000); else done()
})
`)
  return { script, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : []) }
}

function realAgent(L, { cfg: over = {}, extra = {}, env = {} } = {}) {
  const fc = fakeClaude()
  const meshHome = tmpDir('fork-meshhome-')
  const home = path.join(meshHome, 'agentd')
  const cfg = { dirs: [{ path: L.allowed, label: 'a' }], problems: [], max_sessions: 5, claude_bin: fc.script, terminal: 'auto', mode: 'headless', permission_mode: 'bypassPermissions', ...over }
  const registryDir = path.join(meshHome, 'registry')
  fs.mkdirSync(registryDir)
  const agent = createAgent({ home, loadConfigImpl: () => cfg, env: { ...process.env, ...env }, registryDir, stopGraceMs: 3000, ...extra })
  return { agent, fc, home, cfg, registryDir }
}

const statusOf = async (agent, id) => (await agent.handle('list_sessions')).result.sessions.find(s => s.id === id)
const specOf = (home, id) => JSON.parse(fs.readFileSync(path.join(home, 'sessions', `${id}.json`), 'utf8'))
const stateOf = (home, id) => JSON.parse(fs.readFileSync(path.join(home, 'sessions', `${id}.state.json`), 'utf8'))
const fileOf = (home, id, ext) => path.join(home, 'sessions', `${id}${ext}`)

async function idleSession(x, params) {
  const r = (await x.agent.handle('start', params)).result
  await until(async () => (await statusOf(x.agent, r.id)).status === 'idle', 'idle')
  return r
}

const SETTINGS = { model: 'opus', effort: 'high', permission_mode: 'plan', allowed_tools: ['Read', 'Bash(npm test)'] }

test('fork: the first run resumes the source with --fork-session and the new uuid; later runs resume the new uuid', async () => {
  const L = layout()
  const x = realAgent(L, { cfg: { dirs: [{ path: L.allowed, label: 'a', ...SETTINGS }] } })
  try {
    const src = await idleSession(x, { dir: L.allowed, prompt: 'source talk', name: 'Source Name' })
    x.cfg.permission_mode = 'default'
    const f = await x.agent.handle('fork', { id: src.id, text: 'branch here' })
    assert.equal(f.ok, true, JSON.stringify(f))
    assert.deepEqual(f.result, {
      id: f.result.id, dir: L.allowed, name: null, title: `${TITLE_PREFIX}Branch of Source Name`,
      mode: 'headless', claude_session: f.result.claude_session, status: 'running', fork_of: src.id,
    })
    await until(async () => (await statusOf(x.agent, f.result.id)).runs === 1, 'the fork\'s first run')
    const first = x.fc.calls().find(c => c.input === 'branch here')
    assert.deepEqual(first.args, [
      '-p', '--output-format', 'json', '--resume', src.claude_session, '--fork-session', '--session-id', f.result.claude_session,
      '--name', `${TITLE_PREFIX}Branch of Source Name`, '--model', 'opus', '--effort', 'high', '--permission-mode', 'plan', '--allowedTools', 'Read,Bash(npm test)',
    ])
    assert.equal(fs.realpathSync.native(first.cwd), L.allowed)
    assert.equal(first.args.includes(src.claude_session), true, 'the fork reads the source conversation')

    const s = await x.agent.handle('send', { id: f.result.id, text: 'second branch turn' })
    assert.equal(s.ok, true, JSON.stringify(s))
    await until(async () => (await statusOf(x.agent, f.result.id)).runs === 2, 'the fork\'s second run')
    const second = x.fc.calls().find(c => c.input === 'second branch turn')
    assert.deepEqual(second.args.slice(0, 5), ['-p', '--output-format', 'json', '--resume', f.result.claude_session])
    assert.equal(second.args.includes('--fork-session'), false)
    assert.equal(second.args.includes('--session-id'), false)
    assert.equal(second.args.includes(src.claude_session), false, 'later runs never touch the source conversation')
    await until(async () => (await statusOf(x.agent, f.result.id)).status === 'idle', 'the fork idle')
  } finally { await x.agent.shutdown() }
})

test('fork: the source spec and state files are byte-identical before and after', async () => {
  const L = layout()
  const x = realAgent(L)
  try {
    const src = await idleSession(x, { dir: L.allowed, prompt: 'keep this' })
    const specBefore = fs.readFileSync(fileOf(x.home, src.id, '.json'))
    const stateBefore = fs.readFileSync(fileOf(x.home, src.id, '.state.json'))
    const f = await x.agent.handle('fork', { id: src.id, text: 'branch' })
    assert.equal(f.ok, true, JSON.stringify(f))
    await until(async () => (await statusOf(x.agent, f.result.id)).status === 'idle', 'the fork idle')
    assert.ok(fs.readFileSync(fileOf(x.home, src.id, '.json')).equals(specBefore), 'the source spec is untouched')
    assert.ok(fs.readFileSync(fileOf(x.home, src.id, '.state.json')).equals(stateBefore), 'the source state is untouched')
  } finally { await x.agent.shutdown() }
})

test('fork: unknown ids, failed sources, empty conversations and the session limit are refused', async () => {
  const L = layout()
  const x = realAgent(L)
  try {
    for (const id of [undefined, 5, '../x', 'ABCDEFABCDEFABCD', '']) assert.equal((await x.agent.handle('fork', { id, text: 'x' })).code, 'bad_id', String(id))
    for (const text of [undefined, '', '   ', 7, 'x'.repeat(8001)]) assert.equal((await x.agent.handle('fork', { id: 'aaaaaaaaaaaaaaaa', text })).code, 'bad_prompt', String(text).slice(0, 10))
    assert.equal((await x.agent.handle('fork', { id: 'aaaaaaaaaaaaaaaa', text: 'x', name: '../x' })).code, 'bad_name')

    const nope = await x.agent.handle('fork', { id: '0123456789abcdef', text: 'x' })
    assert.deepEqual([nope.ok, nope.denied, nope.code], [false, true, 'not_ours'])

    const failed = (await x.agent.handle('start', { dir: L.allowed, prompt: 'CRASH please' })).result
    await until(async () => (await statusOf(x.agent, failed.id)).status === 'failed', 'failed')
    assert.equal((await x.agent.handle('fork', { id: failed.id, text: 'x' })).code, 'session_failed')

    // an idle source whose conversation never started and has no transcript: nothing to branch
    const id = 'bbbbbbbbbbbbbbbb'
    fs.writeFileSync(path.join(x.home, 'sessions', `${id}.json`), JSON.stringify({
      id, dir: L.allowed, mode: 'headless', created_at: Date.now(), claude_bin: x.fc.script,
      claude_session: '11111111-1111-4111-8111-111111111111', title: `${TITLE_PREFIX}quiet`, permission_mode: 'bypassPermissions',
    }))
    fs.writeFileSync(path.join(x.home, 'sessions', `${id}.state.json`), JSON.stringify({ status: 'idle', runs: 0, queued: 0, first_done: false }))
    assert.equal((await x.agent.handle('fork', { id, text: 'x' })).code, 'nothing_to_branch')

    const src = await idleSession(x, { dir: L.allowed, prompt: 'source' })
    x.cfg.max_sessions = 1
    const filler = (await x.agent.handle('start', { dir: L.allowed, prompt: 'SLOW filler' })).result
    await until(async () => (await statusOf(x.agent, filler.id)).status === 'running', 'the filler run')
    assert.equal((await x.agent.handle('fork', { id: src.id, text: 'x' })).code, 'too_many_sessions')
  } finally { await x.agent.shutdown() }
})

test('fork: model and effort come from the source, permissions come from the local config; the name shapes the title', async () => {
  const L = layout()
  const x = realAgent(L, { cfg: { dirs: [{ path: L.allowed, label: 'a', ...SETTINGS }] } })
  try {
    const src = await idleSession(x, { dir: L.allowed, prompt: 'source', name: 'Source Name' })
    const named = await x.agent.handle('fork', { id: src.id, text: 'branch named', name: 'Review path' })
    assert.equal(named.ok, true, JSON.stringify(named))
    assert.deepEqual([named.result.name, named.result.title], ['Review path', `${TITLE_PREFIX}Review path`])
    const namedSpec = specOf(x.home, named.result.id)
    assert.deepEqual([namedSpec.name, namedSpec.title, namedSpec.mode, namedSpec.fork_from], ['Review path', `${TITLE_PREFIX}Review path`, 'headless', src.claude_session])
    await until(async () => (await statusOf(x.agent, named.result.id)).status === 'idle', 'the named fork idle')

    const copied = await x.agent.handle('fork', { id: src.id, text: 'branch settings' })
    assert.equal(copied.ok, true, JSON.stringify(copied))
    const spec = specOf(x.home, copied.result.id)
    assert.deepEqual([spec.model, spec.effort], ['opus', 'high'])
    assert.equal(spec.permission_mode, 'plan')
    assert.deepEqual(spec.allowed_tools, ['Read', 'Bash(npm test)'])
    assert.deepEqual([spec.name, spec.fork_from], [undefined, src.claude_session])
    assert.equal(copied.result.title, `${TITLE_PREFIX}Branch of Source Name`)
    assert.equal(stateOf(x.home, copied.result.id).first_done, false)
    await until(async () => (await statusOf(x.agent, copied.result.id)).status === 'idle', 'the copied fork idle')
  } finally { await x.agent.shutdown() }
})

test('fork: a source started with bypassPermissions is forked with the current config permission_mode', async () => {
  const L = layout()
  const x = realAgent(L, { cfg: { permission_mode: 'default', dirs: [{ path: L.allowed, label: 'a' }] } })
  try {
    const src = await idleSession(x, { dir: L.allowed, prompt: 'source' })
    x.cfg.permission_mode = 'bypassPermissions'
    const bypass = await idleSession(x, { dir: L.allowed, prompt: 'source with bypass' })
    x.cfg.permission_mode = 'default'
    assert.equal(specOf(x.home, bypass.id).permission_mode, 'bypassPermissions')
    const f = await x.agent.handle('fork', { id: bypass.id, text: 'branch' })
    assert.equal(f.ok, true, JSON.stringify(f))
    assert.equal(specOf(x.home, f.result.id).permission_mode, 'default')
    await until(async () => (await statusOf(x.agent, f.result.id)).status === 'idle', 'the fork idle')
  } finally { await x.agent.shutdown() }
})

// ---- the hub route: fake hub + passkey session, copied from test/send-modes.test.js -------------------------

const HOST = 'remote.test', ORIGIN = `https://${HOST}`
const NODES = { 'my-phone': { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'auto' } }
const CONFIG = { remote_host: HOST, remote_phone_node: 'my-phone', remote_enroll_nodes: ['my-phone'] }
const ID = '0123456789abcdef'

async function setup() {
  let clock = Date.now()
  const h = await startHub({ nodes: NODES, config: CONFIG, now: () => clock, hubOptions: { pushOptions: { allowInsecure: true } } })
  const addr = await h.hub.listenRemote('127.0.0.1', 0)
  const rq = (method, p, { body, cookie, origin = ORIGIN } = {}) => new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body)
    const hs = { host: HOST }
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
  const phone = (method, p, body) => rq(method, p, { body, cookie })
  async function agentd(node) {
    const reg = await h.call(node, 'POST', '/v1/register', { session: 'agentd', session_id: `agentd-${node}`, poll_wait_s: 25 })
    assert.equal(reg.status, 200, JSON.stringify(reg.body))
    const hd = { 'x-mesh-token': reg.body.token, 'x-mesh-session-id': `agentd-${node}` }
    return {
      poll: (wait = 0) => h.call(node, 'GET', `/v1/control/poll?session=agentd&wait=${wait}`, undefined, hd),
      answer: (id, body) => h.call(node, 'POST', '/v1/control/result', { session: 'agentd', id, ...body }, hd),
    }
  }
  async function reauth() {
    const o = await rq('POST', '/chat/reauth', { body: {}, cookie })
    const g = auth.get({ challenge: o.body.options.challenge, origin: ORIGIN, rpId: HOST })
    return rq('POST', '/chat/reauth', { body: { challenge_id: o.body.challenge_id, response: { id: g.id, ...g.response } }, cookie })
  }
  const audit = () => h.hub.audit.list(100).reverse()
  return { h, rq, phone, agentd, cookie, reauth, audit, advance: ms => { clock += ms }, stop: () => h.stop() }
}

test('control: fork is a known action', () => {
  assert.ok(ACTIONS.includes('fork'))
})

test('control: fork needs a fresh assertion, passes id/text/name, audits node:id fork and never logs the text', async () => {
  const x = await setup()
  try {
    const d = await x.agentd('pc')
    await d.poll(0)
    const next = async () => (await until(async () => { const r = (await d.poll(0)).body.requests; return r.length ? r : null }))[0]
    const SECRET = 'BRANCH-secret-sk-777'

    x.advance(6 * 60_000)                       // the passkey session is no longer fresh
    await d.poll(0)
    const stale = await x.phone('POST', '/v1/agentd/fork', { node: 'pc', id: ID, text: SECRET, name: 'Branch name' })
    assert.deepEqual([stale.status, stale.body.error], [403, 'fresh_assertion_required'])
    assert.deepEqual((await d.poll(0)).body.requests, [], 'nothing refused was queued')

    assert.equal((await x.reauth()).status, 200)
    const p = x.phone('POST', '/v1/agentd/fork', { node: 'pc', id: ID, text: SECRET, name: 'Branch name' })
    const req = await next()
    assert.deepEqual([req.action, req.params], ['fork', { id: ID, text: SECRET, name: 'Branch name' }])
    await d.answer(req.id, { ok: true, result: { id: 'fedcba9876543210', fork_of: ID, status: 'running' } })
    const r = await p
    assert.equal(r.status, 200, r.text)
    assert.deepEqual([r.body.ok, r.body.fork_of], [true, ID])

    // the name is optional and stays out of the params when absent
    const plain = x.phone('POST', '/v1/agentd/fork', { node: 'pc', id: ID, text: 'plain branch' })
    const req2 = await next()
    assert.deepEqual([req2.action, req2.params], ['fork', { id: ID, text: 'plain branch' }])
    await d.answer(req2.id, { ok: true, result: { id: '0123456789abcdef', fork_of: ID, status: 'running' } })
    assert.equal((await plain).status, 200)

    const log = x.audit()
    assert.deepEqual(log.map(e => [e.action, e.target]), [
      ['agentd.fork', `pc:${ID} fork`],
      ['agentd.fork', `pc:${ID} fork`],
    ])
    const auditText = JSON.stringify(log)
    for (const secret of [SECRET, 'plain branch']) assert.equal(auditText.includes(secret), false, 'the text is never logged')
  } finally { await x.stop() }
})

test('control: fork validates node, id, text and name and queues nothing when refused', async () => {
  const x = await setup()
  try {
    const d = await x.agentd('pc')
    await d.poll(0)
    for (const [body, code] of [
      [{}, 'bad_node'],
      [{ node: 'A B', id: ID, text: 'x' }, 'bad_node'],
      [{ node: 'pc' }, 'bad_id'],
      [{ node: 'pc', id: '../x', text: 'x' }, 'bad_id'],
      [{ node: 'pc', id: 'ABCDEFABCDEFABCD', text: 'x' }, 'bad_id'],
      [{ node: 'pc', id: ID }, 'bad_prompt'],
      [{ node: 'pc', id: ID, text: '' }, 'bad_prompt'],
      [{ node: 'pc', id: ID, text: '   ' }, 'bad_prompt'],
      [{ node: 'pc', id: ID, text: 5 }, 'bad_prompt'],
      [{ node: 'pc', id: ID, text: 'x'.repeat(8001) }, 'bad_prompt'],
      [{ node: 'pc', id: ID, text: 'x', name: '../x' }, 'bad_name'],
      [{ node: 'pc', id: ID, text: 'x', name: '' }, 'bad_name'],
      [{ node: 'pc', id: ID, text: 'x', name: 7 }, 'bad_name'],
    ]) {
      const r = await x.phone('POST', '/v1/agentd/fork', body)
      assert.deepEqual([r.status, r.body.error], [400, code], JSON.stringify(body).slice(0, 80))
    }
    assert.deepEqual((await d.poll(0)).body.requests, [], 'nothing refused was queued')
  } finally { await x.stop() }
})
