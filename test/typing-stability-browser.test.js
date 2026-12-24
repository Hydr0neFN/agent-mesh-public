// Real-browser regression test for phone typing stability (C2): while typing into any text box on a 390x844 touch
// viewport, live SSE / poll updates must not steal focus, drop characters, move the caret, or twitch the composer.
// Same playwright-core + local Chrome setup and skip rules as test/config-page-browser.test.js.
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

const TEXT = 'Hello typing world!!'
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
  const pushChat = (ev, data) => { for (const r of state.chatStreams) r.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`) }
  const pushAsk = (ev, data) => { for (const r of state.askStreams) r.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`) }
  const json = (res, body, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }

  const server = http.createServer((req, res) => {
    const p = new URL(req.url, 'http://127.0.0.1').pathname
    if (p === '/chat' || p === '/chat/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(html) }
    if (p === '/chat/app.js') { res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' }); return res.end(js) }
    if (p === cssPath || p === '/chat/app.css') { res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' }); return res.end(css) }
    if (p === '/v1/register') return json(res, { token: 'tok1', session_id: 'sid1', node: 'phone' })
    if (p === '/v1/peers') return json(res, { you: { node: 'phone' }, peers: [{ address: 'pc/dev', node: 'pc', session: 'dev', online: true, last_seen: Date.now() }] })
    if (p === '/v1/chat/threads') return json(res, { threads: [{ peer: 'pc/dev', last_text: 'hi', last_at: Date.now(), unread: 0 }] })
    if (p === '/v1/chat/sessions') return json(res, { sessions: {} })
    if (p === '/v1/chat/thread') return json(res, { entries: state.entries })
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
    if (p === '/v1/chat/asks') return json(res, { asks: state.asks, counts: countsOf() })
    if (p === '/v1/chat/asks/count') return json(res, countsOf())
    if (p === '/v1/chat/asks/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
      res.write(`event: counts\ndata: ${JSON.stringify(countsOf())}\n\n`)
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

const ownTasks = items => ({
  peer: 'pc/dev', active: true,
  own: { session: 'dev', project: 'proj', scope: '', revision: items.length, updated_at: Date.now(), touched_at: Date.now(), active: true, stale: false, counts: { open: items.length, total: items.length }, items },
  others: [],
})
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

test('browser C2 (a): composer #input stays focused, exact, and stable while dock tasks and agents change', { skip, timeout: 60_000 }, () => withBrowser(async ({ hub, page }) => {
  await page.goto(`${hub.origin}/chat#/peer/pc%2Fdev`)
  await page.locator('.bubble', { hasText: 'Hello from agent' }).waitFor({ timeout: 10_000 })

  // Start with a visible, expanded dock so both growth and shrink/hide are exercised while focused
  hub.state.tasks = ownTasks([{ id: 't1', title: 'Initial task', status: 'doing', order: 1 }])
  await page.evaluate(() => { document.getElementById('input').blur(); return tick() })
  await page.locator('#dockbar').waitFor({ state: 'visible', timeout: 5_000 })
  await page.click('#dockbar')
  await page.locator('#dockbody').waitFor({ state: 'visible', timeout: 5_000 })

  await page.locator('#input').click()
  const measure = () => page.evaluate(() => ({
    active: document.activeElement?.id,
    val: document.getElementById('input').value,
    sel: [document.getElementById('input').selectionStart, document.getElementById('input').selectionEnd],
    inputTop: document.getElementById('input').getBoundingClientRect().top,
    compHeight: document.getElementById('composer').getBoundingClientRect().height,
  }))
  let prev = await measure()

  // Type 20 chars with dock changes mid-typing: task item added, running agent added, running agent + tasks removed
  await page.keyboard.type(TEXT.slice(0, 5), { delay: 10 })
  hub.state.tasks = ownTasks([
    { id: 't1', title: 'Initial task', status: 'doing', order: 1 },
    { id: 't2', title: 'Added task item', status: 'todo', order: 2 },
    { id: 't3', title: 'Third task item', status: 'todo', order: 3 },
  ])
  await page.evaluate(() => tick())
  await sleep(100)
  let cur = await measure()
  assert.equal(cur.active, 'input')
  assert.ok(Math.abs(cur.inputTop - prev.inputTop) <= 2, `input top moved ${cur.inputTop - prev.inputTop}px on task add`)
  assert.ok(Math.abs(cur.compHeight - prev.compHeight) <= 2, `composer height changed ${cur.compHeight - prev.compHeight}px on task add`)
  prev = cur

  await page.keyboard.type(TEXT.slice(5, 10), { delay: 10 })
  hub.state.agents = [{ aid: 'a1', name: 'worker', atype: 'builder', text: 'running tests', status: 'running', t0: Date.now() }]
  hub.pushChat('agents', { agents: hub.state.agents })
  await sleep(100)
  cur = await measure()
  assert.equal(cur.active, 'input')
  assert.ok(Math.abs(cur.inputTop - prev.inputTop) <= 2, `input top moved ${cur.inputTop - prev.inputTop}px on agent add`)
  assert.ok(Math.abs(cur.compHeight - prev.compHeight) <= 2, `composer height changed ${cur.compHeight - prev.compHeight}px on agent add`)
  prev = cur

  await page.keyboard.type(TEXT.slice(10, 15), { delay: 10 })
  hub.state.agents = []
  hub.state.tasks = { peer: 'pc/dev', active: true, own: null, others: [] }
  hub.pushChat('agents', { agents: [] })
  await page.evaluate(() => tick())
  await sleep(100)
  cur = await measure()
  assert.equal(cur.active, 'input')
  assert.ok(Math.abs(cur.inputTop - prev.inputTop) <= 2, `input top moved ${cur.inputTop - prev.inputTop}px on agent/task remove`)
  assert.ok(Math.abs(cur.compHeight - prev.compHeight) <= 2, `composer height changed ${cur.compHeight - prev.compHeight}px on agent/task remove`)

  await page.keyboard.type(TEXT.slice(15), { delay: 10 })
  cur = await measure()
  assert.equal(cur.active, 'input')
  assert.equal(cur.val, TEXT)
  assert.deepEqual(cur.sel, [TEXT.length, TEXT.length])

  // After blur, the deferred dock shrink/hide applies
  await page.evaluate(() => document.getElementById('input').blur())
  await page.waitForFunction(() => document.getElementById('dock').hidden === true, null, { timeout: 5_000 })

  // Second phase: dock starts hidden, grows while #input is focused -> deferred until blur
  await page.locator('#input').click()
  await page.keyboard.press('Control+End')
  prev = await measure()
  // short suffix: a longer one wraps the textarea to a second line (growInput), which is not a dock effect
  await page.keyboard.type(' +', { delay: 10 })
  hub.state.agents = [{ aid: 'a2', name: 'w2', atype: 'builder', text: 'new agent', status: 'running', t0: Date.now() }]
  hub.pushChat('agents', { agents: hub.state.agents })
  await sleep(100)
  cur = await measure()
  assert.equal(cur.active, 'input')
  assert.ok(Math.abs(cur.inputTop - prev.inputTop) <= 2, `input top moved ${cur.inputTop - prev.inputTop}px on dock unhide`)
  assert.ok(Math.abs(cur.compHeight - prev.compHeight) <= 2, `composer height changed ${cur.compHeight - prev.compHeight}px on dock unhide`)
  assert.equal(cur.val, TEXT + ' +')
  await page.evaluate(() => document.getElementById('input').blur())
  await page.waitForFunction(() => document.getElementById('dock').hidden === false, null, { timeout: 5_000 })
}))

test('browser C2 (b): in-chat ask card and digest note keep focus, value, caret and stay in view on live feed + ask updates', { skip, timeout: 60_000 }, () => withBrowser(async ({ hub, page }) => {
  hub.state.entries = [
    ...Array.from({ length: 8 }, (_, k) => ({ id: 'm' + k, dir: 'in', at: Date.now() - (20 - k) * 1000, text: `Feed line ${k}\nsecond line`, state: 'read' })),
    { id: 'mdg', dir: 'in', at: Date.now() - 5000, text: 'Digest\n```behavior-digest/v1\n' + JSON.stringify({ digest_id: 'bd-1', night: '2026-12-01', source: 'pc', items: [{ id: 'i1', title: 'Item one', type: 'correction', severity: 'high', count: 1, sessions: 1 }] }) + '\n```', state: 'read' },
  ]
  hub.state.asks = [makeAsk('ask_b1', { question: 'Pick branch?' })]
  await page.goto(`${hub.origin}/chat#/peer/pc%2Fdev`)
  const box = page.locator('[data-asktext="ask_b1"]')
  await box.waitFor({ timeout: 10_000 })
  await box.click()
  await page.evaluate(() => { window.__askEl = document.querySelector('[data-asktext="ask_b1"]') })

  await page.keyboard.type(TEXT.slice(0, 7), { delay: 10 })
  hub.state.entries.push({ id: 'm_new', dir: 'in', at: Date.now(), text: 'New incoming message\nline 2\nline 3\nline 4', state: 'read' })
  hub.pushChat('msg', {})
  await sleep(150)

  await page.keyboard.type(TEXT.slice(7, 14), { delay: 10 })
  hub.state.asks.push(makeAsk('ask_b2', { question: 'Second question?' }))
  hub.pushAsk('ask', { event: 'posted', ask: hub.state.asks[1], counts: hub.countsOf() })
  await sleep(150)

  await page.keyboard.type(TEXT.slice(14), { delay: 10 })
  const st = await page.evaluate(() => {
    const el = document.querySelector('[data-asktext="ask_b1"]')
    const r = el.getBoundingClientRect()
    const vr = document.getElementById('view').getBoundingClientRect()
    return {
      sameNode: el === window.__askEl,
      focused: document.activeElement === el,
      val: el.value,
      sel: [el.selectionStart, el.selectionEnd],
      inView: r.top >= vr.top && r.bottom <= vr.bottom,
    }
  })
  assert.equal(st.sameNode, true, 'in-chat ask box was not destroyed mid-typing')
  assert.equal(st.focused, true)
  assert.equal(st.val, TEXT)
  assert.deepEqual(st.sel, [TEXT.length, TEXT.length])
  assert.equal(st.inView, true, 'ask box stayed in view')

  // Blurring flushes the deferred feed message and new ask card
  await page.evaluate(() => document.querySelector('[data-asktext="ask_b1"]').blur())
  await page.locator('.bubble', { hasText: 'New incoming message' }).waitFor({ timeout: 5_000 })
  await page.locator('[data-askcard="ask_b2"]').waitFor({ timeout: 5_000 })

  // Digest note (data-dgnote) inside the feed also survives a live feed message
  const dg = page.locator('[data-dgnote="bd-1"]')
  await dg.scrollIntoViewIfNeeded()
  await dg.click()
  await page.keyboard.type(TEXT.slice(0, 8), { delay: 10 })
  hub.state.entries.push({ id: 'm_dg', dir: 'in', at: Date.now(), text: 'After digest note', state: 'read' })
  hub.pushChat('msg', {})
  await sleep(150)
  await page.keyboard.type(TEXT.slice(8), { delay: 10 })
  const dgSt = await page.evaluate(() => {
    const el = document.querySelector('[data-dgnote="bd-1"]')
    return { focused: document.activeElement === el, val: el.value, sel: [el.selectionStart, el.selectionEnd] }
  })
  assert.equal(dgSt.focused, true)
  assert.equal(dgSt.val, TEXT)
  assert.deepEqual(dgSt.sel, [TEXT.length, TEXT.length])
}))

test('browser C2 (c): Inbox ask answer box keeps focus, value, caret and stays put on live ask updates', { skip, timeout: 60_000 }, () => withBrowser(async ({ hub, page }) => {
  hub.state.asks = [makeAsk('ask_c1', { question: 'Inbox question?' })]
  await page.goto(`${hub.origin}/chat#/asks`)
  const box = page.locator('[data-asktext="ask_c1"]')
  await box.waitFor({ timeout: 10_000 })
  await box.click()
  const beforeTop = await page.evaluate(() => {
    const el = document.querySelector('[data-asktext="ask_c1"]')
    window.__inboxEl = el
    return el.getBoundingClientRect().top
  })

  await page.keyboard.type(TEXT.slice(0, 9), { delay: 10 })
  hub.state.asks.push(makeAsk('ask_c2', { group: 'blocking', blocking: true, priority: 'high', question: 'Urgent blocking ask?' }))
  hub.pushAsk('ask', { event: 'posted', ask: hub.state.asks[1], counts: hub.countsOf() })
  await sleep(150)
  await page.keyboard.type(TEXT.slice(9), { delay: 10 })

  const st = await page.evaluate(() => {
    const el = document.querySelector('[data-asktext="ask_c1"]')
    const r = el.getBoundingClientRect()
    const vr = document.getElementById('view').getBoundingClientRect()
    return {
      sameNode: el === window.__inboxEl,
      focused: document.activeElement === el,
      val: el.value,
      sel: [el.selectionStart, el.selectionEnd],
      top: r.top,
      inView: r.top >= vr.top && r.bottom <= vr.bottom,
    }
  })
  assert.equal(st.sameNode, true)
  assert.equal(st.focused, true)
  assert.equal(st.val, TEXT)
  assert.deepEqual(st.sel, [TEXT.length, TEXT.length])
  assert.ok(Math.abs(st.top - beforeTop) <= 2, `inbox box moved ${st.top - beforeTop}px while typing`)
  assert.equal(st.inView, true)

  // Blur flushes the deferred blocking ask
  await page.evaluate(() => document.querySelector('[data-asktext="ask_c1"]').blur())
  await page.locator('[data-askcard="ask_c2"]').waitFor({ timeout: 5_000 })
}))

test('browser C2 (d): control screen #ctltext and new-session #newprompt survive live updates', { skip, timeout: 60_000 }, () => withBrowser(async ({ hub, page }) => {
  // Control screen #ctltext
  await page.goto(`${hub.origin}/chat#/ctl/pc/0123456789abcdef`)
  await page.locator('#ctltext').waitFor({ timeout: 10_000 })
  await page.locator('#ctltext').click()
  await page.keyboard.type(TEXT.slice(0, 9), { delay: 10 })
  hub.state.sessions[0] = { ...hub.state.sessions[0], status: 'running', queued: 1, last_result: 'updated output' }
  await page.evaluate(() => refreshCtl())
  await sleep(150)
  await page.keyboard.type(TEXT.slice(9), { delay: 10 })

  const ctlSt = await page.evaluate(() => {
    const el = document.getElementById('ctltext')
    return { focused: document.activeElement === el, val: el.value, sel: [el.selectionStart, el.selectionEnd] }
  })
  assert.equal(ctlSt.focused, true, '#ctltext kept focus across refreshCtl')
  assert.equal(ctlSt.val, TEXT)
  assert.deepEqual(ctlSt.sel, [TEXT.length, TEXT.length])
  await page.evaluate(() => document.getElementById('ctltext').blur())
  await page.locator('.act.asst', { hasText: 'updated output' }).waitFor({ timeout: 5_000 })

  // New-session screen #newprompt (late /v1/agentd/dirs resolving mid-typing)
  hub.state.holdDirs = true
  await page.goto(`${hub.origin}/chat#/new/pc`)
  await page.locator('[data-usedir]').waitFor({ timeout: 10_000 })
  await page.click('[data-usedir]')
  await page.locator('#newprompt').waitFor({ timeout: 5_000 })
  await page.locator('#newprompt').click()
  await page.keyboard.type(TEXT.slice(0, 8), { delay: 10 })
  if (hub.state.releaseDirs) { hub.state.releaseDirs(); hub.state.releaseDirs = null }
  await sleep(150)
  await page.keyboard.type(TEXT.slice(8), { delay: 10 })

  const newSt = await page.evaluate(() => {
    const el = document.getElementById('newprompt')
    return { focused: document.activeElement === el, val: el.value, sel: [el.selectionStart, el.selectionEnd] }
  })
  assert.equal(newSt.focused, true, '#newprompt kept focus across late dirs response')
  assert.equal(newSt.val, TEXT)
  assert.deepEqual(newSt.sel, [TEXT.length, TEXT.length])
}))

test('browser C2 (e): a thread opened with #input focused by script (not tapped) still shows the dock when tasks arrive', { skip, timeout: 60_000 }, () => withBrowser(async ({ hub, page }) => {
  await page.goto(`${hub.origin}/chat#/peer/pc%2Fdev`)
  await page.locator('.bubble', { hasText: 'Hello from agent' }).waitFor({ timeout: 10_000 })
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'input', 'route() focuses the composer')
  hub.state.tasks = ownTasks([{ id: 't1', title: 'Arrives later', status: 'doing', order: 1 }])
  await page.evaluate(() => tick())
  await page.locator('#dockbar').waitFor({ state: 'visible', timeout: 5_000 })
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'input', 'no blur was needed')
}))
