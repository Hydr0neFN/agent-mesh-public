// Real-browser test (Chromium and WebKit): a signed-in phone that lands on the login page because the Strict cookie was
// not sent with the navigation gets back to the page without a passkey prompt. Over https with a self-signed cert: the hub
// behind a TLS proxy on 127.0.0.1, the "other site" on localhost (another site for SameSite). WebKit runs when
// WEBKIT_PATH points at a Playwright WebKit launcher. Skips cleanly without playwright-core / a browser / openssl.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import https from 'node:https'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { startHub, tmpDir } from './helpers.js'
import { createAuthenticator } from './software-authenticator.js'
import { cookieHeader, SESSION_IDLE_MS } from '../hub/remote.js'

const HOST = 'phone.test', ORIGIN = `https://${HOST}`
const NODES = { 'my-phone': { trust: 'auto' }, pc: { trust: 'ask-human' } }
const CONFIG = { remote_host: HOST, remote_phone_node: 'my-phone', remote_enroll_nodes: ['my-phone'] }
const PROBE = '/v1/agentd/machines'

const findChrome = () => [process.env.CHROME_PATH, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium'].find(p => p && fs.existsSync(p))
let pw = null
try { pw = await import('playwright-core') } catch { /* optional */ }
const haveSsl = spawnSync('openssl', ['version']).status === 0
const sleep = ms => new Promise(r => setTimeout(r, ms))

const ENGINES = [
  { name: 'chromium', type: pw?.chromium, exe: findChrome(), args: ['--no-sandbox'] },
  { name: 'webkit', type: pw?.webkit, exe: process.env.WEBKIT_PATH && fs.existsSync(process.env.WEBKIT_PATH) ? process.env.WEBKIT_PATH : undefined },
]

function rawPost(port, p, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body)
    const r = http.request({ host: '127.0.0.1', port, method: 'POST', path: p, headers: { host: HOST, origin: ORIGIN, 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => resolve({ headers: res.headers, json: JSON.parse(Buffer.concat(chunks).toString()) }))
    })
    r.on('error', reject)
    r.end(data)
  })
}

// hub + enrolled passkey + one signed-in session cookie + the two https sites
async function world() {
  let skew = 0
  const h = await startHub({ nodes: NODES, config: CONFIG, dataDir: tmpDir(), now: () => Date.now() + skew })
  const remote = await h.hub.listenRemote('127.0.0.1', 0)
  const auth = createAuthenticator()
  const code = (await h.call('my-phone', 'POST', '/v1/remote/enroll-code', {})).body.code
  const o = await rawPost(remote.port, '/chat/enroll/options', { code })
  const reg = auth.create({ challenge: o.json.options.challenge, origin: ORIGIN, rpId: HOST })
  await rawPost(remote.port, '/chat/enroll/verify', { code, challenge_id: o.json.challenge_id, name: 'test phone', response: reg.response })
  const lo = await rawPost(remote.port, '/chat/login/options', {})
  const a = auth.get({ challenge: lo.json.options.challenge, origin: ORIGIN, rpId: HOST })
  const lv = await rawPost(remote.port, '/chat/login/verify', { challenge_id: lo.json.challenge_id, response: { id: a.id, ...a.response } })
  const value = [].concat(lv.headers['set-cookie'])[0].split(';')[0].split('=')[1]

  const dir = tmpDir('login-ret-cert-')
  const ssl = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
    '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem')], { encoding: 'utf8' })
  assert.equal(ssl.status, 0, ssl.stderr)
  const tls = { key: fs.readFileSync(path.join(dir, 'k.pem')), cert: fs.readFileSync(path.join(dir, 'c.pem')) }

  const w = { h, log: [], dropCookie: () => false, hold: () => null }
  const proxy = https.createServer(tls, async (req, res) => {
    const p = req.url.split('?')[0]
    if (p === '/__signin') { res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': cookieHeader(value) }); return res.end('<p>signed in</p>') }
    const entry = { method: req.method, path: p, url: req.url, cookie: /mesh/i.test(req.headers.cookie ?? '') }
    w.log.push(entry)
    await w.hold(p)
    const headers = { ...req.headers, host: HOST }
    if (headers.origin) headers.origin = ORIGIN
    if (w.dropCookie(p)) delete headers.cookie
    const up = http.request({ host: '127.0.0.1', port: remote.port, method: req.method, path: req.url, headers }, r => { entry.status = r.statusCode; res.writeHead(r.statusCode, r.headers); r.pipe(res) })
    up.on('error', () => res.destroy())
    res.on('close', () => up.destroy())
    req.pipe(up)
  })
  await new Promise(r => proxy.listen(0, '127.0.0.1', r))
  w.origin = `https://127.0.0.1:${proxy.address().port}`
  const other = https.createServer(tls, (req, res) => {
    const to = new URL(req.url, 'https://x').searchParams.get('to') ?? '/chat'
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end(`<a id="go" href="${w.origin}${to.replace(/"/g, '%22')}">open</a>`)
  })
  await new Promise(r => other.listen(0, '127.0.0.1', r))
  w.other = `https://localhost:${other.address().port}`
  w.expire = () => { skew += SESSION_IDLE_MS + 3_600_000 }
  w.revoke = () => h.call('my-phone', 'POST', '/v1/remote/revoke', { all: true })
  w.probes = () => w.log.filter(e => e.path === PROBE && e.probe !== false).length
  w.close = async () => {
    for (const s of [proxy, other]) { s.closeAllConnections?.(); s.close() }
    await h.hub.close()
  }
  return w
}

// follow a link on the other site
async function follow(w, page, to = '/chat') {
  await page.goto(`${w.other}/?to=${encodeURIComponent(to)}`)
  w.log.length = 0
  await page.click('#go')
}
const at = (page, re) => page.waitForURL(re, { timeout: 10_000 })
const onLogin = /\/chat\/login(\?|$)/

for (const e of ENGINES) {
  const skip = !pw ? 'playwright-core missing' : !e.exe ? `no ${e.name} (set ${e.name === 'webkit' ? 'WEBKIT_PATH' : 'CHROME_PATH'})` : !haveSsl ? 'openssl missing' : false
  const run = async fn => {
    const w = await world()
    const browser = await e.type.launch({ executablePath: e.exe, headless: true, args: e.args ?? [] })
    try {
      const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, ignoreHTTPSErrors: true, serviceWorkers: 'block' })
      const page = await ctx.newPage()
      const signIn = () => page.goto(`${w.origin}/__signin`)
      await fn({ w, page, signIn })
    } finally {
      await browser.close()
      await w.close()
    }
  }

  test(`${e.name}: signed in, a link on another site opens /chat and ends in /chat without a passkey prompt`, { skip, timeout: 90_000 }, () => run(async ({ w, page, signIn }) => {
    await signIn()
    await follow(w, page)
    await sleep(1500)
    const first = w.log.find(x => x.path === '/chat')
    assert.equal(first.cookie, false, 'the cross-site navigation carried no Strict cookie')
    assert.equal(first.status, 302)
    assert.equal(new URL(page.url()).pathname, '/chat', JSON.stringify(w.log.slice(0, 8)))
    await page.locator('header').waitFor()
    assert.equal(w.probes() >= 1, true)
    assert.equal(w.log.filter(x => x.path.startsWith('/chat/login/')).length, 0, 'no passkey request')
    await page.goBack()
    assert.ok(!onLogin.test(page.url()), 'the jump replaced the login page in the history')
  }))

  test(`${e.name}: not signed in, expired and revoked sessions stay on the login page with one probe`, { skip, timeout: 90_000 }, () => run(async ({ w, page, signIn }) => {
    const stays = async what => {
      await follow(w, page)
      await at(page, onLogin)
      await sleep(1500)
      assert.match(page.url(), onLogin, what)
      assert.equal(w.log.filter(x => x.path === PROBE).length, 1, `${what}: one probe`)
      assert.equal(w.log.filter(x => x.path === '/chat/login').length, 1, `${what}: no loop`)
      assert.equal(await page.locator('#go').isEnabled(), true, what)
    }
    await stays('not signed in')
    await signIn(); w.expire()
    await stays('expired')
    await signIn(); await w.revoke()
    await stays('revoked')
  }))

  test(`${e.name}: /chat keeps sending the browser back: one jump, then the login page stays and Sign in works`, { skip, timeout: 90_000 }, () => run(async ({ w, page, signIn }) => {
    await signIn()
    w.dropCookie = p => p === '/chat'      // the page load never sees the cookie, the fetch does
    await follow(w, page)
    await sleep(2500)
    assert.match(page.url(), onLogin)
    assert.equal(w.log.filter(x => x.path === '/chat').length, 2, 'the link and one jump')
    assert.equal(w.log.filter(x => x.path === PROBE).length, 1)
    await page.click('#go')
    await sleep(500)
    assert.equal(w.log.filter(x => x.path === '/chat/login/options').length, 1, 'the button still starts a sign-in')
  }))

  test(`${e.name}: the Sign in button works while the probe is still waiting`, { skip, timeout: 90_000 }, () => run(async ({ w, page }) => {
    let release
    const held = new Promise(r => { release = r })
    w.hold = p => p === PROBE ? held : null
    await follow(w, page)
    await at(page, onLogin)
    await page.click('#go')
    await sleep(500)
    assert.equal(w.log.filter(x => x.path === '/chat/login/options').length, 1)
    release()
  }))

  test(`${e.name}: a second return within 15 s jumps again once /chat has loaded`, { skip, timeout: 90_000 }, () => run(async ({ w, page, signIn }) => {
    await signIn()
    for (const nth of ['first', 'second']) {
      await follow(w, page)
      await sleep(2000)
      assert.equal(new URL(page.url()).pathname, '/chat', nth)
    }
  }))

  test(`${e.name}: the way back keeps the thread, after the jump and after Sign in`, { skip, timeout: 90_000 }, () => run(async ({ w, page, signIn }) => {
    const hash = '#/peer/pc%2Fdev'
    const there = u => u.pathname === '/chat' && u.hash === hash
    await follow(w, page, '/chat' + hash)      // signed out: the login page, with the hash the redirect kept
    await at(page, u => u.pathname === '/chat/login')
    await sleep(500)
    await page.route('**/chat/login/options', r => r.fulfill({ json: { challenge_id: 'c', options: { challenge: 'AAAA', rpId: '127.0.0.1', timeout: 1000 } } }))
    await page.route('**/chat/login/verify', r => r.fulfill({ json: {} }))
    await page.evaluate(() => { const b = new ArrayBuffer(1); Object.defineProperty(CredentialsContainer.prototype, 'get', { configurable: true, value: async () => ({ id: 'x', response: { clientDataJSON: b, authenticatorData: b, signature: b } }) }) })
    const second = await page.context().newPage()
    await second.goto(`${w.origin}/__signin`)      // the cookie the sign-in would set
    await page.click('#go')
    await at(page, there)
    await follow(w, page, '/chat' + hash)      // signed in: the jump
    await at(page, there)
  }))

  test(`${e.name}: a next with dot segments or another page than the hub sends ends in /chat`, { skip, timeout: 90_000 }, () => run(async ({ w, page, signIn }) => {
    await signIn()
    for (const next of ['/chat/../v1/config/pending', '/chat/config/../../v1/config/pending', '/chat/%2e%2e/v1/config/pending', '/chat/config/%2e%2e/enroll', '/chat/enroll']) {
      await page.evaluate(() => { try { sessionStorage.clear() } catch {} })
      w.log.length = 0
      await page.goto(`${w.origin}/chat/login?next=${encodeURIComponent(next)}`)
      await sleep(1500)
      assert.equal(new URL(page.url()).pathname, '/chat', next)
      assert.equal(w.log.filter(x => x.path.startsWith('/v1/config') || x.path === '/chat/enroll').length, 0, next)
    }
  }))

  test(`${e.name}: the "next" path is kept and a hostile next stays refused`, { skip, timeout: 90_000 }, () => run(async ({ w, page, signIn }) => {
    await signIn()
    await follow(w, page, '/chat/config?id=abc123')
    await at(page, /\/chat\/config\?id=abc123$/)
    for (const next of [`${w.other}/x`, `//${new URL(w.other).host}/x`, '/chat//evil', '/v1/agentd/machines', 'javascript:alert(1)']) {
      await page.evaluate(() => sessionStorage.clear())
      await page.goto(`${w.origin}/chat/login?next=${encodeURIComponent(next)}`)
      await at(page, u => u.pathname === '/chat')
      assert.equal(new URL(page.url()).origin, w.origin, next)
    }
  }))
}
