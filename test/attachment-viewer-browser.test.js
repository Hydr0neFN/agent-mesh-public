// Real-browser test (Chromium and WebKit) of attachments in the installed app: text opens in an in-page viewer, nothing
// from a file runs, other files go to the share sheet, and outside the installed app the download stays. A fake hub
// serves the real page with the real CSP on 127.0.0.1 (a trusted origin); "installed" is navigator.standalone = true and
// the share sheet is a stub. SHOTS_DIR saves 390 px screenshots of the viewer. Skips cleanly without a browser.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { chatPageRemote, chatAppJs, chatAppCss, REMOTE_PAGE_HEADERS } from '../hub/chat.js'

const findChrome = () => [process.env.CHROME_PATH, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium'].find(p => p && fs.existsSync(p))
let pw = null
try { pw = await import('playwright-core') } catch { /* optional */ }
const sleep = ms => new Promise(r => setTimeout(r, ms))
const ENGINES = [
  { name: 'chromium', type: pw?.chromium, exe: findChrome(), args: ['--no-sandbox'] },
  { name: 'webkit', type: pw?.webkit, exe: process.env.WEBKIT_PATH && fs.existsSync(process.env.WEBKIT_PATH) ? process.env.WEBKIT_PATH : undefined },
]

const EVIL = '<img src="x" onerror="window.__pwned=1"><script>window.__pwned=2</script>'
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" onload="window.__pwned=3"><script>window.__pwned=4</script></svg>'
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
// header columns x rows = 40 200 cells: over the table limit, still quick to render without it
const WIDE = '# wide\n\n|' + 'h|'.repeat(200) + '\n|' + '-|'.repeat(200) + '\n' + '|\n'.repeat(200)
const FILES = [
  ['report.md', '# Night report\n\nAll **12** checks passed.\n\n- build\n- tests\n\n```\nnode --test "test/*.test.js"\n```\n\n' + EVIL + '\n\n[link](javascript:window.__pwned=5)\n'],
  ['page.html', '<!doctype html><title>x</title>' + EVIL],
  ['logo.svg', SVG],
  ['notes.txt', EVIL + '\nplain text'],
  ['paper.pdf', '%PDF-1.4 fake'],
  ['huge.log', 'x'.repeat(1048577)],
  ['shot.png', PNG],
  ['wide.md', WIDE],
]

async function startFakeHub() {
  const entries = []
  for (let i = 0; i < 30; i++) entries.push({ id: 'f' + i, dir: 'in', at: Date.now() - 100_000 + i, text: `filler message ${i}`, state: 'read' })
  entries.push({ id: 'm1', dir: 'in', at: Date.now() - 1000, text: 'Files from main', state: 'read',
    atts: FILES.map(([name, body], n) => ({ n, name, size: Buffer.byteLength(body), ...(name.endsWith('.png') ? { type: 'image/png' } : {}) })) })
  for (let i = 30; i < 45; i++) entries.push({ id: 'f' + i, dir: 'in', at: Date.now() - 500 + i, text: `filler message ${i}`, state: 'read' })
  const state = { blobDelay: 0, blobs: [] }
  const streams = new Set()
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1'), p = u.pathname
    const send = (type, body, extra = {}) => { res.writeHead(200, { 'content-type': type, ...extra }); res.end(body) }
    const json = (body, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
    if (p === '/chat') return send('text/html; charset=utf-8', chatPageRemote(), REMOTE_PAGE_HEADERS)
    if (p === '/chat/app.js') return send('application/javascript; charset=utf-8', chatAppJs())
    if (p === '/chat/app.css') return send('text/css; charset=utf-8', chatAppCss())
    if (p === '/v1/register') return json({ token: 'tok1', session_id: 'sid1', node: 'phone' })
    if (p === '/v1/peers') return json({ you: { node: 'phone' }, peers: [{ address: 'pc/dev', node: 'pc', session: 'dev', online: true, last_seen: Date.now() }] })
    if (p === '/v1/chat/threads') return json({ threads: [{ peer: 'pc/dev', last_text: 'hi', last_at: Date.now(), unread: 0 }] })
    if (p === '/v1/chat/sessions') return json({ sessions: {} })
    if (p === '/v1/chat/thread') return json({ entries })
    if (p === '/v1/chat/activity') return json({ peer: 'pc/dev', events: [], last_seq: 0, head_seq: 0, status: 'idle' })
    if (p === '/v1/chat/export') return send('text/markdown; charset=utf-8', '# pc/dev\n\nexported ' + EVIL + '\n', { 'content-disposition': 'attachment; filename="thread-pc-dev.md"' })
    if (p === '/v1/chat/stream' || p === '/v1/chat/asks/stream') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': ok\n\n'); streams.add(res); return }
    if (p === '/v1/blob') {
      state.blobs.push(FILES[Number(u.searchParams.get('n'))][0])
      await sleep(state.blobDelay)
      return send('application/octet-stream', FILES[Number(u.searchParams.get('n'))][1], { 'content-disposition': 'attachment' })
    }
    json({ error: 'not_found' }, 404)
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const stop = () => new Promise(r => { for (const s of streams) s.end(); server.closeAllConnections?.(); server.close(() => r()) })
  return { origin: `http://127.0.0.1:${server.address().port}`, state, stop }
}

// installed app, with a share sheet stub and a clipboard that records
function stubs({ standalone, canShare }) {
  if (standalone) Object.defineProperty(Navigator.prototype, 'standalone', { configurable: true, get: () => true })
  window.__shares = []; window.__shareError = ''; window.__shareHold = false; window.__copied = []
  Object.defineProperty(navigator, 'canShare', { configurable: true, value: () => canShare })
  Object.defineProperty(navigator, 'share', { configurable: true, value: async d => {
    window.__shares.push((d.files || []).map(f => [f.name, f.type, f.size]))
    const name = window.__shareError; window.__shareError = ''
    if (name) throw new DOMException('stub', name)
    if (window.__shareHold) await new Promise(r => { window.__release = r })
  } })
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async t => { window.__copied.push(t) } } })
}

for (const e of ENGINES) {
  const skip = !pw ? 'playwright-core missing' : !e.exe ? `no ${e.name} (set ${e.name === 'webkit' ? 'WEBKIT_PATH' : 'CHROME_PATH'})` : false
  const run = async (opts, fn) => {
    const hub = await startFakeHub()
    const browser = await e.type.launch({ executablePath: e.exe, headless: true, args: e.args ?? [] })
    try {
      const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, serviceWorkers: 'block', acceptDownloads: true, colorScheme: opts.scheme ?? 'light' })
      const page = await ctx.newPage()
      const errors = [], downloads = []
      page.on('pageerror', x => errors.push(String(x)))
      page.on('download', d => downloads.push(d.suggestedFilename()))
      await page.addInitScript(stubs, { standalone: opts.standalone !== false, canShare: opts.canShare !== false })
      await page.goto(`${hub.origin}/chat#/peer/pc%2Fdev`)
      const button = name => page.locator('.filebtn', { hasText: name })
      await button('report.md').waitFor({ timeout: 10_000 })
      await fn({ hub, page, button, downloads })
      assert.deepEqual(errors, [])
    } finally {
      await browser.close()
      await hub.stop()
    }
  }
  const box = page => page.locator('.filebox')
  const closed = page => box(page).waitFor({ state: 'detached', timeout: 5000 })

  test(`${e.name}: a file with HTML in it is shown as text and never runs`, { skip, timeout: 90_000 }, () => run({}, async ({ page, button, downloads }) => {
    const url = page.url()
    for (const [name, body] of FILES.slice(0, 4)) {
      await button(name).click()
      await box(page).waitFor({ timeout: 5000 })
      await sleep(200)
      const seen = await page.evaluate(() => ({ bad: document.querySelectorAll('.filebox img, .filebox script, .filebox svg, .filebox iframe, .filebox a[href^="javascript"]').length,
        text: document.querySelector('.filebox .fbody').textContent, pwned: window.__pwned ?? null }))
      assert.equal(seen.bad, 0, name)
      assert.equal(seen.pwned, null, name)
      if (name.endsWith('.md')) {
        assert.ok(seen.text.includes(EVIL), name)
        assert.equal(await page.locator('.filebox .md b').textContent(), '12', 'markdown is rendered')
      } else assert.equal(seen.text, body, name)
      await page.getByRole('button', { name: 'Close', exact: true }).click()
      await closed(page)
    }
    assert.equal(page.url(), url)
    assert.deepEqual(downloads, [])
  }))

  test(`${e.name}: Close, Back and Escape return to the same thread position with the composer text kept`, { skip, timeout: 90_000 }, () => run({}, async ({ page, button }) => {
    await page.fill('#input', 'half written')
    await button('notes.txt').scrollIntoViewIfNeeded()
    const where = () => page.evaluate(() => ({ top: document.getElementById('view').scrollTop, text: document.getElementById('input').value, hash: location.hash }))
    await sleep(300)
    const before = await where()
    assert.ok(before.top > 0)
    for (const way of ['close', 'back', 'escape']) {
      await button('notes.txt').focus()
      await page.keyboard.press('Enter')
      await box(page).waitFor({ timeout: 5000 })
      assert.equal(await page.evaluate(() => document.activeElement.getAttribute('data-f')), 'close', `${way}: focus on Close`)
      if (way === 'close') await page.keyboard.press('Enter')
      else if (way === 'back') await page.goBack()
      else await page.keyboard.press('Escape')
      await closed(page)
      await sleep(200)
      assert.deepEqual(await where(), before, way)
      assert.equal(await page.evaluate(() => document.activeElement.getAttribute('data-dl')?.split('|')[2]), 'notes.txt', `${way}: focus back`)
      assert.equal(await page.evaluate(() => !!(history.state && history.state.pic)), false, `${way}: no history entry left`)
    }
  }))

  test(`${e.name}: Copy and Share in the viewer; an image opens large in the page`, { skip, timeout: 90_000 }, () => run({}, async ({ page, button, downloads }) => {
    await button('notes.txt').click()
    await page.getByRole('button', { name: 'Copy', exact: true }).click()
    assert.deepEqual(await page.evaluate(() => window.__copied), [EVIL + '\nplain text'])
    await page.getByRole('button', { name: 'Share', exact: true }).click()
    assert.deepEqual(await page.evaluate(() => window.__shares), [[['notes.txt', 'text/plain', Buffer.byteLength(EVIL + '\nplain text')]]])
    await page.getByRole('button', { name: 'Close', exact: true }).click()
    await closed(page)
    await page.locator('img.thumb').click()
    await page.locator('.imgbox img').waitFor({ timeout: 5000 })
    await page.keyboard.press('Escape')
    await page.locator('.imgbox').waitFor({ state: 'detached', timeout: 5000 })
    assert.deepEqual(downloads, [])
  }))

  test(`${e.name}: other and large files go to the share sheet; a lost tap gets an Open button`, { skip, timeout: 90_000 }, () => run({}, async ({ page, button, downloads }) => {
    await button('paper.pdf').click()
    await page.waitForFunction(() => window.__shares.length === 1)
    await button('huge.log').click()
    await page.waitForFunction(() => window.__shares.length === 2)
    assert.deepEqual(await page.evaluate(() => window.__shares.map(s => s[0].slice(0, 2))), [['paper.pdf', 'application/pdf'], ['huge.log', 'text/plain']])
    assert.equal(await box(page).count(), 0)
    await page.evaluate(() => { window.__shareError = 'AbortError' })
    await button('paper.pdf').click()
    await page.waitForFunction(() => window.__shares.length === 3)
    await sleep(200)
    assert.equal(await box(page).count(), 0, 'a dismissed sheet is not a failure')
    await page.evaluate(() => { window.__shareError = 'NotAllowedError' })
    await button('paper.pdf').click()
    await page.getByRole('button', { name: 'Open', exact: true }).click()
    await closed(page)
    assert.equal(await page.evaluate(() => window.__shares.length), 5)
    assert.deepEqual(downloads, [])
  }))

  test(`${e.name}: a slow file does not open over another screen`, { skip, timeout: 90_000 }, () => run({}, async ({ hub, page, button }) => {
    hub.state.blobDelay = 600
    await button('notes.txt').click()
    await page.evaluate(() => { location.hash = '' })
    await sleep(1500)
    assert.equal(await box(page).count(), 0)
  }))

  test(`${e.name}: installed app without file sharing downloads as before`, { skip, timeout: 90_000 }, () => run({ canShare: false }, async ({ page, button, downloads }) => {
    const got = page.waitForEvent('download')
    await button('paper.pdf').click()
    await got
    assert.deepEqual(downloads, ['paper.pdf'])
    await button('notes.txt').click()
    await page.getByRole('button', { name: 'Save', exact: true }).waitFor({ timeout: 5000 })
  }))

  test(`${e.name}: in a browser tab a text file downloads as before`, { skip, timeout: 90_000 }, () => run({ standalone: false }, async ({ page, button, downloads }) => {
    const got = page.waitForEvent('download')
    await button('report.md').click()
    await got
    assert.deepEqual(downloads, ['report.md'])
    assert.equal(await box(page).count(), 0)
  }))

  test(`${e.name}: a thread export whose share call fails opens in the viewer`, { skip, timeout: 90_000 }, () => run({}, async ({ page, downloads }) => {
    await page.evaluate(() => { window.__shareError = 'NotAllowedError'; document.getElementById('exportbtn').click() })
    await box(page).waitFor({ timeout: 5000 })
    assert.equal(await page.locator('.filebox .fhead b').textContent(), 'thread-pc-dev.md')
    assert.equal(await page.evaluate(() => window.__pwned ?? null), null)
    assert.deepEqual(downloads, [])
  }))

  test(`${e.name}: a second tap while a file loads is ignored; a slow file never replaces or follows a picture`, { skip, timeout: 90_000 }, () => run({}, async ({ hub, page, button }) => {
    await page.locator('img.thumb').waitFor({ timeout: 5000 })
    hub.state.blobs.length = 0
    hub.state.blobDelay = 700
    await button('notes.txt').click()
    await button('notes.txt').click()
    await button('page.html').click()
    await box(page).waitFor({ timeout: 5000 })
    await sleep(1000)
    assert.deepEqual(hub.state.blobs, ['notes.txt'])
    await page.getByRole('button', { name: 'Close', exact: true }).click()
    await closed(page)
    await sleep(800)
    assert.equal(await box(page).count(), 0, 'nothing comes after Close')
    await button('notes.txt').click()
    await page.locator('img.thumb').click()
    await sleep(1500)
    assert.equal(await page.locator('.imgbox').count(), 1, 'the picture stays')
    assert.equal(await box(page).count(), 0)
    await page.keyboard.press('Escape')
    await button('notes.txt').click()
    await page.locator('img.thumb').click()
    await page.keyboard.press('Escape')
    await sleep(1500)
    assert.equal(await box(page).count(), 0, 'not after the picture was closed either')
  }))

  test(`${e.name}: a tap during a share is ignored and InvalidStateError never downloads`, { skip, timeout: 90_000 }, () => run({}, async ({ hub, page, button, downloads }) => {
    await page.locator('img.thumb').waitFor({ timeout: 5000 })
    await page.evaluate(() => { window.__shareError = 'InvalidStateError' })
    await button('paper.pdf').click()
    await page.waitForFunction(() => window.__shares.length === 1)
    await sleep(500)
    assert.deepEqual(downloads, [])
    await page.evaluate(() => { window.__shareHold = true })
    await button('paper.pdf').click()
    await page.waitForFunction(() => window.__shares.length === 2)
    hub.state.blobs.length = 0
    await button('paper.pdf').click()
    await sleep(500)
    assert.equal(await page.evaluate(() => window.__shares.length), 2)
    assert.deepEqual(hub.state.blobs, [])
    await page.evaluate(() => { window.__shareHold = false; window.__release() })
    await button('paper.pdf').click()
    await page.waitForFunction(() => window.__shares.length === 3)
    assert.deepEqual(downloads, [])
  }))

  test(`${e.name}: a markdown table over the size limit shows the file as plain text`, { skip, timeout: 90_000 }, () => run({}, async ({ page, button }) => {
    await button('wide.md').click()
    await box(page).waitFor({ timeout: 20_000 })
    assert.equal(await page.locator('.filebox table').count(), 0)
    assert.equal(await page.locator('.filebox pre.ftext').textContent(), WIDE)
  }))

  test(`${e.name}: focus does not move to the composer behind the viewer`, { skip, timeout: 90_000 }, () => run({}, async ({ page, button }) => {
    const tryComposer = () => page.evaluate(() => { document.getElementById('input').focus(); return document.activeElement.id === 'input' })
    await button('notes.txt').click()
    await box(page).waitFor({ timeout: 5000 })
    assert.equal(await tryComposer(), false)
    await page.getByRole('button', { name: 'Close', exact: true }).click()
    await closed(page)
    assert.equal(await tryComposer(), true, 'and works again after Close')
  }))

  for (const scheme of ['light', 'dark']) {
    test(`${e.name}: viewer screenshot, ${scheme}`, { skip: skip || (process.env.SHOTS_DIR ? false : 'set SHOTS_DIR'), timeout: 90_000 }, () => run({ scheme }, async ({ page, button }) => {
      await button('report.md').click()
      await box(page).waitFor({ timeout: 5000 })
      await page.screenshot({ path: path.join(process.env.SHOTS_DIR, `viewer-${e.name}-${scheme}.png`) })
    }))
  }
}
