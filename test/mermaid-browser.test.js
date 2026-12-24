// Real-browser test of the mermaid diagrams in the chat (Chromium, and WebKit when installed) against a real hub.
// https://phone.test is reached through a local CONNECT proxy -> self-signed TLS -> the hub's remote listener, so
// the page is a secure context with the hub's real headers, and every request the browser makes goes through the
// proxy (anything that is not phone.test is logged and refused: that is the "no request leaves" check).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { startHub, tmpDir } from './helpers.js'
import { chatPage, CHAT_PAGE_HEADERS } from '../hub/chat.js'
import * as diagram from '../hub/diagram.js'

const HOST = 'phone.test'
let pw = null
try { pw = await import('playwright-core') } catch { /* optional */ }

// Playwright's own browser first; else what is installed (CHROME_PATH, a system Chrome, an other WebKit build in the cache).
function fallbacks(name) {
  if (name === 'chromium') return [process.env.CHROME_PATH, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']
  const cache = path.join(os.homedir(), process.platform === 'darwin' ? 'Library/Caches/ms-playwright' : '.cache/ms-playwright')
  try { return fs.readdirSync(cache).filter(d => /^webkit-\d+$/.test(d)).sort().reverse().map(d => path.join(cache, d, 'pw_run.sh')) } catch { return [] }
}
async function launch(name) {
  if (!pw) return null
  for (const executablePath of [undefined, ...fallbacks(name).filter(p => p && fs.existsSync(p))]) {
    try { return await pw[name].launch(executablePath ? { executablePath } : {}) } catch { /* next */ }
  }
  return null
}
const openssl = spawnSync('openssl', ['version']).status === 0

async function setup(name) {
  const browser = await launch(name)
  if (!browser) return null
  const h = await startHub({ nodes: { phone: { trust: 'auto' }, pc: { trust: 'auto' } } })
  const reg = await h.call('pc', 'POST', '/v1/register', { session: 'dev', session_id: 'sid-pc-dev' })
  const hd = { 'x-mesh-token': reg.body.token, 'x-mesh-session-id': 'sid-pc-dev' }
  const phone = await h.call('phone', 'POST', '/v1/register', { session: 'mobile', session_id: 'web-1', chat: true, poll_wait_s: 0 })
  assert.equal(phone.status, 200, JSON.stringify(phone.body))
  const send = async text => { const r = await h.call('pc', 'POST', '/v1/send', { from_session: 'dev', to: 'phone/mobile', text }, hd); assert.equal(r.status, 200, JSON.stringify(r.body)) }

  const dir = tmpDir('mmd-cert-')
  const ossl = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', `/CN=${HOST}`, '-addext', `subjectAltName=DNS:${HOST}`,
    '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem')], { encoding: 'utf8' })
  assert.equal(ossl.status, 0, ossl.stderr)
  const seen = [], left = [], opt = { inline: false }
  const up = new URL(h.phoneUrl)
  const tlsServer = https.createServer({ key: fs.readFileSync(path.join(dir, 'k.pem')), cert: fs.readFileSync(path.join(dir, 'c.pem')) }, (req, res) => {
    seen.push(req.url.split('?')[0])
    // the inline variant of the page (chatPage + CHAT_PAGE_HEADERS): same /v1 routes, so only the document differs
    if (opt.inline && req.url === '/chat') { res.writeHead(200, diagram.withDiagramFrame(CHAT_PAGE_HEADERS, `https://${HOST}`)); return res.end(chatPage()) }
    const r = http.request({ host: up.hostname, port: up.port, method: req.method, path: req.url, headers: req.headers }, x => { res.writeHead(x.statusCode, x.headers); x.pipe(res) })
    r.on('error', () => res.destroy())
    res.on('close', () => r.destroy())
    req.pipe(r)
  })
  await new Promise(r => tlsServer.listen(0, '127.0.0.1', r))
  const socks = new Set()
  const proxy = http.createServer((req, res) => { left.push(req.url); res.writeHead(403); res.end() })
  proxy.on('connect', (req, sock, head) => {
    socks.add(sock); sock.on('error', () => {})
    if (req.url !== `${HOST}:443`) { left.push(req.url); return sock.end('HTTP/1.1 403 Forbidden\r\n\r\n') }
    const out = net.connect(tlsServer.address().port, '127.0.0.1', () => { sock.write('HTTP/1.1 200 Connection Established\r\n\r\n'); out.write(head); out.pipe(sock); sock.pipe(out) })
    socks.add(out); out.on('error', () => sock.destroy())
  })
  await new Promise(r => proxy.listen(0, '127.0.0.1', r))

  const errors = [], requests = [], dialogs = [], consoleLines = []
  const open = async ({ width = 390, height = 800, scheme = 'light', hash = '#/peer/pc%2Fdev', touch = false, init = null, storage = null } = {}) => {
    const context = await browser.newContext({ proxy: { server: `http://127.0.0.1:${proxy.address().port}` }, ignoreHTTPSErrors: true, viewport: { width, height }, colorScheme: scheme,
      ...(touch ? { hasTouch: true } : {}), ...(storage ? { storageState: storage } : {}), serviceWorkers: 'allow' })
    // the page takes over the registration the messages were sent to
    await context.addInitScript(c => { if (location.protocol === 'https:' && window === top && !localStorage.getItem('agentMeshChat.v1')) localStorage.setItem('agentMeshChat.v1', c) }, JSON.stringify({ session_id: 'web-1', token: phone.body.token }))
    if (init) await context.addInitScript(init)
    const page = await context.newPage()
    page.on('pageerror', e => errors.push(String(e)))
    page.on('dialog', d => { dialogs.push(d.message()); d.dismiss() })
    page.on('console', m => consoleLines.push(`${m.type()} ${m.text()}`))
    context.on('request', r => requests.push(r.url()))
    await page.goto(`https://${HOST}/chat${hash}`)
    return page
  }
  const close = async () => {
    await browser.close()
    for (const s of socks) s.destroy()
    proxy.close(); tlsServer.closeAllConnections(); tlsServer.close()
    await h.stop()
  }
  return { h, send, open, close, seen, left, opt, errors, requests, dialogs, consoleLines, hd }
}

const fence = src => '```mermaid\n' + src + '\n```'
const KINDS = {
  flow: 'flowchart TD\n  A[開始：讀取設定] --> B{設定是否正確？}\n  B -->|是| C[啟動代理伺服器]\n  B -->|否| D[顯示錯誤訊息並停止]\n  C --> E((完成))',
  sequence: 'sequenceDiagram\n  participant P as 手機\n  participant H as 中樞\n  P->>H: 傳送訊息\n  H-->>P: 回覆已收到',
  state: 'stateDiagram-v2\n  [*] --> 閒置\n  閒置 --> 執行中: 收到任務\n  執行中 --> [*]',
  er: 'erDiagram\n  SESSION ||--o{ MESSAGE : "傳送"\n  SESSION {\n    string name\n  }',
  pie: 'pie title 磁碟用量\n  "照片" : 45\n  "程式" : 30\n  "其他" : 25',
  gantt: 'gantt\n  title 本週工作\n  dateFormat YYYY-MM-DD\n  section 開發\n  設計 :a1, 2026-12-21, 2d\n  測試 :after a1, 3d',
}
const decode = src => src.startsWith('data:image/svg+xml') ? decodeURIComponent(src.slice(src.indexOf(',') + 1)) : null

// Scroll every diagram card near the viewport until each one is a picture (or failed).
async function settle(page, count) {
  await page.waitForFunction(n => document.querySelectorAll('.md-mmd').length >= n, count, { timeout: 15_000 })
  for (let i = 0; i < count; i++) {
    await page.evaluate(k => document.querySelectorAll('.md-mmd')[k].scrollIntoView({ block: 'center' }), i)
    await page.waitForFunction(k => { const c = document.querySelectorAll('.md-mmd')[k]; return c.querySelector('.mmd-pic img') || c.querySelector('.mmd-msg') }, i, { timeout: 30_000 })
  }
}

// Labels inside their boxes and inside the picture, measured on the SVG in a page of its own (not the app page).
async function clipped(page, svg) {
  const probe = await page.context().browser().newPage()
  try {
    await probe.setContent(`<!doctype html><body style="margin:0">${svg}`)
    return await probe.evaluate(() => {
      const root = document.querySelector('svg'), R = root.getBoundingClientRect(), bad = []
      const inside = (a, b) => a.left >= b.left - 1.5 && a.right <= b.right + 1.5 && a.top >= b.top - 1.5 && a.bottom <= b.bottom + 1.5
      for (const t of root.querySelectorAll('text')) { if (t.textContent.trim() && !inside(t.getBoundingClientRect(), R)) bad.push('out of picture: ' + t.textContent) }
      for (const n of root.querySelectorAll('g.node')) {
        const shape = n.querySelector('rect, polygon, circle'), label = n.querySelector('.label text')
        if (shape && label && !inside(label.getBoundingClientRect(), shape.getBoundingClientRect())) bad.push('out of box: ' + label.textContent)
      }
      return bad
    })
  } finally { await probe.close() }
}

for (const name of ['chromium', 'webkit']) {
  const ready = openssl && await launch(name).then(b => b ? b.close().then(() => true) : false)
  const skip = ready ? false : `${name}, playwright-core or openssl not installed`
  const run = (title, fn) => test(`mermaid ${name}: ${title}`, { skip, timeout: 120_000 }, async () => {
    const s = await setup(name)
    try { await fn(s) } catch (e) {
      console.log(`# page errors: ${s.errors.join(' | ')}\n# console: ${s.consoleLines.slice(-12).join(' | ')}\n# seen: ${s.seen.join(' ')}\n# left: ${s.left.join(' ')}`)
      throw e
    } finally { await s.close() }
  })

  run('flowchart, sequence, state, ER, pie, gantt with zh-TW labels become pictures that are not cut; one sandboxed frame', async s => {
    for (const k of Object.values(KINDS)) await s.send(fence(k))
    const page = await s.open()
    await settle(page, 6)
    const cards = await page.evaluate(() => [...document.querySelectorAll('.md-mmd')].map(c => {
      const img = c.querySelector('.mmd-pic img'), r = img && img.getBoundingClientRect(), cr = c.getBoundingClientRect()
      return { ok: c.classList.contains('mmd-ok'), src: img && img.src, natural: img && img.naturalWidth, w: r && r.width, h: r && r.height, cw: cr.width, codeShown: c.querySelector('pre').offsetParent !== null }
    }))
    assert.equal(cards.length, 6)
    const labels = ['開始', '手機', '閒置', '傳送', '照片', '設計']
    for (let i = 0; i < 6; i++) {
      const c = cards[i], kind = Object.keys(KINDS)[i]
      assert.equal(c.ok, true, `${kind} drawn`)
      assert.equal(c.codeShown, false, `${kind}: source hidden`)
      assert.ok(c.natural > 0 && c.h > 40 && c.w <= c.cw + 1, `${kind}: sized to the card (${JSON.stringify([c.natural, c.w, c.h, c.cw])})`)
      const svg = decode(c.src)
      assert.ok(svg, `${kind}: a data: SVG`)
      assert.ok(svg.includes(labels[i]), `${kind}: has its zh-TW label`)
      assert.ok(!/<foreignObject/i.test(svg), `${kind}: no foreignObject (lost inside an <img>)`)
      assert.deepEqual(await clipped(page, svg), [], `${kind}: labels not cut`)
    }
    const dom = await page.evaluate(() => ({ frames: [...document.querySelectorAll('iframe')].map(f => [f.getAttribute('sandbox'), f.getAttribute('src')]),
      svgInPage: document.querySelectorAll('.md svg').length, mermaidInPage: typeof window.mermaid, overflow: document.documentElement.scrollWidth - innerWidth }))
    assert.deepEqual(dom.frames, [['allow-scripts', '/chat/diagram']])
    assert.equal(dom.svgInPage, 0, 'Mermaid output never enters the page DOM as markup')
    assert.equal(dom.mermaidInPage, 'undefined', 'Mermaid never runs in the page')
    assert.ok(dom.overflow <= 0, 'no sideways scroll at 390 px')
    assert.deepEqual(s.left, [])
    assert.deepEqual(s.errors, [])
    assert.equal(s.seen.filter(p => p.startsWith('/chat/vendor/')).length, 1, 'the file is fetched once')
  })

  run('nothing is loaded without a diagram, and an open fence stays code', async s => {
    await s.send('plain text and a block\n```js\nlet a = 1\n```')
    await s.send('```mermaid\nflowchart TD\n  A --> B')
    const page = await s.open()
    await page.locator('.md-pre', { hasText: 'A --> B' }).waitFor({ timeout: 15_000 })
    await page.waitForTimeout(800)
    assert.equal(await page.locator('iframe').count(), 0)
    assert.equal(await page.locator('.md-mmd, .mmd-msg').count(), 0)
    assert.deepEqual(s.seen.filter(p => p.startsWith('/chat/diagram') || p.startsWith('/chat/vendor/')), [])
    await s.send(fence('flowchart TD\n  C --> D'))      // the fence closes: only now the frame and the file are loaded
    await page.locator('.md-mmd .mmd-pic img').waitFor({ timeout: 30_000 })
    assert.equal(s.seen.filter(p => p.startsWith('/chat/vendor/')).length, 1)
  })

  run('a broken diagram keeps the code with one line; the next one is still drawn', async s => {
    await s.send(fence('flowchart TD\n  A[[[ --> '))
    await s.send(fence('flowchart TD\n  A --> B'))
    const page = await s.open()
    await settle(page, 2)
    const bad = page.locator('.md-mmd').first()
    assert.equal(await bad.locator('.mmd-msg').textContent(), 'Diagram could not be drawn')
    assert.equal(await bad.locator('pre').isVisible(), true)
    assert.equal(await bad.locator('img').count(), 0)
    assert.equal(await page.locator('.md-mmd').nth(1).locator('.mmd-pic img').count(), 1)
    assert.deepEqual(s.errors, [])
  })

  run('hostile sources: no request leaves and no script runs', async s => {
    const hostile = [
      'flowchart TD\n  A["<script>parent.__pwned=1;fetch(\'https://evil.test/s\')</script><img src=\'https://evil.test/i.png\' onerror=\'alert(1)\'>"] --> B',
      'flowchart TD\n  A --> B\n  click A call alert(1)\n  click B href "javascript:alert(2)" _blank',
      '%%{init: {"securityLevel":"loose","htmlLabels":true,"flowchart":{"htmlLabels":true},"secure":[]}}%%\nflowchart TD\n  A["<img src=\'https://evil.test/init.png\' onerror=\'alert(3)\'>"] --> B\n  click A "javascript:alert(4)"',
      '%%{init: {"themeCSS":"@import url(https://evil.test/a.css); .node rect{fill:url(https://evil.test/b.svg#x)}","fontFamily":"x;background:url(https://evil.test/f)","themeVariables":{"fontFamily":"\'x\'; } @font-face{font-family:x;src:url(https://evil.test/font.woff)} a{"}}}%%\nflowchart TD\n  A[text] --> B',
      'flowchart TD\n  A@{ img: "https://evil.test/shape.png", label: "x", w: 60, h: 60 } --> B',
      'sequenceDiagram\n  participant A\n  link A: x @ javascript:alert(5)\n  A->>A: <img src=https://evil.test/seq.png>',
    ]
    for (const k of hostile) await s.send(fence(k))
    const page = await s.open()
    await settle(page, hostile.length)
    await page.waitForTimeout(1000)
    const got = await page.evaluate(() => ({ pwned: window.__pwned, imgs: [...document.querySelectorAll('.mmd-pic img')].map(i => i.src), scripts: document.querySelectorAll('.md script, .md svg, .md iframe').length }))
    assert.equal(got.pwned, undefined)
    assert.equal(got.scripts, 0)
    assert.ok(got.imgs.every(u => u.startsWith('data:image/svg+xml')), 'pictures are data: URLs only')
    for (const u of got.imgs) assert.ok(!/<script|<foreignObject|javascript:/i.test(decode(u)), `the init directive did not loosen the output: ${decode(u).slice(0, 300)}`)
    // a tap on a picture opens it full screen; nothing inside can be clicked through to
    if (got.imgs.length) { await page.locator('.mmd-pic').first().click(); await page.locator('.mmdbox img').waitFor() }
    assert.deepEqual(s.left, [], 'no request left the page')
    assert.deepEqual(s.requests.filter(u => !u.startsWith(`https://${HOST}/`) && !u.startsWith('data:') && !u.startsWith('blob:')), [])
    assert.deepEqual(s.dialogs, [])
    assert.deepEqual(s.errors, [])
  })

  run('card: source switch, copy text, full screen with zoom and Close, Back, theme change', async s => {
    await s.send(fence(KINDS.flow))
    const page = await s.open({ width: 375, touch: true })
    await settle(page, 1)
    const card = page.locator('.md-mmd')
    await card.locator('.mmd-src').click()
    assert.equal(await card.locator('pre').isVisible(), true)
    assert.equal(await card.locator('.mmd-pic').isVisible(), false)
    await card.locator('.mmd-src').click()
    assert.equal(await card.locator('.mmd-pic').isVisible(), true)
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: t => { window.__copied = t; return Promise.resolve() } } }))
    await card.locator('.md-copy').click()
    assert.equal(await page.evaluate(() => window.__copied), KINDS.flow)

    await card.locator('.mmd-pic').click()
    const box = page.locator('.mmdbox')
    await box.locator('img').waitFor()
    const width = () => box.locator('img').evaluate(i => i.getBoundingClientRect().width)
    const before = await width()
    // two pointers moving apart = pinch zoom
    await box.evaluate(b => {
      const at = (type, id, x) => b.dispatchEvent(new PointerEvent(type, { pointerId: id, clientX: x, clientY: 300, bubbles: true, isPrimary: id === 1 }))
      at('pointerdown', 1, 150); at('pointerdown', 2, 200); at('pointermove', 1, 75); at('pointermove', 2, 275); at('pointerup', 1, 75); at('pointerup', 2, 275)
    })
    assert.ok(await width() > before * 1.8, `zoomed: ${before} -> ${await width()}`)
    const close = await box.locator('button').boundingBox()
    assert.ok(close.width >= 44 && close.height >= 44)
    await box.locator('button').click()
    await page.locator('.mmdbox').waitFor({ state: 'detached' })
    assert.equal(await card.locator('.mmd-pic img').count(), 1)

    await card.locator('.mmd-pic').click()
    await box.waitFor()
    await page.goBack()
    await page.locator('.mmdbox').waitFor({ state: 'detached' })
    assert.ok(page.url().endsWith('#/peer/pc%2Fdev'), page.url())

    const light = await card.locator('.mmd-pic img').getAttribute('src')
    await page.emulateMedia({ colorScheme: 'dark' })
    await page.waitForFunction(old => { const i = document.querySelector('.md-mmd .mmd-pic img'); return i && i.getAttribute('src') !== old }, light, { timeout: 15_000 })
    assert.deepEqual(s.errors, [])
  })

  run('light theme: the bar of a shown diagram has the page colours; dark and the Source view keep the code colours', async s => {
    await s.send(fence(KINDS.flow))
    const colours = page => page.locator('.md-mmd').evaluate(c => ({ bar: getComputedStyle(c).backgroundColor, src: getComputedStyle(c.querySelector('.mmd-src')).color, copy: getComputedStyle(c.querySelector('.md-copy')).color }))
    const shot = async (page, id) => { if (process.env.MMD_SHOTS) await page.screenshot({ path: `${process.env.MMD_SHOTS}/${name}-${id}.png` }) }
    const card = 'rgb(255, 255, 255)', muted = 'rgb(110, 110, 115)', codeMuted = 'rgb(152, 152, 159)'
    const light = await s.open()
    await settle(light, 1)
    await shot(light, 'light')
    assert.deepEqual(await colours(light), { bar: card, src: muted, copy: muted })
    await light.locator('.mmd-src').click()
    await shot(light, 'light-source')
    assert.deepEqual(await colours(light), { bar: 'rgb(28, 28, 30)', src: codeMuted, copy: codeMuted })
    const dark = await s.open({ scheme: 'dark' })
    await settle(dark, 1)
    await shot(dark, 'dark')
    assert.deepEqual(await colours(dark), { bar: 'rgb(44, 44, 46)', src: codeMuted, copy: codeMuted })
  })

  run('a redraw of the feed does not flash or move the reader', async s => {
    await s.send(fence(KINDS.flow))
    for (let i = 0; i < 30; i++) await s.send(`line ${i}`)
    await s.send(fence(KINDS.sequence))
    for (let i = 30; i < 40; i++) await s.send(`line ${i}`)
    const page = await s.open()
    await settle(page, 2)
    await page.locator('.bubble', { hasText: 'line 12' }).evaluate(e => e.scrollIntoView({ block: 'start' }))
    await page.waitForTimeout(500)
    const top = () => page.locator('.bubble', { hasText: 'line 12' }).evaluate(e => e.getBoundingClientRect().top)
    const before = await top()
    // every child change of the view: is there ever a diagram card without its picture?
    await page.evaluate(() => {
      window.__flash = 0; window.__draws = 0
      new MutationObserver(() => { window.__draws++; queueMicrotask(() => { for (const c of document.querySelectorAll('.md-mmd')) if (!c.querySelector('.mmd-pic img')) window.__flash++ }) }).observe(document.querySelector('.bubble').closest('[id]'), { childList: true })
    })
    await s.send('a new message while reading above')
    await page.locator('.bubble', { hasText: 'a new message while reading above' }).waitFor({ state: 'attached', timeout: 10_000 })
    await page.waitForTimeout(500)
    assert.ok(await page.evaluate(() => window.__draws) > 0, 'the view was redrawn')
    assert.equal(await page.evaluate(() => window.__flash), 0)
    assert.ok(Math.abs(await top() - before) <= 2, `moved ${await top() - before}px`)
  })

  run('a frame that does not answer is replaced after the time limit', async s => {
    await s.send(fence('flowchart TD\n  A --> B'))
    const page = await s.open({ hash: '' })
    await page.evaluate(() => { MMD_MS = 1500; MMD_LOAD_MS = 8000 })
    // the frame script is served, but swallows the request to draw
    await page.context().route('**/chat/diagram.js', r => r.fulfill({ status: 200, contentType: 'text/javascript', body: 'parent.postMessage({ ready: true }, "*")' }))
    await page.evaluate(() => { location.hash = '#/peer/pc%2Fdev' })
    await page.locator('iframe.mmd-frame').waitFor({ state: 'attached' })
    await page.waitForTimeout(300)
    // an answer that does not come from the frame is ignored
    await page.evaluate(() => { for (let id = 1; id < 6; id++) window.postMessage({ id, svg: '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>', w: 9, h: 9 }, '*') })
    await page.locator('.md-mmd .mmd-msg').waitFor({ timeout: 15_000 })
    assert.equal(await page.locator('.md-mmd img').count(), 0)
    assert.equal(await page.locator('iframe').count(), 0, 'the stuck frame is gone')
    assert.equal(await page.locator('.md-mmd pre').isVisible(), true)
  })

  run('the inline page variant draws too', async s => {
    s.opt.inline = true
    await s.send(fence(KINDS.flow))
    const page = await s.open()
    await settle(page, 1)
    assert.equal(await page.locator('.md-mmd .mmd-pic img').count(), 1)
    assert.equal(await page.locator('script:not([src])').count() > 0, true, 'this was the inline page')
    assert.deepEqual(s.left, [])
    assert.deepEqual(s.errors, [])
  })

  run('a report in markdown draws its diagram', async s => {
    const r = await s.h.call('pc', 'POST', '/v1/reports', { session: 'dev', title: 'Diagram report', body: '# Plan\n\n' + fence(KINDS.state), format: 'markdown' }, s.hd)
    assert.equal(r.status, 200, JSON.stringify(r.body))
    const page = await s.open({ hash: `#/reports/${r.body.report_id}` })
    await settle(page, 1)
    assert.equal(await page.locator('.md-mmd .mmd-pic img').count(), 1)
    assert.deepEqual(s.left, [])
    assert.deepEqual(s.errors, [])
  })

  const loaded = s => s.seen.filter(p => p.startsWith('/chat/diagram') || p.startsWith('/chat/vendor/'))
  // every card near the viewport once, so that anything that draws by itself has started
  async function visit(page, count) {
    await page.waitForFunction(n => document.querySelectorAll('.md-mmd').length >= n, count, { timeout: 15_000 })
    for (let i = 0; i < count; i++) {
      await page.evaluate(k => document.querySelectorAll('.md-mmd')[k].scrollIntoView({ block: 'center' }), i)
      await page.waitForTimeout(300)
    }
  }
  // the frame loads but never answers: a draw that does not end, as when it froze the page
  const hang = page => page.context().route('**/chat/diagram.js', r => r.fulfill({ status: 200, contentType: 'text/javascript', body: 'parent.postMessage({ ready: true }, "*")' }))
  const card = (page, i = 0) => page.locator('.md-mmd').nth(i)
  const marks = page => page.evaluate(() => localStorage.getItem('agentMeshMmd.started'))
  const unmarked = page => page.waitForFunction(() => localStorage.getItem('agentMeshMmd.started') === '[]', null, { timeout: 15_000 })
  const within = (p, ms) => Promise.race([p.then(() => true, () => false), new Promise(r => setTimeout(r, ms, false))])
  // the longest time without an animation frame over the next ms
  const gap = (page, ms = 2000) => page.evaluate(ms => new Promise(done => {
    let last = performance.now(), worst = 0
    const end = last + ms, tick = () => { const now = performance.now(); worst = Math.max(worst, now - last); last = now; if (now < end) requestAnimationFrame(tick); else done(Math.round(worst)) }
    requestAnimationFrame(tick)
  }), ms)
  // the frame script without its limits on the picture's styles: only the mark is left to protect the page
  const unlimited = context => context.route('**/chat/diagram.js', r => r.fulfill({ status: 200, contentType: 'text/javascript', body: diagram.DIAGRAM_JS.replace(/^.*\bcalm\(el\);.*$/m, '') }))
  // review 12-23: tiny dashes on a 9000px stroke. Drawn in under 100 ms, then painting stops the page.
  const stalling = 'flowchart TD\n  classDef c stroke-dasharray:' + (name === 'webkit' ? '0.00001' : '0.001') + ',stroke-width:9000px\n' +
    Array.from({ length: 140 }, (_, i) => `  a${i}((x)):::c`).join('\n')

  run('a picture that stalls the page costs one open: the next one shows the source and the button', async s => {
    await s.send(fence(stalling))
    const first = await s.open({ hash: '' }), context = first.context()
    await unlimited(context)
    await first.evaluate(() => { location.hash = '#/peer/pc%2Fdev' })
    await new Promise(r => setTimeout(r, 2000))
    const back = await within(first.evaluate(() => new Promise(r => requestAnimationFrame(() => r()))), 25_000)      // WebKit ends its stall (14 s), Chromium not
    let page
    if (back) {      // the stall ended: the mark must still be there. The next open is a new process (WebKit paints this one again)
      await new Promise(r => setTimeout(r, 2500))
      assert.equal(JSON.parse(await marks(first)).length, 1, 'a stall that ended is still a stall')
      const storage = await context.storageState()
      await within(context.close(), 10_000)
      page = await s.open({ storage })
    } else {
      await within(first.close(), 5000)
      page = await context.newPage()
      await page.goto(`https://${HOST}/chat#/peer/pc%2Fdev`)
    }
    await card(page).locator('.mmd-draw').waitFor({ timeout: 15_000 })
    assert.equal(await page.locator('.md-mmd img, iframe').count(), 0)
    let worst = await gap(page)      // WebKit may still be painting for the closed page: give that one more turn
    for (let i = 0; i < 2 && worst >= 500; i++) worst = await gap(page)
    assert.ok(worst < 500, `the thread is usable: ${worst} ms without a frame`)
    assert.equal(JSON.parse(await marks(page)).length, 1)
  })

  // review 12-23 F4: a part of the picture is painted too, so a stall then counts
  run('a stall while the picture is only partly in view keeps the mark', async s => {
    await s.send(fence('flowchart TD\n' + Array.from({ length: 12 }, (_, i) => `  a${i} --> a${i + 1}`).join('\n')))
    await s.send(Array.from({ length: 12 }, (_, i) => 'line ' + i).join('\n\n'))
    const page = await s.open(), img = card(page).locator('.mmd-pic img')
    await img.waitFor({ timeout: 15_000 })
    await page.waitForTimeout(2500)
    const seen = await img.evaluate(e => { const r = e.getBoundingClientRect(); return (Math.min(r.bottom, innerHeight) - Math.max(r.top, 0)) / r.height })
    assert.ok(seen > 0 && seen < 0.6, `the picture is partly in view: ${seen}`)
    assert.equal(JSON.parse(await marks(page)).length, 1, 'not seen whole yet')
    await page.evaluate(() => { const end = performance.now() + 1500; while (performance.now() < end); })      // the stall
    await img.evaluate(e => e.scrollIntoView({ block: 'center' }))
    await page.waitForTimeout(3000)
    assert.equal(JSON.parse(await marks(page)).length, 1)
    await page.reload()
    await card(page).locator('.mmd-draw').waitFor({ timeout: 15_000 })
  })

  run('the picture itself has no stroke, dash or filter that stalls painting', async s => {
    await s.send(fence(stalling))
    await s.send(fence('flowchart TD\n  classDef c stroke-width:30px,stroke-dasharray:0.01 0.02\n  a[one]:::c --> b[two]\n  style b stroke-width:9000px,stroke-dasharray:0.5\n  linkStyle 0 stroke-width:500px,stroke-dasharray:0.001\n  c[three] -.-> d[four]'))
    const page = await s.open()
    await settle(page, 2)
    for (const i of [0, 1]) {
      await card(page, i).scrollIntoViewIfNeeded()
      await card(page, i).locator('.mmd-pic img').waitFor({ timeout: 30_000 })
      // the styles the picture will be painted with
      const bad = await card(page, i).locator('.mmd-pic img').evaluate(img => {
        const doc = new DOMParser().parseFromString(decodeURIComponent(img.src.split(',')[1]), 'image/svg+xml')
        const el = document.body.appendChild(document.importNode(doc.documentElement, true))
        const out = { wide: 0, fine: 0, filter: 0, dashed: 0, seen: 0 }
        for (const n of el.querySelectorAll('path, line, rect, circle, polygon, text')) {
          const cs = getComputedStyle(n), dash = cs.strokeDasharray.split(/[\s,]+/).filter(t => t !== 'none').map(parseFloat)
          out.seen++
          if (parseFloat(cs.strokeWidth) > 20) out.wide++
          if (dash.some(v => v > 0 && v < 1)) out.fine++
          if (dash.some(v => v >= 1)) out.dashed++
          if (cs.filter !== 'none') out.filter++
        }
        el.remove()
        return out
      })
      assert.ok(bad.seen > 3, JSON.stringify(bad))
      assert.deepEqual([bad.wide, bad.fine, bad.filter], [0, 0, 0], `card ${i}: ${JSON.stringify(bad)}`)
      if (i === 1) assert.ok(bad.dashed > 0, 'ordinary dashes stay')
    }
    assert.ok(await gap(page) < 500, 'frames keep coming')
  })

  run('the type check stays quick on 30 messages of blank lines or of long lines', async s => {
    await s.send(fence('\n'.repeat(16_000) + 'flowchart TD'))
    const page = await s.open()
    await card(page).waitFor({ state: 'attached' })
    const took = await page.evaluate(() => {
      const hard = ['\n'.repeat(32_000), ' '.repeat(64_000), '---\n'.padEnd(64_000, '---x\n'), '%%{'.repeat(20_000), '%%{}%%'.repeat(10_000)]
      return hard.map(src => { const t0 = performance.now(); for (let i = 0; i < 30; i++) { mmdRefused(src + i); mmdAuto(src + i) } return Math.round(performance.now() - t0) })
    })
    assert.ok(took.every(ms => ms < 700), `ms for 30 messages each: ${took}`)
  })

  run('a normal flowchart draws by itself on the first, second and third open', async s => {
    await s.send(fence(KINDS.flow))
    const page = await s.open()
    for (let open = 1; open <= 3; open++) {
      if (open > 1) await page.reload()
      await card(page).locator('.mmd-pic img').waitFor({ timeout: 30_000 })
      await unmarked(page)
      assert.equal(await card(page).locator('.mmd-draw').count(), 0, `open ${open}`)
    }
    assert.deepEqual(s.errors, [])
  })

  run('a reload or a slow draw before the picture proved harmless leaves the mark', async s => {
    await s.send(fence(KINDS.flow))
    const page = await s.open()
    await card(page).locator('.mmd-pic img').waitFor({ timeout: 30_000 })
    await page.reload()      // within the 2 s
    await card(page).locator('.mmd-draw').waitFor({ timeout: 15_000 })

    // a draw that holds the thread and then ends well
    await page.context().route('**/chat/diagram.js', r => r.fulfill({ status: 200, contentType: 'text/javascript', body: diagram.DIAGRAM_JS.replace('window.mermaid.render(', 'for (var t = Date.now(); Date.now() - t < 2600;); window.mermaid.render(') }))
    await card(page).locator('.mmd-draw').click()
    await card(page).locator('.mmd-pic img').waitFor({ timeout: 30_000 })
    await page.waitForTimeout(3000)
    assert.equal(JSON.parse(await marks(page)).length, 1)
  })

  run('other types and large sources wait for a tap; a block diagram is never drawn', async s => {
    const sources = [
      'mindmap\n  root((根))\n    分支',
      'flowchart TD' + '\n  a --> b'.repeat(150),
      `flowchart TD\n  a["${'長'.repeat(4000)}"]`,
      'block-beta\n  columns 2\n  a b',
      // review 12-23: neither a directive nor quoted edge labels may get a width past the check
      'block-beta\n  a0 space:%%{x}%%1000000000 b',
      'block-beta\n  e0 -- "x(" --> b0 space:1000000000 c0 -- ")x" --> d0',
    ]
    for (const k of sources) await s.send(fence(k))
    const page = await s.open()
    await visit(page, sources.length)
    for (let i = 0; i < 3; i++) {
      assert.equal(await card(page, i).locator('.mmd-draw').textContent(), 'Draw diagram', `card ${i}`)
      assert.equal(await card(page, i).locator('pre').isVisible(), true, `card ${i}: source shown`)
      assert.equal(await card(page, i).locator('.md-copy').isVisible(), true)
    }
    for (let i = 3; i < 6; i++) {
      assert.equal(await card(page, i).locator('.mmd-msg').textContent(), 'Not drawn: block diagrams can freeze the page', `card ${i}`)
      assert.equal(await card(page, i).locator('.mmd-draw').count(), 0, `card ${i}: no button`)
      assert.equal(await card(page, i).locator('pre').isVisible(), true)
    }
    assert.equal(await page.locator('.md-mmd img, iframe').count(), 0)
    assert.deepEqual(loaded(s), [], 'nothing draws by itself')
    for (const i of [0, 1]) {
      await card(page, i).scrollIntoViewIfNeeded()
      await card(page, i).locator('.mmd-draw').click()
      await card(page, i).locator('.mmd-pic img').waitFor({ timeout: 30_000 })
      assert.equal(await card(page, i).locator('.mmd-draw').count(), 0)
    }
    assert.deepEqual(s.errors, [])
  })

  run('a block diagram the page does not recognise is refused by the frame', async s => {
    // a byte order mark before the front matter: the page does not know the type, mermaid reads a block diagram
    await s.send(fence('\uFEFF---\ntitle: t\n---\nblock-beta\n  columns 3\n  a space:1000000000 b'))
    const page = await s.open()
    await visit(page, 1)
    await card(page).locator('.mmd-draw').click()
    await card(page).locator('.mmd-msg').waitFor({ timeout: 30_000 })
    assert.equal(await card(page).locator('img').count(), 0)
  })

  run('a draw that never ended does not start again by itself', async s => {
    await s.send(fence(KINDS.flow))
    const page = await s.open({ hash: '' })
    await hang(page)
    const thread = '#/peer/pc%2Fdev'
    await page.evaluate(h => { location.hash = h }, thread)
    await page.locator('iframe.mmd-frame').waitFor({ state: 'attached' })
    await page.waitForTimeout(700)
    await page.context().unroute('**/chat/diagram.js')
    let from = s.seen.length
    await page.reload()
    await visit(page, 1)
    assert.equal(await card(page).locator('.mmd-draw').count(), 1, 'source and button')
    assert.equal(await page.locator('.md-mmd img, iframe').count(), 0)
    assert.deepEqual(loaded({ seen: s.seen.slice(from) }), [])

    // a tap marks it again: a second freeze costs one reload, not a loop
    await hang(page)
    await card(page).locator('.mmd-draw').click()
    await page.locator('iframe.mmd-frame').waitFor({ state: 'attached' })
    await page.waitForTimeout(700)
    await page.context().unroute('**/chat/diagram.js')
    await page.reload()
    await visit(page, 1)
    assert.equal(await card(page).locator('.mmd-draw').count(), 1)

    // a picture that did no harm takes the mark away
    await card(page).locator('.mmd-draw').click()
    await card(page).locator('.mmd-pic img').waitFor({ timeout: 30_000 })
    await unmarked(page)
    await page.reload()
    await visit(page, 1)
    await card(page).locator('.mmd-pic img').waitFor({ timeout: 30_000 })
  })

  run('a draw that ends in an error leaves no mark', async s => {
    await s.send(fence('flowchart TD\n  A[[[ --> '))
    const page = await s.open()
    await settle(page, 1)
    await page.reload()
    await settle(page, 1)
    assert.equal(await card(page).locator('.mmd-msg').count(), 1)
    assert.equal(await card(page).locator('.mmd-draw').count(), 0)
    assert.equal(await page.evaluate(() => localStorage.getItem('agentMeshMmd.started')), '[]')
  })

  run('without storage for the mark a diagram draws on tap only', async s => {
    await s.send(fence(KINDS.flow))
    const page = await s.open({ init: () => {
      const set = Storage.prototype.setItem
      Storage.prototype.setItem = function (k, v) { if (k === 'agentMeshMmd.started') throw new Error('QuotaExceededError'); return set.call(this, k, v) }
    } })
    await visit(page, 1)
    assert.deepEqual(loaded(s), [])
    await card(page).locator('.mmd-draw').click()
    await card(page).locator('.mmd-pic img').waitFor({ timeout: 30_000 })
    assert.deepEqual(s.errors, [])
  })

  run('a link in an HTML report cannot load another hub path', async s => {
    const body = `<a href="/v1/report-link-probe">${'<br>LINKLINKLINKLINKLINKLINK'.repeat(20)}</a>`
    const r = await s.h.call('pc', 'POST', '/v1/reports', { session: 'dev', title: 'Link report', body, format: 'html' }, s.hd)
    assert.equal(r.status, 200, JSON.stringify(r.body))
    const page = await s.open({ hash: `#/reports/${r.body.report_id}` })
    await page.locator('iframe.repframe').waitFor({ timeout: 15_000 })
    await page.frameLocator('iframe.repframe').locator('a').waitFor()
    await page.waitForTimeout(500)
    const box = await page.locator('iframe.repframe').boundingBox()
    await page.mouse.click(box.x + 100, box.y + Math.min(150, box.height / 2))
    await page.waitForTimeout(1500)
    assert.deepEqual(s.seen.filter(p => p === '/v1/report-link-probe'), [])
  })

  run('a tall picture is at most 70% of the screen; the full view shows all of it', async s => {
    await s.send(fence('flowchart TD\n' + Array.from({ length: 30 }, (_, i) => `  n${i} --> n${i + 1}`).join('\n')))
    const page = await s.open()
    await settle(page, 1)
    const img = card(page).locator('.mmd-pic img')
    const inline = await img.evaluate(i => ({ h: i.getBoundingClientRect().height, natural: i.naturalHeight, fit: getComputedStyle(i).objectFit, screen: innerHeight }))
    assert.ok(inline.natural > inline.screen, `a tall diagram (${inline.natural})`)
    assert.ok(inline.h <= inline.screen * 0.7 + 1, `inline height ${inline.h} of ${inline.screen}`)
    assert.equal(inline.fit, 'contain', 'the aspect ratio is kept')
    await card(page).locator('.mmd-pic').click()
    const box = page.locator('.mmdbox')
    await box.locator('img').waitFor()
    const full = await box.evaluate(b => { const i = b.querySelector('img').getBoundingClientRect(), r = b.getBoundingClientRect(); return [i.height, r.height, i.width, r.width] })
    assert.ok(full[0] <= full[1] + 1 && full[2] <= full[3] + 1, `whole picture in the full view: ${full}`)
  })
}
