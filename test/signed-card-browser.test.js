// Real-browser test for the Approve option inside the phone ask card (config + deploy scopes): Chromium + CDP WebAuthn virtual authenticator against a local hub.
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

test('browser: Approve inside the inbox ask card signs with a passkey (config proposal + deploy ask), credentials.get runs in the click', { skip, timeout: 120_000 }, async () => {
  const home = fs.realpathSync(tmpDir('sac-br-home-'))
  const root = path.join(home, '.claude')
  fs.mkdirSync(root)
  const git = (...a) => { const r = sh('git', ['-C', root, ...a]); assert.equal(r.status, 0, r.stderr); return r.stdout }
  git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't'); git('config', 'commit.gpgsign', 'false')
  fs.writeFileSync(path.join(root, 'REFERENCE.md'), 'line one\n')
  git('add', 'REFERENCE.md'); git('commit', '-q', '-m', 'init')
  const env = { ...process.env, HOME: home, MESH_HOME: path.join(home, '.agent-mesh') }
  delete env.MESH_BROKER_NOW
  env.PYTHONUSERBASE = sh('python3', ['-m', 'site', '--user-base']).stdout.trim()
  const patchFile = path.join(home, 'p.patch'), target = path.join(root, 'REFERENCE.md')
  fs.writeFileSync(target, 'line one\n<!-- card test -->\n')
  fs.writeFileSync(patchFile, git('diff', '--no-color', '--', 'REFERENCE.md'))
  fs.writeFileSync(target, 'line one\n')
  const pr = sh('python3', [BROKER, 'prepare', '--root', root, '--summary', 'card test summary', '--patch-file', patchFile], { env })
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
  const cfgAsk = prop.body.ask_id
  assert.ok(cfgAsk, 'the proposal created its signed ask card')
  const PROJ = '/TEST_MOCK_proj', SHA = 'abcdef0123456789abcdef0123456789abcdef01'
  const dep = await h.call('pc', 'POST', '/v1/asks', { session: 'w', question: 'Deploy TEST_MOCK_proj?', dedupe_key: 'sac-deploy-1', options: ['Approve', 'Reject'], blocking: true,
    signed: { scope: 'deploy', target: { project: PROJ, sha: SHA }, details: 'TEST_MOCK 2 files changed', approve: 0, reject: 1 } }, hd)
  assert.equal(dep.status, 200, JSON.stringify(dep.body))
  const depAsk = dep.body.ask_id
  const code = (await h.call('my-phone', 'POST', '/v1/remote/enroll-code', {})).body.code

  const certDir = tmpDir('sac-br-cert-')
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
    page.on('requestfailed', r => log.push(`reqfailed ${r.url()} ${r.failure()?.errorText}`))
    page.on('console', m => log.push(`console.${m.type()}: ${m.text()}`))
    page.on('pageerror', e => log.push(`pageerror: ${e.message}`))
    await page.addInitScript(() => {
      const origDigest = crypto.subtle.digest.bind(crypto.subtle)
      crypto.subtle.digest = (...a) => new Promise(r => setTimeout(r, 30)).then(() => origDigest(...a))   // a digest that really resolves in a later task
      const orig = navigator.credentials.get.bind(navigator.credentials)
      window.__getCalls = []
      navigator.credentials.get = opts => { window.__getCalls.push({ syncInClick: window.event?.type === 'click', rpId: opts.publicKey.rpId }); return orig(opts) }
    })
    const cdp = await ctx.newCDPSession(page)
    await cdp.send('WebAuthn.enable')
    await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } })
    const fail = async (what, e) => { throw new Error(`${what}: ${e.message}\n--- page text ---\n${await page.locator('body').innerText().catch(() => '?')}\n--- log ---\n${log.join('\n')}`) }

    await page.goto(`${ORIGIN}/chat/enroll#${code}`)
    await page.click('#go')
    await page.waitForFunction(() => /Passkey added/.test(document.getElementById('msg').textContent), null, { timeout: 15000 }).catch(e => fail('enroll', e))
    await page.waitForURL(/\/chat\/login$/, { timeout: 15000 }).catch(e => fail('enroll redirect', e))
    await page.click('#go')
    await page.waitForURL(url => /\/chat\/?$/.test(url.pathname), { timeout: 15000 }).catch(e => fail('login', e))
    await page.goto(`${ORIGIN}/chat#/asks`)

    const tapApprove = async (askId, what) => {
      const opt = page.locator(`[data-askopt="${askId}|0"]`)
      await opt.waitFor({ timeout: 20000 }).catch(e => fail(`${what}: card`, e))
      const det = page.locator(`[data-askdet="${askId}"]`)
      assert.equal(await det.getAttribute('aria-expanded'), 'false', 'Details are folded by default')
      await det.click()
      await page.locator(`[data-askdetb="${askId}"]`).waitFor({ timeout: 5000 }).catch(e => fail(`${what}: details`, e))
      await page.waitForFunction(sel => { const b = document.querySelector(sel); return b && !b.disabled }, `[data-askopt="${askId}|0"]`, { timeout: 15000 }).catch(e => fail(`${what}: approve enabled`, e))
      await opt.click()
    }

    // (a) config proposal
    await tapApprove(cfgAsk, 'config')
    for (let i = 0; i < 100; i++) {
      const st = await h.call('pc', 'GET', `/v1/config/status?session=w&id=${id}`, undefined, hd)
      if (st.body.status === 'approved') { assert.ok(st.body.assertion, 'the broker gets the assertion'); break }
      if (i === 99) await fail('config status approved', new Error(JSON.stringify(st.body)))
      await new Promise(r => setTimeout(r, 150))
    }
    let calls = await page.evaluate(() => window.__getCalls)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].syncInClick, true, 'credentials.get runs synchronously inside the Approve click')

    // (b) deploy ask
    await tapApprove(depAsk, 'deploy')
    for (let i = 0; i < 100; i++) {
      const g = await h.call('pc', 'GET', `/v1/asks/get?session=w&ask_id=${depAsk}`, undefined, hd)
      if (g.body.ask?.status === 'answered' || g.body.ask?.status === 'consumed') { assert.equal(g.body.ask.signed_verified, true); break }
      if (i === 99) await fail('deploy answered', new Error(JSON.stringify(g.body)))
      await new Promise(r => setTimeout(r, 150))
    }
    calls = await page.evaluate(() => window.__getCalls)
    assert.equal(calls.length, 2)
    assert.equal(calls[1].syncInClick, true)
    const chk = q => h.call('pc', 'GET', `/v1/standing/check?session=w&${new URLSearchParams({ project: PROJ, ...q })}`, undefined, hd)
    assert.equal((await chk({ scope: 'deploy', sha: SHA })).body.signed_approved, true, 'a deploy approval for that sha')
    assert.equal((await chk({ scope: 'merge', sha: SHA })).body.signed_approved, false, 'not a merge approval')
    assert.equal((await chk({ scope: 'deploy', sha: SHA, consume: '1' })).body.signed_approved, true, 'consumed once')
    assert.equal((await chk({ scope: 'deploy', sha: SHA })).body.signed_approved, false, 'single use')
  } finally { await browser.close(); proxy.close(); await h.stop() }
})
