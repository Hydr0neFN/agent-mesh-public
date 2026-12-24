// Cross-language end to end: python broker `prepare` -> hub propose -> software passkey signs on the "phone" -> hub stores the
// assertion -> agent reads it back -> python broker `apply` (offline, pinned key) commits in a temp git repo.
// Everything lives in a fake HOME / MESH_HOME; the real ~/.claude and ~/.agent-mesh are never touched.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { startHub, tmpDir } from './helpers.js'
import { createAuthenticator } from './software-authenticator.js'

const HOST = 'remote.test', ORIGIN = `https://${HOST}`
const BROKER = path.join(os.homedir(), '.claude', 'bin', 'config-broker.py')
const NODES = { 'my-phone': { trust: 'auto' }, pc: { trust: 'ask-human' } }
const CONFIG = { remote_host: HOST, remote_phone_node: 'my-phone', remote_enroll_nodes: ['my-phone'] }
const haveBroker = fs.existsSync(BROKER) && spawnSync('python3', ['-c', 'import cryptography']).status === 0

function sh(cmd, args, opts = {}) { return spawnSync(cmd, args, { encoding: 'utf8', ...opts }) }

async function world() {
  const home = fs.realpathSync(tmpDir('cfg-e2e-home-'))
  const root = path.join(home, '.claude')
  fs.mkdirSync(root)
  const git = (...a) => { const r = sh('git', ['-C', root, ...a]); assert.equal(r.status, 0, r.stderr); return r.stdout }
  git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't'); git('config', 'commit.gpgsign', 'false')
  fs.writeFileSync(path.join(root, 'REFERENCE.md'), 'line one\n')
  git('add', 'REFERENCE.md'); git('commit', '-q', '-m', 'init')
  const env = { ...process.env, HOME: home, MESH_HOME: path.join(home, '.agent-mesh') }
  delete env.MESH_BROKER_NOW
  env.PYTHONUSERBASE = sh('python3', ['-m', 'site', '--user-base']).stdout.trim()   // keep the real user site (cryptography) under the fake HOME
  const broker = (...a) => sh('python3', [BROKER, ...a], { env })

  const dataDir = tmpDir()
  const h = await startHub({ nodes: NODES, config: CONFIG, dataDir, hubOptions: { pushOptions: { allowInsecure: true } } })
  const addr = await h.hub.listenRemote('127.0.0.1', 0)
  const rq = (method, p, { body, cookie } = {}) => new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body)
    const hs = { host: HOST, origin: ORIGIN }
    if (data !== undefined || method !== 'GET') hs['content-type'] = 'application/json'
    if (data !== undefined) hs['content-length'] = Buffer.byteLength(data)
    if (cookie) hs.cookie = cookie
    const r = http.request({ host: '127.0.0.1', port: addr.port, method, path: p, headers: hs }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => { const text = Buffer.concat(chunks).toString(); let json = null; try { json = JSON.parse(text) } catch { /* not json */ } resolve({ status: res.statusCode, headers: res.headers, body: json }) })
    })
    r.on('error', reject)
    r.end(data)
  })
  const auth = createAuthenticator()
  const code = (await h.call('my-phone', 'POST', '/v1/remote/enroll-code', {})).body.code
  const o = await rq('POST', '/chat/enroll/options', { body: { code } })
  const reg = auth.create({ challenge: o.body.options.challenge, origin: ORIGIN, rpId: HOST })
  assert.equal((await rq('POST', '/chat/enroll/verify', { body: { code, challenge_id: o.body.challenge_id, name: 'phone', response: reg.response } })).status, 200)
  const lo = await rq('POST', '/chat/login/options', { body: {} })
  const a = auth.get({ challenge: lo.body.options.challenge, origin: ORIGIN, rpId: HOST })
  const lv = await rq('POST', '/chat/login/verify', { body: { challenge_id: lo.body.challenge_id, response: { id: a.id, ...a.response } } })
  assert.equal(lv.status, 200)
  const cookie = [].concat(lv.headers['set-cookie'])[0].split(';')[0]
  const reg2 = await h.call('pc', 'POST', '/v1/register', { session: 'w', session_id: 'sid-pc-w' })
  const hd = { 'x-mesh-token': reg2.body.token, 'x-mesh-session-id': 'sid-pc-w' }
  return {
    home, root, env, broker, git, dataDir, auth, h,
    propose: (meta, patch) => h.call('pc', 'POST', '/v1/config/propose', { session: 'w', meta, patch }, hd),
    status: id => h.call('pc', 'GET', `/v1/config/status?session=w&id=${id}`, undefined, hd),
    approve: (id, challenge) => {
      const g = auth.get({ challenge, origin: ORIGIN, rpId: HOST })
      return rq('POST', '/v1/config/approve', { cookie, body: { id, response: { id: g.id, ...g.response } } })
    },
    stop: () => h.stop(),
  }
}

function prepare(w, summary, newLine) {
  const f = path.join(w.home, 'p.patch')
  const target = path.join(w.root, 'REFERENCE.md'), orig = fs.readFileSync(target, 'utf8')
  fs.writeFileSync(target, `${orig}${newLine}\n`)
  fs.writeFileSync(f, w.git('diff', '--no-color', '--', 'REFERENCE.md'))
  fs.writeFileSync(target, orig)
  const r = w.broker('prepare', '--root', w.root, '--summary', summary, '--patch-file', f)
  assert.equal(r.status, 0, r.stderr)
  const id = r.stdout.trim()
  const pd = path.join(w.env.MESH_HOME, 'pending-config')
  return { id, meta: JSON.parse(fs.readFileSync(path.join(pd, `${id}.json`), 'utf8')), patch: fs.readFileSync(path.join(pd, `${id}.patch`), 'utf8'), pd }
}

test('e2e: broker prepare -> hub -> passkey -> broker apply commits; replay and tampering are rejected', { skip: !haveBroker && 'broker or python cryptography missing' }, async () => {
  const w = await world()
  try {
    const pin = w.broker('pin', '--from-remote-json', path.join(w.dataDir, 'remote.json'), '--origin', ORIGIN, '--rp-id', HOST)
    assert.equal(pin.status, 0, pin.stderr)
    assert.match(pin.stdout, /fingerprint: ([0-9a-f]{4}:){7}[0-9a-f]{4}/)

    // happy path
    const p = prepare(w, 'mesh-approval e2e test', '<!-- mesh-approval test -->')
    assert.equal(p.meta.tier, 1)
    const pr = await w.propose(p.meta, p.patch)
    assert.equal(pr.status, 200, JSON.stringify(pr.body))
    const dg = w.broker('digest', p.id)
    assert.equal(dg.stdout.trim(), pr.body.challenge, 'hub challenge == broker local digest')
    const ap = await w.approve(p.id, pr.body.challenge)
    assert.equal(ap.status, 200, JSON.stringify(ap.body))
    const st = await w.status(p.id)
    assert.equal(st.body.status, 'approved')
    fs.writeFileSync(path.join(p.pd, `${p.id}.assertion.json`), JSON.stringify(st.body.assertion))
    const dry = w.broker('apply', p.id, '--dry-run')
    assert.equal(dry.status, 0, dry.stderr + dry.stdout)
    const done = w.broker('apply', p.id, '--no-push')
    assert.equal(done.status, 0, done.stderr + done.stdout)
    assert.equal(fs.readFileSync(path.join(w.root, 'REFERENCE.md'), 'utf8'), 'line one\n<!-- mesh-approval test -->\n')
    assert.match(w.git('log', '-1', '--format=%s'), /mesh-approval e2e test|cfg_/)
    assert.equal(w.git('status', '--porcelain'), '')
    // replay: the id/nonce are consumed
    const again = w.broker('apply', p.id, '--no-push')
    assert.equal(again.status, 2, again.stdout + again.stderr)

    // tampered: assertion signed for another proposal's challenge
    const q = prepare(w, 'second', '<!-- second -->')
    const r = prepare(w, 'third', '<!-- third -->')
    const qr = await w.propose(q.meta, q.patch), rr = await w.propose(r.meta, r.patch)
    assert.equal(qr.status, 200); assert.equal(rr.status, 200)
    assert.equal((await w.approve(q.id, qr.body.challenge)).status, 200)
    const qs = await w.status(q.id)
    fs.writeFileSync(path.join(r.pd, `${r.id}.assertion.json`), JSON.stringify(qs.body.assertion))   // q's assertion on r's proposal
    const bad = w.broker('apply', r.id, '--no-push')
    assert.equal(bad.status, 2, bad.stdout + bad.stderr)
    assert.equal(fs.readFileSync(path.join(w.root, 'REFERENCE.md'), 'utf8'), 'line one\n<!-- mesh-approval test -->\n')
    // the hub refuses a signature over a different challenge
    assert.equal((await w.approve(r.id, qr.body.challenge)).status, 401)
  } finally { await w.stop() }
})
