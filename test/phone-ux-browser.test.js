// Real-browser test for the C3 phone usability fixes (390x844, touch): sign out out of the header, 44px hit areas,
// one-row thread header, Inbox opens at the top, no false "No Claude Code session is online", one Back on a report.
// Same playwright-core + local Chrome setup and skip rules as test/typing-stability-browser.test.js.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import { chatPageRemote, chatAppJs, chatAppCss, chatAppCssHref } from '../hub/chat.js'

function findChrome() {
  const c = [
    process.env.CHROME_PATH,
    process.env.E2E_BROWSER,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
  ]
  return c.find(p => p && fs.existsSync(p))
}

let chromium = null
try { ({ chromium } = await import('playwright-core')) } catch { /* optional */ }
const CHROME = findChrome()
const skip = !chromium ? 'playwright-core missing' : !CHROME ? 'no Chromium/Chrome found (set CHROME_PATH)' : false

const sleep = ms => new Promise(r => setTimeout(r, ms))

async function startFakeHub() {
  const html = chatPageRemote()
  const js = chatAppJs()
  const css = chatAppCss()
  const cssPath = chatAppCssHref().split('?')[0]

  const state = {
    entries: [{ id: 'm1', dir: 'in', at: Date.now() - 10_000, text: 'Hello from agent', state: 'read' }],
    agents: [],
    tasks: { peer: 'pc/dev', active: true, own: null, others: [] },
    asks: [],
    reports: [],
    peerExtra: {},
    online: true,
    sessions: [{ id: '0123456789abcdef', dir: '/work/app', name: 'dev', title: 'dev', status: 'idle', mode: 'headless', runs: 1, queued: 0, last_result: 'ready' }],
    holdDirs: false,
    releaseDirs: null,
    chatStreams: new Set(),
    askStreams: new Set(),
  }

  const countsOf = () => {
    const c = { blocking: 0, open: 0, info: 0, answered: 0 }
    for (const a of state.asks) c[a.group || 'open'] = (c[a.group || 'open'] || 0) + 1
    return { ...c, badge: c.blocking + c.open }
  }
  const reportCounts = () => ({ ...countsOf(), reports: state.reports.filter(r => !r.read_at).length })
  const pushChat = (ev, data) => { for (const r of state.chatStreams) r.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`) }
  const pushAsk = (ev, data) => { for (const r of state.askStreams) r.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`) }
  const json = (res, body, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }

  const server = http.createServer((req, res) => {
    const p = new URL(req.url, 'http://127.0.0.1').pathname
    if (p === '/chat' || p === '/chat/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(html) }
    if (p === '/chat/app.js') { res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' }); return res.end(js) }
    if (p === cssPath || p === '/chat/app.css') { res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' }); return res.end(css) }
    if (p === '/v1/register') return json(res, { token: 'tok1', session_id: 'sid1', node: 'phone' })
    if (p === '/v1/peers') return json(res, { you: { node: 'phone' }, peers: [{ address: 'pc/dev', node: 'pc', session: 'dev', online: state.online, last_seen: Date.now(), ...state.peerExtra }] })
    if (p === '/v1/chat/threads') return json(res, { threads: [{ peer: 'pc/dev', last_text: 'hi', last_at: Date.now(), unread: 0 }] })
    if (p === '/v1/chat/sessions') return json(res, { sessions: {} })
    if (p === '/v1/chat/thread') return json(res, { entries: state.entries })
    if (p === '/v1/chat/reports') return json(res, { reports: state.reports.map(({ body, ...m }) => m), counts: reportCounts() })
    if (p === '/v1/chat/reports/get') {
      const r = state.reports.find(x => x.report_id === new URL(req.url, 'http://127.0.0.1').searchParams.get('report_id'))
      return r ? json(res, { report: r }) : json(res, { error: 'not_found' }, 404)
    }
    if (p === '/v1/chat/reports/read') return json(res, { ok: true, counts: reportCounts() })
    if (p === '/v1/chat/activity') return json(res, { peer: 'pc/dev', events: [], last_seq: 0, head_seq: 0, status: 'idle' })
    if (p === '/v1/chat/agents') return json(res, { peer: 'pc/dev', agents: state.agents, running: state.agents.filter(a => a.status === 'running').length })
    if (p === '/v1/chat/tasks') return json(res, state.tasks)
    if (p === '/v1/chat/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
      res.write(': ok\n\n')
      state.chatStreams.add(res)
      req.on('close', () => state.chatStreams.delete(res))
      return
    }
    if (p === '/v1/chat/asks') return json(res, { asks: state.asks, counts: reportCounts() })
    if (p === '/v1/chat/asks/count') return json(res, reportCounts())
    if (p === '/v1/chat/asks/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
      res.write(`event: counts\ndata: ${JSON.stringify(reportCounts())}\n\n`)
      state.askStreams.add(res)
      req.on('close', () => state.askStreams.delete(res))
      return
    }
    if (p === '/v1/agentd/machines') return json(res, { machines: [{ node: 'pc', online: true }] })
    if (p === '/v1/agentd/sessions') return json(res, { sessions: state.sessions })
    if (p === '/v1/agentd/dirs') {
      const reply = () => json(res, { dirs: [{ path: '/work/app', label: 'app', exists: true, has_prompt: false, permission_mode: 'default' }], mode: 'headless', permission_mode: 'default', frequent: [] })
      if (state.holdDirs) { state.releaseDirs = reply; return }
      return reply()
    }
    if (p === '/v1/agentd/browse') return json(res, { path: '/work/app', parent: '/work', entries: [], truncated: false })
    if (p === '/v1/agentd/away') return json(res, { away: false })
    if (p === '/v1/agentd/mode') return json(res, { night: false, perm: false })
    if (p === '/v1/agentd/balance') return json(res, { available: false })
    if (p === '/v1/standing/list') return json(res, { records: [], projects: [], scopes: ['merge', 'deploy'], limits: { default_hours: 12, max_hours: 72 } })
    json(res, { error: 'not_found' }, 404)
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const origin = `http://127.0.0.1:${server.address().port}`
  const stop = () => new Promise(r => {
    for (const s of [...state.chatStreams, ...state.askStreams]) try { s.end() } catch { /* ignore */ }
    server.closeAllConnections?.()
    server.close(() => r())
  })
  return { origin, state, countsOf, pushChat, pushAsk, stop }
}

const makeAsk = (id, extra = {}) => ({
  ask_id: id, kind: 'ask', group: 'open', status: 'open', from: 'pc/dev', from_node: 'pc', from_session: 'dev', from_role: 'main',
  question: `Question ${id}?`, options: ['main', 'dev'], context: [], priority: 'normal',
  created_at: Date.now(), expires_at: Date.now() + 3_600_000, ...extra,
})

async function withBrowser(fn) {
  const hub = await startFakeHub()
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] })
  try {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, serviceWorkers: 'block' })
    const page = await ctx.newPage()
    const errors = []
    page.on('pageerror', e => errors.push(String(e)))
    await fn({ hub, page, errors })
    assert.deepEqual(errors, [], `unexpected page errors: ${errors.join('\n')}`)
  } finally {
    await browser.close()
    await hub.stop()
  }
}

const goto = (page, hub, hash) => page.goto(`${hub.origin}/chat${hash}`)
const mkReport = (id, title, body) => ({ report_id: id, title, body, format: 'md', kind: 'note', from_node: 'pc', from_session: 'dev', created_at: Date.now() - 60_000, updated_at: Date.now() - 60_000, read_at: 0, images: [] })

// The 44x44 square centred on el: the middle of its four edges (1px inside) and its centre must hit el or a child.
const hitCheck = (page, sel) => page.evaluate(s => {
  const bad = []
  let n = 0
  for (const el of document.querySelectorAll(s)) {
    const r = el.getBoundingClientRect()
    if (r.width === 0 || r.height === 0) continue
    n++
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2
    const pts = []
    for (const [dx, dy] of [[0, 0], [-21, 0], [21, 0], [0, -21], [0, 21]]) pts.push([cx + dx, cy + dy])      // centre + the middle of each edge (the corners of a round button are not hit)
    const miss = pts.filter(([x, y]) => { const t = document.elementFromPoint(x, y); return !t || !(t === el || el.contains(t)) })
    if (miss.length) bad.push({ id: el.id || el.className || el.tagName, w: r.width, h: r.height, miss: miss.length, at: miss.map(([x, y]) => { const t = document.elementFromPoint(x, y); return Math.round(x - cx) + ',' + Math.round(y - cy) + ':' + (t ? (t.id || String(t.className) || t.tagName) : 'none') }).join(' ') })
  }
  return { n, bad }
}, sel)

const HEADER_BTNS = 'header button'

test('browser C3 (a): no sign-out in the header; the home footer has it; a dismissed confirm keeps the session', { skip, timeout: 60_000 }, () => withBrowser(async ({ hub, page }) => {
  let asked = ''
  page.on('dialog', d => { asked = d.message(); d.dismiss() })
  let logoutPosts = 0
  await page.route('**/chat/logout', r => { logoutPosts++; r.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' }) })
  await goto(page, hub, '')
  await page.locator('.ver').waitFor({ timeout: 10_000 })
  assert.equal(await page.locator('header #logout').count(), 0, 'no #logout in the header')
  assert.equal(await page.locator('header').getByText('Sign out').count(), 0)
  const foot = page.locator('#logout')
  assert.equal(await foot.count(), 1)
  assert.ok(await foot.isVisible(), 'the footer sign-out is visible on home')
  await foot.scrollIntoViewIfNeeded()
  await foot.tap()
  await sleep(300)
  assert.equal(asked, 'Sign out of Mesh chat?')
  assert.equal(logoutPosts, 0, 'no POST after a dismissed confirm')
  assert.ok(!page.url().includes('/login'), page.url())
  // another screen: no sign-out at all
  await page.evaluate(() => { location.hash = '#/asks' })
  await page.locator('.intabs').waitFor({ timeout: 5_000 })
  assert.equal(await page.locator('#logout').count(), 0)
}))

test('browser C3 (b): header buttons and filter chips have a 44x44 hit area on home, a thread, the Inbox and a report', { skip, timeout: 90_000 }, () => withBrowser(async ({ hub, page }) => {
  hub.state.peerExtra = { cwd: '/work/app' }
  hub.state.reports = [mkReport('rep_1', 'Weekly status', 'Body text here')]
  const screens = [
    ['home', '', '.fchip', 1],
    ['thread', '#/peer/pc%2Fdev', '#more', 3],
    ['inbox', '#/asks', '.intab', 1],
    ['report', '#/reports/rep_1', '.reptitle', 1],
  ]
  for (const [name, hash, ready, minBtns] of screens) {
    await goto(page, hub, hash)
    await page.locator(ready).first().waitFor({ state: 'visible', timeout: 10_000 })
    await sleep(200)
    const h = await hitCheck(page, HEADER_BTNS)
    assert.ok(h.n >= minBtns, `${name}: ${h.n} visible header buttons`)
    assert.deepEqual(h.bad, [], `${name}: header buttons under 44x44`)
    if (name === 'home') {
      const c = await hitCheck(page, '.fchip')
      assert.ok(c.n >= 4, 'filter chips visible')
      assert.deepEqual(c.bad, [], 'filter chips under 44x44')
    }
  }
}))

test('browser C3 (c): the thread header (Changes + Export icons) is one row, as tall as the Inbox header', { skip, timeout: 60_000 }, () => withBrowser(async ({ hub, page }) => {
  hub.state.peerExtra = { cwd: '/work/app' }
  const headerH = () => page.evaluate(() => document.querySelector('header').getBoundingClientRect().height)
  await goto(page, hub, '#/asks')
  await page.locator('.intabs').waitFor({ timeout: 10_000 })
  const inbox = await headerH()
  await page.evaluate(() => { location.hash = '#/peer/pc%2Fdev' })
  await page.locator('#more').click({ timeout: 10_000 })      // Changes and Export are behind "..."
  await page.locator('#repobtn').waitFor({ state: 'visible', timeout: 10_000 })
  await page.locator('#exportbtn').waitFor({ state: 'visible', timeout: 5_000 })
  await page.locator('#more').click()      // closed again: one row
  await sleep(200)
  const thread = await headerH()
  assert.ok(Math.abs(thread - inbox) <= 2, `thread header ${thread}px vs Inbox header ${inbox}px`)
  const tops = await page.evaluate(() => [...document.querySelectorAll('header > *')].filter(e => e.getBoundingClientRect().width > 0).map(e => Math.round(e.getBoundingClientRect().top + e.getBoundingClientRect().height / 2)))
  assert.ok(Math.max(...tops) - Math.min(...tops) <= 4, `header items on one row: ${tops}`)
  assert.equal(await page.locator('#repobtn').getAttribute('aria-label'), 'Changes in this folder')
  assert.ok(await page.locator('#exportbtn').getAttribute('title'))
}))

test('browser C3 (d): the Inbox opens at the top when entered from a scrolled thread', { skip, timeout: 60_000 }, () => withBrowser(async ({ hub, page }) => {
  hub.state.entries = Array.from({ length: 40 }, (_, i) => ({ id: 'm' + i, dir: 'in', at: Date.now() - (50 - i) * 1000, text: 'Line ' + i + ' of a long thread', state: 'read' }))
  hub.state.asks = Array.from({ length: 14 }, (_, i) => makeAsk('ask_' + String(i).padStart(4, '0')))
  await goto(page, hub, '#/peer/pc%2Fdev')
  await page.locator('.bubble', { hasText: 'Line 39' }).waitFor({ timeout: 10_000 })
  await page.evaluate(() => { document.getElementById('view').scrollTop = 400 })
  assert.ok(await page.evaluate(() => document.getElementById('view').scrollTop) > 100, 'the thread is scrolled')
  await page.evaluate(() => { location.hash = '#/asks' })
  await page.locator('.intabs').waitFor({ timeout: 5_000 })
  await page.locator('[data-askcard]').first().waitFor({ timeout: 5_000 })
  await sleep(300)
  assert.equal(await page.evaluate(() => document.getElementById('view').scrollTop), 0)
  assert.ok(await page.evaluate(() => { const r = document.querySelector('.intabs').getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight }), 'the tabs are in the viewport')
  // the other tab also starts at the top
  await page.evaluate(() => { document.getElementById('view').scrollTop = 300 })
  await page.evaluate(() => { location.hash = '#/reports' })
  await sleep(300)
  assert.equal(await page.evaluate(() => document.getElementById('view').scrollTop), 0)
}))

test('browser C3 (e): home with only sessions that need attention shows no "No Claude Code session is online"', { skip, timeout: 60_000 }, () => withBrowser(async ({ hub, page }) => {
  hub.state.asks = [makeAsk('ask_aaaa')]
  await goto(page, hub, '')
  await page.locator('h2', { hasText: 'Needs attention' }).waitFor({ timeout: 10_000 })
  await sleep(200)
  const text = await page.evaluate(() => document.getElementById('view').innerText)
  assert.ok(!text.includes('No Claude Code session is online'), text)
  assert.ok(!/Online \(0\)/.test(text), 'no empty Online section')
}))

test('browser C3 (e2): home with nobody online still says so under Online (0)', { skip, timeout: 60_000 }, () => withBrowser(async ({ hub, page }) => {
  hub.state.online = false
  await goto(page, hub, '')
  await page.locator('h2', { hasText: 'Online (0)' }).waitFor({ timeout: 10_000 })
  assert.ok((await page.evaluate(() => document.getElementById('view').innerText)).includes('No Claude Code session is online'))
}))

test('browser C3 (f): a report detail has one Back (the header one) and the title once', { skip, timeout: 60_000 }, () => withBrowser(async ({ hub, page }) => {
  hub.state.reports = [mkReport('rep_1', 'Weekly status', '# Weekly status\n\nThe body paragraph.\n\n## Next steps\n\nMore.')]
  await goto(page, hub, '#/reports/rep_1')
  await page.locator('.reptitle').waitFor({ timeout: 10_000 })
  await page.locator('.repbody').waitFor({ timeout: 5_000 })
  const backs = await page.evaluate(() => [...document.querySelectorAll('button')].filter(b => b.getBoundingClientRect().width > 0 && (b.id === 'back' || /^\W*Back$/i.test(b.textContent.trim()) || b.hasAttribute('data-repback'))).map(b => b.id || b.textContent.trim()))
  assert.deepEqual(backs, ['back'])
  const view = await page.evaluate(() => document.getElementById('view').innerText)
  assert.equal(view.split('Weekly status').length - 1, 1, view)
  assert.ok(view.includes('The body paragraph.') && view.includes('Next steps'))
  // a heading that is not the title stays
  hub.state.reports = [mkReport('rep_2', 'Weekly status', '# Something else\n\nText')]
  await page.evaluate(() => { location.hash = '#/reports/rep_2' })
  await page.locator('.repbody .md-h', { hasText: 'Something else' }).waitFor({ timeout: 5_000 })
  // the header Back goes to the reports list
  await page.tap('#back')
  await page.waitForFunction(() => location.hash === '#/reports', null, { timeout: 5_000 })
}))

test('browser C3 (g): Inbox tabs, ask links, report chips, the code Copy button, the dock bar and Send have a 44x44 hit area', { skip, timeout: 120_000 }, () => withBrowser(async ({ hub, page }) => {
  hub.state.peerExtra = { cwd: '/work/app' }
  hub.state.entries = [{ id: 'm1', dir: 'in', at: Date.now() - 10_000, text: 'Run this:\n\n```\nnpm run test\n```\n', state: 'read' }]
  const items = [{ id: 't1', title: 'Step one', status: 'doing' }]
  hub.state.tasks = { peer: 'pc/dev', active: true, own: { session: 'dev', project: 'proj', scope: '', revision: 1, updated_at: Date.now(), touched_at: Date.now(), active: true, stale: false, counts: { open: 1, total: 1 }, items }, others: [] }
  hub.state.reports = [mkReport('rep_1', 'Weekly status', 'Body text here'), { ...mkReport('rep_2', 'Second', 'More'), read_at: Date.now() }]
  hub.state.asks = [
    makeAsk('ask_g1', { group: 'answered', status: 'answered', answer: 'main', answer_index: 0, answered_at: Date.now() - 5_000, answered_by: 'phone' }),
  ]
  const check = async (where, sel, min) => {
    const h = await hitCheck(page, sel)
    assert.ok(h.n >= min, `${where}: ${h.n} visible ${sel}`)
    assert.deepEqual(h.bad, [], `${where}: ${sel} under 44x44`)
  }
  // thread: the code block Copy button and the dock bar; Send once there is text
  await goto(page, hub, '#/peer/pc%2Fdev')
  await page.locator('.md .md-copy').first().waitFor({ state: 'visible', timeout: 10_000 })
  await page.locator('#dockbar').waitFor({ state: 'visible', timeout: 10_000 })
  await sleep(200)
  await check('thread', '.md .md-copy', 1)
  await check('thread', '#dockbar', 1)
  await page.fill('#input', 'hello')
  await page.locator('#send:not(.notext)').waitFor({ state: 'visible', timeout: 5_000 })
  await check('thread', '#send', 1)
  // Inbox: the tabs and the Details / Change links
  await goto(page, hub, '#/asks')
  await page.locator('.intab').first().waitFor({ state: 'visible', timeout: 10_000 })
  await sleep(200)
  await check('inbox', '.intabs .intab', 2)
  await page.tap('[data-askans="1"]')      // open the Answered group: each receipt has a Change link
  await page.locator('.askchg').first().waitFor({ state: 'visible', timeout: 10_000 })
  await sleep(200)
  await check('inbox', '.askchg', 1)
  // reports: the filter chips
  await goto(page, hub, '#/reports')
  await page.locator('.repchip').first().waitFor({ state: 'visible', timeout: 10_000 })
  await sleep(200)
  await check('reports', '.repchip', 2)
}))
