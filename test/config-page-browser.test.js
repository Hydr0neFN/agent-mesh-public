// Real-browser regression test for the phone config-approval page: Chromium + CDP WebAuthn virtual authenticator against a local hub.
// https://remote.test resolves (host-resolver-rules) to a local self-signed TLS proxy in front of the hub's remote listener (secure context, hub-expected origin, real Secure cookies).
// Flow under test: enroll passkey -> open /chat/config?id= signed out -> login?next= -> detail page -> Approve -> hub status approved.
// Skips cleanly without Chromium / playwright-core / the python broker.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import https from 'node:https'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { startHub, tmpDir } from './helpers.js'

const HOST = 'remote.test', ORIGIN = `https://${HOST}`
const BROKER = path.join(os.homedir(), '.claude', 'bin', 'config-broker.py')
const NODES = { 'my-phone': { trust: 'auto' }, pc: { trust: 'ask-human' } }
const CONFIG = { remote_host: HOST, remote_phone_node: 'my-phone', remote_enroll_nodes: ['my-phone'] }
const sh = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', ...opts })

function findChrome() {
  const c = [process.env.CHROME_PATH, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium']
  return c.find(p => p && fs.existsSync(p))
}
let chromium = null
try { ({ chromium } = await import('playwright-core')) } catch { /* optional */ }
const CHROME = findChrome()
const haveBroker = fs.existsSync(BROKER) && sh('python3', ['-c', 'import cryptography']).status === 0
const skip = !chromium ? 'playwright-core missing' : !CHROME ? 'no Chromium/Chrome found (set CHROME_PATH)' : !haveBroker ? 'python broker or cryptography missing' : false

test('browser: signed-out phone opens the config link, signs in, Approve posts a passkey assertion the hub accepts', { skip, timeout: 90_000 }, async () => {
  const home = fs.realpathSync(tmpDir('cfg-br-home-'))
  const root = path.join(home, '.claude')
  fs.mkdirSync(root)
  const git = (...a) => { const r = sh('git', ['-C', root, ...a]); assert.equal(r.status, 0, r.stderr); return r.stdout }
  git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't'); git('config', 'commit.gpgsign', 'false')
  fs.writeFileSync(path.join(root, 'REFERENCE.md'), 'line one\n')
  git('add', 'REFERENCE.md'); git('commit', '-q', '-m', 'init')
  const env = { ...process.env, HOME: home, MESH_HOME: path.join(home, '.agent-mesh') }
  delete env.MESH_BROKER_NOW
  env.PYTHONUSERBASE = sh('python3', ['-m', 'site', '--user-base']).stdout.trim()
  // proposal
  const patchFile = path.join(home, 'p.patch'), target = path.join(root, 'REFERENCE.md')
  fs.writeFileSync(target, 'line one\n<!-- tést 中文 browser -->\n')
  fs.writeFileSync(patchFile, git('diff', '--no-color', '--', 'REFERENCE.md'))
  fs.writeFileSync(target, 'line one\n')
  const pr = sh('python3', [BROKER, 'prepare', '--root', root, '--summary', 'browser test — tést 中文', '--patch-file', patchFile], { env })
  assert.equal(pr.status, 0, pr.stderr)
  const id = pr.stdout.trim()
  const pd = path.join(env.MESH_HOME, 'pending-config')
  const meta = JSON.parse(fs.readFileSync(path.join(pd, `${id}.json`), 'utf8')), patch = fs.readFileSync(path.join(pd, `${id}.patch`), 'utf8')

  const h = await startHub({ nodes: NODES, config: CONFIG, dataDir: tmpDir(), hubOptions: { pushOptions: { allowInsecure: true } } })
  const addr = await h.hub.listenRemote('127.0.0.1', 0)
  const reg = await h.call('pc', 'POST', '/v1/register', { session: 'w', session_id: 'sid-pc-w' })
  const hd = { 'x-mesh-token': reg.body.token, 'x-mesh-session-id': 'sid-pc-w' }
  const prop = await h.call('pc', 'POST', '/v1/config/propose', { session: 'w', meta, patch }, hd)
  assert.equal(prop.status, 200, JSON.stringify(prop.body))
  const code = (await h.call('my-phone', 'POST', '/v1/remote/enroll-code', {})).body.code

  const certDir = tmpDir('cfg-br-cert-')
  const ossl = sh('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', `/CN=${HOST}`, '-addext', `subjectAltName=DNS:${HOST}`,
    '-keyout', path.join(certDir, 'k.pem'), '-out', path.join(certDir, 'c.pem')])
  assert.equal(ossl.status, 0, ossl.stderr)
  const log = []
  const proxy = https.createServer({ key: fs.readFileSync(path.join(certDir, 'k.pem')), cert: fs.readFileSync(path.join(certDir, 'c.pem')) }, (req, res) => {
    const up = http.request({ host: '127.0.0.1', port: addr.port, method: req.method, path: req.url, headers: { ...req.headers, host: HOST } }, r => {
      log.push(`${req.method} ${req.url.split('?')[0]} -> ${r.statusCode}`)
      res.writeHead(r.statusCode, r.headers); r.pipe(res)
    })
    up.on('error', () => res.destroy()); req.pipe(up)
  })
  await new Promise(r => proxy.listen(0, '127.0.0.1', r))
  const browser = await chromium.launch({ executablePath: CHROME, headless: true,
    args: ['--no-sandbox', '--ignore-certificate-errors', `--host-resolver-rules=MAP ${HOST} 127.0.0.1:${proxy.address().port}`] })
  try {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, ignoreHTTPSErrors: true })
    const page = await ctx.newPage()
    page.on('request', r => log.push(`req ${r.method()} ${r.url()}`))
    page.on('requestfailed', r => log.push(`reqfailed ${r.url()} ${r.failure()?.errorText}`))
    page.on('console', m => log.push(`console.${m.type()}: ${m.text()}`))
    page.on('pageerror', e => log.push(`pageerror: ${e.message}`))
    // WebKit/iOS only honours credentials.get inside the click's user activation: record whether it was called synchronously in the click dispatch
    await page.addInitScript(() => {
      const origDigest = crypto.subtle.digest.bind(crypto.subtle)
      crypto.subtle.digest = (...a) => new Promise(r => setTimeout(r, 30)).then(() => origDigest(...a))   // a digest that really resolves in a later task
      const orig = navigator.credentials.get.bind(navigator.credentials)
      window.__getCalls = []
      navigator.credentials.get = opts => { window.__getCalls.push({ syncInClick: window.event?.type === 'click',   // window.event only exists while an event is being dispatched
         rpId: opts.publicKey.rpId }); return orig(opts) }
    })
    const cdp = await ctx.newCDPSession(page)
    await cdp.send('WebAuthn.enable')
    await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } })

    const fail = async (what, e) => { throw new Error(`${what}: ${e.message}\n--- page text ---\n${await page.locator('body').innerText().catch(() => '?')}\n--- log ---\n${log.join('\n')}`) }

    await page.goto(`${ORIGIN}/chat/enroll#${code}`)
    await page.click('#go')
    await page.waitForFunction(() => /Passkey added/.test(document.getElementById('msg').textContent), null, { timeout: 15000 }).catch(e => fail('enroll', e))

    await page.waitForURL(/\/chat\/login$/, { timeout: 15000 }).catch(e => fail('enroll redirect', e))
    await page.goto(`${ORIGIN}/chat/config?id=${id}`).catch(e => fail('goto config', e))
    await page.waitForURL(/\/chat\/login\?next=/, { timeout: 15000 }).catch(e => fail('redirect to login', e))
    await page.click('#go')
    await page.waitForURL(new RegExp(`/chat/config\\?id=${id}$`), { timeout: 15000 }).catch(e => fail('back from login', e))
    const approve = page.locator('button.approve')
    await approve.waitFor({ timeout: 15000 }).catch(e => fail('detail page', e))
    await page.waitForFunction(() => !document.querySelector('button.approve').disabled, null, { timeout: 5000 }).catch(e => fail('approve enabled', e))
    assert.match(await page.locator('#cfg').innerText(), /browser test/)
    await approve.click()
    await page.waitForFunction(() => /Approved\./.test(document.getElementById('cfg').innerText), null, { timeout: 15000 }).catch(e => fail('approve', e))
    const calls = await page.evaluate(() => window.__getCalls)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].syncInClick, true, 'credentials.get must run synchronously inside the Approve click (user activation)')
    const steps = h.hub.audit.list(500).filter(e => e.action === 'config.trace').map(e => e.result.split(' ')[0])
    for (const k of ['open', 'digest', 'approve_tap', 'got_assertion']) assert.ok(steps.includes(k), `trace step ${k} reached the hub audit (${steps.join(',')})`)
    const st = await h.call('pc', 'GET', `/v1/config/status?session=w&id=${id}`, undefined, hd)
    assert.equal(st.body.status, 'approved')
    assert.ok(st.body.assertion)
  } finally { await browser.close(); proxy.close(); await h.stop() }
})
