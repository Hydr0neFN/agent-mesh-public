// Attachments in the New session form, in a real browser against a fake hub. Skips itself without playwright-core / Chrome.
// NSA_SHOTS=<dir> saves a screenshot.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { chatPageRemote, chatAppJs, chatAppCss, chatAppCssHref } from '../hub/chat.js'

const CHROME = [process.env.CHROME_PATH, process.env.E2E_BROWSER, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium'].find(p => p && fs.existsSync(p))
let pw = null
try { pw = await import('playwright-core') } catch { /* optional */ }

test('New session: attach, remove, failed upload + Retry, typed prompt kept, start carries the uploads', { skip: !pw ? 'playwright-core missing' : !CHROME ? 'no Chrome' : false }, async () => {
  const html = chatPageRemote(), js = chatAppJs(), css = chatAppCss(), cssPath = chatAppCssHref().split('?')[0]
  const starts = [], uploads = []
  let failNext = false, reject = true, hold = null
  const srv = http.createServer(async (req, res) => {
    const p = req.url.split('?')[0], chunks = []
    for await (const c of req) chunks.push(c)
    const buf = Buffer.concat(chunks)
    const json = (b, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)) }
    if (p === '/' || p === '/chat') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(html) }
    if (p === cssPath) { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(css) }
    if (p.endsWith('.js')) { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end(p.includes('sw') ? '' : js) }
    if (p === '/v1/register') return json({ ok: true, token: 't', session: 'mobile', address: 'iphone/mobile' })
    if (p === '/v1/agentd/machines') return json({ machines: [{ node: 'pc', online: true }] })
    if (p === '/v1/agentd/sessions') return json({ ok: true, sessions: [] })
    if (p === '/v1/agentd/dirs') return json({ ok: true, mode: 'headless', permission_mode: 'default', dirs: [{ path: '/work/app', label: 'app', exists: true }] })
    if (p === '/v1/agentd/browse') return json({ ok: true, path: '/work', parent: null, entries: [] })
    if (p === '/v1/upload') {
      if (failNext) { failNext = false; return json({ error: 'quota_exceeded', message: 'storage is full' }, 507) }
      uploads.push(buf.length)
      return json({ ok: true, blob: String(uploads.length).padStart(32, '0'), size: buf.length })
    }
    if (p === '/v1/agentd/start') {
      starts.push(JSON.parse(buf))
      await hold
      if (reject) { reject = false; return json({ error: 'files_failed', message: 'nothing was started' }, 422) }
      return json({ ok: true, id: '0123456789abcdef', status: 'running' })
    }
    return json({ ok: true, peers: [], asks: [], todos: [], messages: [] })
  })
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  const browser = await pw.chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] })
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    await page.goto(`http://127.0.0.1:${srv.address().port}/chat#/new/pc`)
    await page.click('[data-newdir="0"]')
    await page.fill('#newprompt', 'read these')
    const attach = async files => { const [ch] = await Promise.all([page.waitForEvent('filechooser'), page.click('[data-newpick]')]); await ch.setFiles(files) }
    const f = (name, text) => ({ name, mimeType: 'text/plain', buffer: Buffer.from(text) })
    await attach([f('a.txt', 'aaa'), f('b.txt', 'bbbb')])
    await page.waitForFunction(() => document.querySelectorAll('#newstaged .chip.ok').length === 2)
    assert.equal(await page.inputValue('#newprompt'), 'read these', 'the typed prompt survives the uploads')
    if (process.env.NSA_SHOTS) await page.screenshot({ path: path.join(process.env.NSA_SHOTS, 'new-session.png') })
    await page.click('#newstaged .unstage >> nth=0')
    assert.equal(await page.locator('#newstaged .chip').count(), 1)
    failNext = true
    await attach([f('c.txt', 'cc')])
    await page.waitForSelector('#newstaged .chip.err')
    await page.click('#newstart')
    assert.equal(starts.length, 0, 'a failed attachment blocks the start')
    await page.click('#newstaged .retry')
    await page.waitForFunction(() => document.querySelectorAll('#newstaged .chip.ok').length === 2)
    await page.click('#newstart')
    await page.waitForFunction(() => document.getElementById('toast').textContent.includes('nothing was started'))
    assert.equal(await page.locator('#newstaged .chip.ok').count(), 2, 'a failed start keeps the attachments')
    await page.click('#newstart')
    await page.waitForFunction(() => location.hash === '')
    assert.deepEqual(starts[1].files, [{ name: 'b.txt', blob: '2'.padStart(32, '0') }, { name: 'c.txt', blob: '3'.padStart(32, '0') }])
    assert.equal(starts[1].prompt, 'read these')
    await page.goto(`http://127.0.0.1:${srv.address().port}/chat#/new/pc`)
    await page.click('[data-newdir="0"]')
    assert.equal(await page.locator('#newstaged .chip').count(), 0, 'the next session starts empty')
    // the answer comes after another New session form was opened: its files and its screen are left alone
    let release
    hold = new Promise(r => { release = r })
    await attach([f('one.txt', '1')])
    await page.waitForSelector('#newstaged .chip.ok')
    await page.click('#newstart')
    await page.evaluate(() => { location.hash = '' })
    await page.evaluate(() => { location.hash = '#/new/pc' })
    await page.click('[data-newdir="0"]')
    await page.evaluate(() => { stage([new File(['2'], 'two.txt', { type: 'text/plain' })]) })
    await page.waitForSelector('#newstaged .chip.ok')
    release()
    await page.waitForFunction(() => document.getElementById('newstart') && !document.getElementById('newstart').disabled)
    assert.match(await page.textContent('#newstaged'), /two\.txt/)
    assert.equal(await page.evaluate(() => location.hash), '#/new/pc')
    assert.deepEqual(errors, [])
  } finally { await browser.close(); srv.close() }
})
