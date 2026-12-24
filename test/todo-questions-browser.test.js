// The phone's Todo screen for todos with questions, in a real browser against a fake hub that follows the contract
// (GET /v1/chat/todos, POST /v1/chat/todos/answer and /answer/release). Chrome, and WebKit when playwright has it.
// Same playwright-core setup and skip rules as test/typing-stability-browser.test.js. TQ_SHOTS=<dir> saves screenshots.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { chatPageRemote, chatAppJs, chatAppCss, chatAppCssHref } from '../hub/chat.js'

const CHROME = [process.env.CHROME_PATH, process.env.E2E_BROWSER, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(p => p && fs.existsSync(p))
let pw = null
try { pw = await import('playwright-core') } catch { /* optional */ }
const WEBKIT = process.env.WEBKIT_PATH || (pw && pw.webkit.executablePath())
const ENGINES = [
  { name: 'chromium', skip: !pw ? 'playwright-core missing' : !CHROME ? 'no Chromium/Chrome found (set CHROME_PATH)' : false, launch: () => pw.chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] }) },
  { name: 'webkit', skip: !pw ? 'playwright-core missing' : !fs.existsSync(WEBKIT) ? 'no playwright WebKit (set WEBKIT_PATH)' : false, launch: () => pw.webkit.launch({ headless: true, executablePath: WEBKIT }) },
]

const sleep = ms => new Promise(r => setTimeout(r, ms))
const HOUR = 3_600_000
const tid = n => 'td_' + String(n).padStart(12, '0')
const session = (node, name) => ({ kind: 'session', node, name, conv: `${node}-${name}-conv` })
const q = (n, text, extra = {}) => ({ id: 'q' + n, q: text, options: [], ...extra })

// 8 todos of 6 sessions; "dev" runs on two machines
function todos() {
  const make = (n, node, name, live, hoursAgo, title, extra = {}) => ({
    id: tid(n), title, status: 'open', rev: 1, created_at: Date.now() - hoursAgo * HOUR, updated_at: Date.now(),
    origin: session(node, name), origin_live: live, origin_peer: live ? `${node}/${name}` : null,
    target: { node, dir: `/work/${name}`, model: 'sonnet', effort: 'high' }, questions: [q(1, `Go on with ${title}?`, { options: ['Yes', 'No'] })], ...extra,
  })
  return [
    make(1, 'pc', 'dev', true, 5, 'Release plan', {
      summary: 'The build is green. Three choices before the release.',
      handoff: 'Branch release/9, tag not set.',
      questions: [
        q(1, 'Which version number?', { options: ['9.0.0', '8.4.0'], recommended: 1, why: 'No breaking change so far' }),
        q(2, '要不要今晚就發佈？這個問題是中文的，需要換行顯示。', { options: ['A) 今晚發佈，明天早上再看一次監控和錯誤回報，有問題就立刻回滾到上一版', '明天再發'], why: '今晚沒有人值班' }),
        q(3, 'Anything to add to the notes?'),
      ],
    }),
    make(2, 'mac', 'dev', true, 4, 'Backup rotation'),
    make(3, 'pc', 'web', true, 3, 'Landing page copy'),
    make(4, 'nl', 'ops', true, 2, 'Certificate renewal', { questions: [q(1, 'Renew now?', { options: ['Now', 'Later'] }), q(2, 'Which name?')] }),
    make(5, 'pi', 'night', false, 9, 'Night job report'),
    make(6, 'mac', 'docs', false, 8, 'Docs cleanup', { questions: [q(1, 'Delete the old pages?', { options: ['Delete', 'Keep'] }), q(2, 'Keep the archive?'), q(3, 'Who reviews?')] }),
    make(7, 'pc', 'dev', true, 1, 'Flaky test'),
    make(8, 'nl', 'ops', true, 0.5, 'Disk alert'),
  ]
}

// what the real hub does when a question's text or options change: the old one is withdrawn, a new one gets a new id
function replace(t, id, changes) {
  const old = t.questions.find(x => x.id === id)
  old.withdrawn = true
  t.questions.push({ id: 'q' + (t.questions.length + 1), q: old.q, options: old.options, ...changes })
  t.rev++
}

async function startFakeHub() {
  const html = chatPageRemote(), js = chatAppJs(), css = chatAppCss(), cssPath = chatAppCssHref().split('?')[0]
  // mode of the next answer: 'ok' | 'stale' | 'gone' | 'lost' (stored, reply never arrives) | 'unknown' | 'sending'
  const state = { todos: todos(), mode: 'ok', sent: [], released: [], hold: null, release: 'ok', thread: [] }
  const peers = [['pc', 'dev'], ['mac', 'dev'], ['pc', 'web'], ['nl', 'ops']].map(([node, s]) => ({ address: `${node}/${s}`, node, session: s, conversation_id: `${node}-${s}-conv`, online: true, last_seen: Date.now() }))
  const json = (res, body, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
  const done = new Map()      // send_id -> reply, as the hub does it

  function answer(res, body) {
    state.sent.push(body)
    if (done.has(body.send_id)) {
      const again = done.get(body.send_id)
      if (again.send.state === 'sending') again.send.state = 'sent'      // the delivery ended meanwhile
      return json(res, again)
    }
    const t = state.todos.find(x => x.id === body.id), mode = state.mode
    state.mode = 'ok'
    if (mode === 'stale') {
      replace(t, 'q1', { q: t.questions[0].q + ' (changed)', options: ['Yes', 'No'] })
      return json(res, { error: 'stale_todo', todo: t }, 409)
    }
    if (mode === 'gone') { t.origin_live = false; t.origin_peer = null; return json(res, { error: 'target_gone' }, 409) }
    if (body.rev !== t.rev) return json(res, { error: 'stale_todo', todo: t }, 409)
    for (const a of body.answers) t.questions.find(x => x.id === a.qid).answer = { option: a.option, text: a.text, at: Date.now(), send_id: body.send_id }
    t.rev++
    const to = body.target.kind === 'session' ? { kind: 'session', peer: body.target.to } : body.target.kind === 'new' ? { kind: 'new', node: body.target.node } : { kind: 'session', node: body.target.node, id: body.target.id }
    const send = { send_id: body.send_id, at: Date.now(), ...to, state: mode === 'unknown' || mode === 'sending' ? mode : 'sent', qids: body.answers.map(a => a.qid) }
    t.sends = [...(t.sends || []), send]
    const reply = { ok: true, todo: t, send }
    done.set(body.send_id, reply)
    if (mode === 'lost') return json(res, { error: 'bad gateway' }, 502)
    json(res, reply)
  }

  const server = http.createServer((req, res) => {
    const p = new URL(req.url, 'http://127.0.0.1').pathname
    if (p === '/chat') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(html) }
    if (p === '/chat/app.js') { res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' }); return res.end(js) }
    if (p === cssPath) { res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' }); return res.end(css) }
    if (p === '/v1/register') return json(res, { token: 'tok1', session_id: 'sid1', node: 'phone' })
    if (p === '/v1/peers') return json(res, { you: { node: 'phone' }, peers })
    if (p === '/v1/chat/threads') return json(res, { threads: [] })
    if (p === '/v1/chat/sessions') return json(res, { sessions: {} })
    if (p === '/v1/chat/thread') return json(res, { entries: state.thread })
    if (p === '/v1/chat/activity') return json(res, { events: [] })
    if (p === '/v1/chat/asks') return json(res, { asks: [], counts: {} })
    if (p === '/v1/agentd/machines') return json(res, { machines: [] })
    if (p === '/v1/chat/todos') return json(res, { todos: state.todos })
    if (p.endsWith('/stream')) { res.writeHead(200, { 'content-type': 'text/event-stream' }); return res.write(': ok\n\n') }
    if (req.method !== 'POST') return json(res, {})
    let raw = ''
    req.on('data', c => { raw += c })
    req.on('end', async () => {
      const body = raw ? JSON.parse(raw) : {}
      if (p === '/v1/chat/todos/answer') { if (state.hold) await state.hold; return answer(res, body) }
      if (p === '/v1/chat/todos/answer/release') {
        state.released.push(body)
        if (state.release === 'already_read') return json(res, { error: 'already_read', message: 'the session already read that answer' }, 409)
        if (state.release === 'not_unknown') return json(res, { error: 'not_unknown', message: 'only a send with an unknown outcome can be released' }, 409)
        const t = state.todos.find(x => x.id === body.id)
        for (const x of t.questions) if (x.answer?.send_id === body.send_id) delete x.answer
        const note = state.note ? { released: true, error: { code: 'target_gone', message: state.note } } : {}
        t.sends = t.sends.map(s => s.send_id === body.send_id ? { ...s, state: 'failed', ...note } : s)
        t.rev++
        return json(res, { ok: true, todo: t })
      }
      json(res, {})
    })
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  return { state, peers, origin: `http://127.0.0.1:${server.address().port}`, stop: () => new Promise(r => { server.closeAllConnections(); server.close(r) }) }
}

async function withPage(engine, fn, { width = 390, scheme = 'light' } = {}) {
  const hub = await startFakeHub()
  const browser = await engine.launch()
  try {
    const ctx = await browser.newContext({ viewport: { width, height: 844 }, hasTouch: true, serviceWorkers: 'block', colorScheme: scheme })
    const page = await ctx.newPage()
    const errors = []
    page.on('pageerror', e => errors.push(String(e)))
    await page.goto(`${hub.origin}/chat#/todo`)
    await page.locator('.todoc').first().waitFor({ timeout: 10_000 })
    await fn({ hub, page, errors })
    assert.deepEqual(errors, [], `unexpected page errors: ${errors.join('\n')}`)
  } finally {
    await browser.close()
    await hub.stop()
  }
}

const card = (page, n) => page.locator(`[data-todocard="${tid(n)}"]`)
const head = (page, n) => card(page, n).locator('.todohead')
const sendBtn = (page, n) => card(page, n).locator('[data-todoanswer]')
const field = (page, n, qid) => card(page, n).locator(`[data-todotext="${tid(n)}|${qid}"]`)
const option = (page, n, qid, i) => card(page, n).locator(`[data-todoopt="${tid(n)}|${qid}|${i}"]`)
const target = (page, n) => card(page, n).locator('[data-todoto]')
const until = async (fn, what) => {
  for (let i = 0; i < 100; i++) { if (await fn()) return; await sleep(50) }
  assert.fail('timeout: ' + what)
}
const shot = async (page, name) => {
  const dir = process.env.TQ_SHOTS
  if (!dir) return
  fs.mkdirSync(dir, { recursive: true })
  await page.screenshot({ path: path.join(dir, name + '.png'), fullPage: false })
}
// a card whose answers are all delivered sits in the folded "Sent, in progress" group: these tests follow it there
const unfoldSent = page => page.evaluate(() => { todo.sent = true })
// a poll: what the 15 s tick does, without waiting for it
const poll = page => page.evaluate(() => loadTodos())

for (const engine of ENGINES) {
  const t = (name, fn, opts) => test(`todo questions (${engine.name}): ${name}`, { skip: engine.skip, timeout: 90_000 }, () => withPage(engine, fn, opts))

  t('every card is collapsed, names its session, live asking sessions first, oldest first', async ({ page }) => {
    assert.equal(await page.locator('.todosum').innerText(), '13 questions, 6 sessions')
    const order = await page.locator('.todoc').evaluateAll(els => els.map(e => e.getAttribute('data-todocard')))
    assert.deepEqual(order, [1, 2, 3, 4, 7, 8, 5, 6].map(tid))
    assert.equal(await page.locator('.todohead[aria-expanded="false"]').count(), 8)
    assert.equal(await page.locator('.todoc textarea:visible, .todoc select:visible').count(), 0)
    for (const h of await page.locator('.todohead').all()) assert.ok((await h.boundingBox()).height >= 44)
    // same session name, two machines
    assert.match(await head(page, 1).innerText(), /dev · pc/)
    assert.match(await head(page, 2).innerText(), /dev · mac/)
    assert.match(await head(page, 1).innerText(), /3 questions/)
    assert.equal(await head(page, 1).locator('.dot').getAttribute('aria-label'), 'live')
    assert.equal(await head(page, 5).locator('.dot').getAttribute('aria-label'), 'ended')
    await shot(page, '1-collapsed')
  })

  t('long, zh-TW content fits 375 px', async ({ page }) => {
    await head(page, 1).click()
    assert.equal(await page.evaluate(() => document.getElementById('view').scrollWidth <= document.getElementById('view').clientWidth), true)
    const box = await option(page, 1, 'q2', 0).boundingBox()
    assert.ok(box.x + box.width <= 375 && box.height > 52, 'the long option wraps: ' + JSON.stringify(box))
  }, { width: 375 })

  t('options: recommended is a mark only, a second tap clears, the button counts answers', async ({ hub, page }) => {
    await head(page, 1).click()
    assert.equal(await head(page, 1).getAttribute('aria-expanded'), 'true')
    assert.equal(await card(page, 1).locator('[aria-pressed="true"]').count(), 0)
    assert.match(await option(page, 1, 'q1', 1).innerText(), /8\.4\.0\s*Recommended/)
    assert.equal(await sendBtn(page, 1).innerText(), 'Send 0 of 3')
    assert.equal(await sendBtn(page, 1).isDisabled(), true)
    assert.equal(await target(page, 1).inputValue(), 'p|pc/dev')
    await option(page, 1, 'q1', 0).click()
    assert.equal(await option(page, 1, 'q1', 0).getAttribute('aria-pressed'), 'true')
    assert.equal(await sendBtn(page, 1).innerText(), 'Send 1 of 3')
    await option(page, 1, 'q1', 0).click()
    assert.equal(await option(page, 1, 'q1', 0).getAttribute('aria-pressed'), 'false')
    assert.equal(await sendBtn(page, 1).isDisabled(), true)
    const h1 = (await field(page, 1, 'q3').boundingBox()).height
    await field(page, 1, 'q3').fill('one\ntwo\nthree\nfour\nfive')
    assert.ok((await field(page, 1, 'q3').boundingBox()).height > h1 + 40, 'the field grows')
    assert.equal(await sendBtn(page, 1).innerText(), 'Send 1 of 3')
    await option(page, 1, 'q2', 1).click()
    await shot(page, '2-open-3-questions')
    assert.equal(hub.state.sent.length, 0)
  })

  t('two open cards: sending one leaves the other alone, and the sent one says what is left', async ({ hub, page }) => {
    await head(page, 1).click()
    await head(page, 6).click()
    await option(page, 6, 'q1', 1).click()
    await field(page, 6, 'q2').fill('keep it for a year')
    await option(page, 1, 'q1', 1).click()
    await field(page, 1, 'q2').fill('明天')
    // the ended session defaults to a new one in its directory
    assert.equal(await target(page, 6).inputValue(), 'new')
    assert.equal(await sendBtn(page, 6).innerText(), 'Start with 2 answers')
    await sendBtn(page, 1).click()
    await until(async () => (await head(page, 1).innerText()).includes('Sent to dev · pc, 1 left'), 'sent state')
    assert.equal(await head(page, 1).getAttribute('aria-expanded'), 'false')
    assert.equal(await head(page, 6).getAttribute('aria-expanded'), 'true')
    assert.equal(await field(page, 6, 'q2').inputValue(), 'keep it for a year')
    assert.equal(await option(page, 6, 'q1', 1).getAttribute('aria-pressed'), 'true')
    const body = hub.state.sent[0]
    assert.match(body.send_id, /^[0-9a-f]{8}-[0-9a-f-]{27}$/)
    assert.deepEqual({ ...body, send_id: 'x' }, { id: tid(1), rev: 1, send_id: 'x', answers: [{ qid: 'q1', option: 1 }, { qid: 'q2', text: '明天' }], target: { kind: 'session', to: 'pc/dev', conv: 'pc-dev-conv' } })
    assert.equal(await page.locator('.todosum').innerText(), '11 questions, 6 sessions')
    await page.evaluate(() => { document.getElementById('view').scrollTop = 0; document.getElementById('toast').className = '' })
    await shot(page, '3-after-partial-send')
    await head(page, 1).click()
    assert.match(await card(page, 1).innerText(), /You chose: 8\.4\.0[\s\S]*You wrote: 明天/)
    assert.equal(await field(page, 1, 'q1').count(), 0)
    assert.equal(await field(page, 1, 'q3').count(), 1)
    assert.equal(await sendBtn(page, 1).innerText(), 'Send 0 of 1')

    await sendBtn(page, 6).click()
    await until(async () => (await head(page, 6).innerText()).includes('Sent to new session on mac, 1 left'), 'new session send')
    assert.deepEqual(hub.state.sent[1].target, { kind: 'new', node: 'mac', dir: '/work/docs', name: 'Docs cleanup', model: 'sonnet', effort: 'high' })
    assert.equal(await head(page, 1).getAttribute('aria-expanded'), 'true')
  })

  t('a poll and another card changing keep the focus, the caret, the open cards and the chosen target', async ({ hub, page }) => {
    await head(page, 7).click()
    await head(page, 3).click()
    await target(page, 3).selectOption('p|mac/dev')
    await field(page, 7, 'q1').click()
    await page.keyboard.type('hello world')
    for (let i = 0; i < 5; i++) await page.keyboard.press('ArrowLeft')
    await page.evaluate(() => { window.__field = document.activeElement; window.__top = window.__field.getBoundingClientRect().top })
    // a new todo lands above, a card above grows, the order changes
    hub.state.todos = [...hub.state.todos, { ...hub.state.todos[0], id: tid(9), title: 'Newer but older', created_at: Date.now() - 20 * HOUR }]
    hub.state.todos[0].summary = 'A much longer summary. '.repeat(20)
    hub.state.todos[2].origin_live = false
    await poll(page)
    await card(page, 9).waitFor()
    assert.equal(await page.evaluate(() => document.activeElement === window.__field), true, 'the same field keeps the focus')
    assert.ok(await page.evaluate(() => Math.abs(window.__field.getBoundingClientRect().top - window.__top) < 3), 'the field does not jump')
    await page.keyboard.type('big ')
    assert.equal(await field(page, 7, 'q1').inputValue(), 'hello big world')
    assert.equal(await head(page, 7).getAttribute('aria-expanded'), 'true')
    assert.equal(await head(page, 3).getAttribute('aria-expanded'), 'true')
    assert.equal(await target(page, 3).inputValue(), 'p|mac/dev')
    assert.equal(await sendBtn(page, 7).innerText(), 'Send 1 of 1')
    const order = await page.locator('.todoc').evaluateAll(els => els.map(e => e.getAttribute('data-todocard')))
    assert.deepEqual(order, [9, 1, 2, 4, 7, 8, 5, 6, 3].map(tid))
  })

  t('a send in flight on one card does not block typing or sending on another', async ({ hub, page }) => {
    await unfoldSent(page)
    let release
    hub.state.hold = new Promise(r => { release = r })
    await head(page, 2).click()
    await option(page, 2, 'q1', 0).click()
    await sendBtn(page, 2).click()
    await until(async () => (await head(page, 2).innerText()).includes('Sending'), 'in flight')
    assert.equal(await sendBtn(page, 2).isDisabled(), true)
    await head(page, 3).click()
    await option(page, 3, 'q1', 1).click()
    assert.equal(await sendBtn(page, 3).isDisabled(), false)
    hub.state.hold = null
    await sendBtn(page, 3).click()
    await until(async () => (await head(page, 3).innerText()).includes('Sent to web · pc'), 'second send')
    assert.match(await head(page, 2).innerText(), /Sending/)
    release()
    await until(async () => (await head(page, 2).innerText()).includes('Sent to dev · mac'), 'first send')
  })

  t('drafts survive a reload, belong to the question text, and go when the todo closes', async ({ hub, page }) => {
    await head(page, 4).click()
    await option(page, 4, 'q1', 0).click()
    await field(page, 4, 'q2').fill('example.org')
    await page.reload()
    await page.locator('.todoc').first().waitFor()
    await head(page, 4).click()
    assert.equal(await field(page, 4, 'q2').inputValue(), 'example.org')
    assert.equal(await option(page, 4, 'q1', 0).getAttribute('aria-pressed'), 'true')
    replace(hub.state.todos[3], 'q2', { q: 'Which other name?' })
    await poll(page)
    await until(async () => await field(page, 4, 'q3').count() === 1 && await field(page, 4, 'q3').inputValue() === '', 'the draft of the old question is not offered for the new one')
    assert.equal(await sendBtn(page, 4).innerText(), 'Send 1 of 2')
    hub.state.todos[3].status = 'done'
    await poll(page)
    await until(async () => !(await page.evaluate(() => localStorage.getItem('mesh.todoDrafts') || '')).includes('td_000000000004'), 'draft removed')
  })

  t('stale_todo keeps the drafts and shows the new card', async ({ hub, page }) => {
    await head(page, 4).click()
    await field(page, 4, 'q2').fill('example.org')
    await option(page, 4, 'q1', 0).click()
    hub.state.mode = 'stale'
    await sendBtn(page, 4).click()
    await until(async () => (await card(page, 4).innerText()).includes('The questions changed, check again'), 'stale line')
    assert.match(await card(page, 4).innerText(), /Renew now\? \(changed\)/)
    assert.equal(await field(page, 4, 'q2').inputValue(), 'example.org')
    assert.equal(await option(page, 4, 'q3', 0).getAttribute('aria-pressed'), 'false')      // that question changed
    await sendBtn(page, 4).click()
    await until(async () => (await head(page, 4).innerText()).includes('1 left'), 'sent after the reload')
    assert.equal(hub.state.sent[1].rev, 2)
  })

  t('target_gone keeps the drafts and asks for a target; nothing else is picked', async ({ hub, page }) => {
    await head(page, 3).click()
    await option(page, 3, 'q1', 0).click()
    hub.state.mode = 'gone'
    await sendBtn(page, 3).click()
    await until(async () => (await card(page, 3).innerText()).includes('Pick a target again'), 'gone line')
    assert.equal(await target(page, 3).inputValue(), '')
    assert.equal(await sendBtn(page, 3).isDisabled(), true)
    assert.equal(await option(page, 3, 'q1', 0).getAttribute('aria-pressed'), 'true')
    await target(page, 3).selectOption('new')
    assert.equal(await sendBtn(page, 3).innerText(), 'Start with 1 answer')
  })

  t('a retry after a lost reply uses the same send id', async ({ hub, page }) => {
    await unfoldSent(page)
    await head(page, 3).click()
    await option(page, 3, 'q1', 0).click()
    hub.state.mode = 'lost'
    // the list still shows the old card while the reply is lost
    const before = JSON.stringify(hub.state.todos)
    await page.route('**/v1/chat/todos', r => hub.state.sent.length < 2 ? r.fulfill({ contentType: 'application/json', body: `{"todos":${before}}` }) : r.continue())
    await sendBtn(page, 3).click()
    await until(async () => (await card(page, 3).innerText()).includes('No reply from the hub'), 'lost line')
    await sendBtn(page, 3).click()
    await until(async () => (await head(page, 3).innerText()).includes('Sent to web · pc'), 'retried')
    assert.equal(hub.state.sent.length, 2)
    assert.equal(hub.state.sent[1].send_id, hub.state.sent[0].send_id)
  })

  t('an unconfirmed delivery has Check and Release, and Release brings the answers back as drafts', async ({ hub, page }) => {
    await head(page, 3).click()
    await option(page, 3, 'q1', 1).click()
    hub.state.mode = 'unknown'
    await sendBtn(page, 3).click()
    await until(async () => (await head(page, 3).innerText()).includes('Delivery not confirmed'), 'unknown state')
    await head(page, 3).click()
    assert.equal(await card(page, 3).locator('[data-todocheck]').innerText(), 'Check')
    await card(page, 3).locator('[data-todorelease]').click()
    await until(async () => await option(page, 3, 'q1', 1).count() === 1, 'released')
    assert.equal(await option(page, 3, 'q1', 1).getAttribute('aria-pressed'), 'true')
    assert.deepEqual(hub.state.released, [{ id: tid(3), send_id: hub.state.sent[0].send_id }])
    await target(page, 3).selectOption('p|pc/dev')
    hub.state.mode = 'unknown'
    await sendBtn(page, 3).click()
    await head(page, 3).click()
    await card(page, 3).locator('[data-todocheck]').click()
    await until(async () => (await page.evaluate(() => location.hash)) === '#/peer/pc%2Fdev', 'Check opens the session')
  })

  t('the push link #/todo/<id> opens that card; Edit still opens the form', async ({ hub, page }) => {
    await page.goto('about:blank')
    await page.goto(`${hub.origin}/chat#/todo/${tid(8)}`)
    await until(async () => await head(page, 8).count() === 1 && await head(page, 8).getAttribute('aria-expanded') === 'true', 'card open')
    assert.equal(await page.evaluate(() => location.hash), '#/todo')
    assert.ok((await head(page, 8).boundingBox()).y < 844, 'in view')
    await card(page, 8).locator('[data-todoedit]').click()
    await page.locator('#todotitle').waitFor()
    assert.equal(await page.evaluate(() => location.hash), '#/todo/' + tid(8))
  })

  t('a shared session name (node/@conversation) shows as the name', async ({ hub, page }) => {
    hub.state.todos[0].origin_peer = 'pc/@0192c000-0000-7000-8000-000000000001'
    await poll(page)
    await until(async () => (await head(page, 1).innerText()).includes('dev · pc'), 'named')
    assert.doesNotMatch(await head(page, 1).innerText(), /@/)
  })

  const inTheWay = 'Your text for the old question'
  const go = (page, hash) => page.evaluate(h => { location.hash = h }, hash)

  t('a question replaced while the owner types keeps the text, visible with Copy, until it is cleared', async ({ hub, page }) => {
    await head(page, 4).click()
    await field(page, 4, 'q2').click()
    await page.keyboard.type('exam')
    replace(hub.state.todos[3], 'q2', { q: 'Which other name?' })
    await poll(page)
    await until(async () => (await card(page, 4).innerText()).includes(inTheWay), 'old text shown')
    await page.keyboard.type('ple')      // the same field still has the focus, and every key is kept
    assert.equal(await field(page, 4, 'q2').inputValue(), 'example')
    assert.equal(await field(page, 4, 'q3').inputValue(), '')
    assert.equal(await sendBtn(page, 4).innerText(), 'Send 0 of 2')
    await shot(page, '5-question-replaced')
    await page.reload()
    await page.locator('.todoc').first().waitFor()
    await head(page, 4).click()
    assert.equal(await field(page, 4, 'q2').inputValue(), 'example')
    assert.match(await card(page, 4).innerText(), /Which name\?\s*Your text for the old question/)
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: x => { window.copied = x; return Promise.resolve() } } }))
    await card(page, 4).locator('[data-todocopy]').click()
    await until(async () => (await page.evaluate(() => window.copied)) === 'example', 'copied')
    await field(page, 4, 'q2').fill('')
    await head(page, 4).focus()
    await poll(page)
    await until(async () => await field(page, 4, 'q2').count() === 0, 'gone once cleared')
  })

  t('new options under the same question text: the typed text moves to the new question, the pick does not', async ({ hub, page }) => {
    await head(page, 4).click()
    await option(page, 4, 'q1', 0).click()
    await field(page, 4, 'q1').fill('after the weekend')
    replace(hub.state.todos[3], 'q1', { options: ['Today', 'Later'] })
    await poll(page)
    await until(async () => await field(page, 4, 'q3').count() === 1, 'new question')
    assert.equal(await field(page, 4, 'q3').inputValue(), 'after the weekend')
    assert.equal(await option(page, 4, 'q3', 0).getAttribute('aria-pressed'), 'false')
  })

  t('a question answered elsewhere keeps the unsent text', async ({ hub, page }) => {
    await head(page, 4).click()
    await field(page, 4, 'q2').fill('my own idea')
    await head(page, 4).focus()
    hub.state.todos[3].questions[1].answer = { text: 'from the other phone', at: Date.now(), send_id: 'other' }
    await poll(page)
    await until(async () => (await card(page, 4).innerText()).includes('You wrote: from the other phone'), 'answered')
    assert.match(await card(page, 4).innerText(), /Your text for the old question/)
    assert.equal(await field(page, 4, 'q2').inputValue(), 'my own idea')
  })

  t('typing low in a long answer does not move the view', async ({ page }) => {
    await head(page, 6).click()
    await field(page, 6, 'q3').fill(Array.from({ length: 14 }, (_, i) => 'line ' + i).join('\n'))
    await field(page, 6, 'q3').click()
    await page.evaluate(() => { const v = document.getElementById('view'); v.scrollTop = v.scrollHeight })
    const at = () => page.evaluate(() => [Math.round(document.getElementById('view').scrollTop), Math.round(document.activeElement.getBoundingClientRect().top)])
    const before = await at()
    await page.keyboard.type('x')
    assert.deepEqual(await at(), before)
  })

  t('the asked session ends while its card is open: pick a target, never another one by itself', async ({ hub, page }) => {
    await head(page, 3).click()
    await option(page, 3, 'q1', 0).click()
    await head(page, 1).click()
    await option(page, 1, 'q1', 0).click()
    await target(page, 3).focus()
    Object.assign(hub.state.todos[2], { origin_live: false, origin_peer: null })
    Object.assign(hub.state.todos[0], { origin_live: false, origin_peer: null })
    await poll(page)
    for (const n of [3, 1]) {      // with the list focused, and without
      await until(async () => (await card(page, n).innerText()).includes('That target is gone. Pick a target.'), `hint ${n}`)
      assert.equal(await sendBtn(page, n).isDisabled(), true)
      assert.doesNotMatch(await sendBtn(page, n).innerText(), /Start with/)
    }
    assert.equal(await target(page, 1).inputValue(), '')
    await head(page, 3).click()
    await head(page, 3).click()      // opened again: the default is chosen anew
    assert.equal(await target(page, 3).inputValue(), 'new')
  })

  t('while a send is in flight its answers cannot change, and no field is left behind', async ({ hub, page }) => {
    await head(page, 1).click()
    await option(page, 1, 'q1', 0).click()
    await field(page, 1, 'q2').fill('first')
    let release
    hub.state.hold = new Promise(r => { release = r })
    await sendBtn(page, 1).click()
    await until(async () => (await head(page, 1).innerText()).includes('Sending'), 'in flight')
    await field(page, 1, 'q2').click()
    await page.keyboard.type(' more')
    assert.equal(await field(page, 1, 'q2').inputValue(), 'first')
    assert.equal(await option(page, 1, 'q1', 1).isDisabled(), true)
    release()
    hub.state.hold = null
    await until(async () => (await head(page, 1).innerText()).includes('Sent to'), 'sent')
    assert.equal(await field(page, 1, 'q2').count(), 0)
  })

  t('the push link shows the card after Edit was left by another screen, and for a closed todo', async ({ hub, page }) => {
    await head(page, 8).click()
    await card(page, 8).locator('[data-todoedit]').click()
    await page.locator('#todotitle').waitFor()
    await go(page, '')
    await until(async () => await page.locator('#todotitle').count() === 0, 'left the form')
    await go(page, '#/todo/' + tid(8))
    await until(async () => await head(page, 8).count() === 1 && await head(page, 8).getAttribute('aria-expanded') === 'true', 'card, not form')
    hub.state.todos[6].status = 'done'
    await poll(page)
    await go(page, '')
    await go(page, '#/todo/' + tid(7))
    await until(async () => await head(page, 7).count() === 1 && await head(page, 7).getAttribute('aria-expanded') === 'true', 'closed card shown')
    assert.ok((await head(page, 7).boundingBox()).y < 844, 'in view')
  })

  t('a send still on its way with every question in it can be retried with the same id', async ({ hub, page }) => {
    await unfoldSent(page)
    await head(page, 3).click()
    await option(page, 3, 'q1', 0).click()
    hub.state.mode = 'sending'
    await sendBtn(page, 3).click()
    await until(async () => await card(page, 3).locator('[data-todoretry]').count() === 1, 'retry button')
    await card(page, 3).locator('[data-todoretry]').click()
    await until(async () => (await head(page, 3).innerText()).includes('Sent to web · pc'), 'sent')
    assert.equal(hub.state.sent.length, 2)
    assert.deepEqual(hub.state.sent[1], hub.state.sent[0])
    assert.equal(await card(page, 3).locator('[data-todoretry]').count(), 0)
  })

  t('every answer field is named after its question', async ({ page }) => {
    await head(page, 1).click()
    assert.equal(await field(page, 1, 'q3').getAttribute('aria-label'), 'Your answer: Anything to add to the notes?')
  })

  t('release of an answer the session already read says so and changes nothing', async ({ hub, page }) => {
    await unfoldSent(page)
    await head(page, 3).click()
    await option(page, 3, 'q1', 1).click()
    hub.state.mode = 'unknown'
    await sendBtn(page, 3).click()
    await until(async () => (await head(page, 3).innerText()).includes('Delivery not confirmed'), 'unknown state')
    await head(page, 3).click()
    hub.state.release = 'already_read'
    await card(page, 3).locator('[data-todorelease]').click()
    await until(async () => (await card(page, 3).innerText()).includes('The session already read these answers'), 'said')
    assert.equal(await card(page, 3).locator('[data-todorelease]').count(), 0)
    assert.match(await head(page, 3).innerText(), /Sent to web · pc/)
    assert.doesNotMatch(await page.locator('body').innerText(), /already_read/)
  })

  t('after a failed send and an edit, Retry is gone and Send posts what the card shows under a new id', async ({ hub, page }) => {
    await unfoldSent(page)
    let first = null
    await page.route('**/v1/chat/todos/answer', r => first ? r.continue() : (first = r.request().postDataJSON(), r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"boom"}' })))
    await head(page, 4).click()
    await field(page, 4, 'q2').fill('deploy to STAGING')
    await sendBtn(page, 4).click()
    const retry = card(page, 4).locator('[data-todoretry]')
    await until(async () => await retry.count() === 1, 'retry')
    await field(page, 4, 'q2').fill('do NOT deploy')
    assert.equal(await retry.count(), 0, 'the text changed')
    assert.match(await card(page, 4).innerText(), /No reply from the hub\. The card changed since: send it again\./)
    await field(page, 4, 'q2').fill('deploy to STAGING')
    assert.equal(await retry.count(), 1, 'the same text again')
    await option(page, 4, 'q1', 1).click()
    assert.equal(await retry.count(), 0, 'an option was picked')
    await option(page, 4, 'q1', 1).click()
    await target(page, 4).selectOption('new')
    assert.equal(await retry.count(), 0, 'another target')
    await target(page, 4).selectOption({ index: 0 })
    await option(page, 4, 'q1', 1).click()
    await field(page, 4, 'q2').fill('do NOT deploy')
    await sendBtn(page, 4).click()
    await until(async () => (await head(page, 4).innerText()).includes('Sent to'), 'sent')
    assert.deepEqual(hub.state.sent.map(x => x.answers), [[{ qid: 'q1', option: 1 }, { qid: 'q2', text: 'do NOT deploy' }]])
    assert.notEqual(hub.state.sent[0].send_id, first.send_id)
  })

  for (const via of ['send', 'poll']) {
    t(`a lost reply that had arrived, then an edit: the ${via === 'send' ? 'refused send' : 'next poll'} says the earlier send reached the hub`, async ({ hub, page }) => {
      let down = false
      await page.route('**/v1/chat/todos', r => down ? r.fulfill({ status: 500, contentType: 'application/json', body: '{}' }) : r.continue())
      await head(page, 4).click()
      await field(page, 4, 'q2').fill('deploy to STAGING')
      down = true
      hub.state.mode = 'lost'
      await sendBtn(page, 4).click()
      await until(async () => (await card(page, 4).innerText()).includes('No reply from the hub'), 'lost')
      await field(page, 4, 'q2').fill('do NOT deploy')
      if (via === 'send') await sendBtn(page, 4).click()
      else { down = false; await poll(page) }
      await until(async () => (await card(page, 4).innerText()).includes('Your earlier send did reach the hub. These changes were not sent'), 'said')
      assert.match(await card(page, 4).innerText(), /You wrote: deploy to STAGING/)
      assert.equal(await field(page, 4, 'q2').inputValue(), 'do NOT deploy')
      assert.equal(await card(page, 4).locator('[data-todoretry]').count(), 0)
      // the answers were delivered: the head does not call them unsent
      assert.doesNotMatch(await head(page, 4).innerText(), /Not sent/)
      assert.match(await head(page, 4).innerText(), /Sent to ops/)
    })
  }

  for (const via of ['retry', 'poll']) {
    t(`a lost reply that had arrived and was ${via === 'retry' ? 'retried' : 'seen by the next poll'}: a later stale card says the questions changed`, async ({ hub, page }) => {
      let down = via === 'retry'
      await page.route('**/v1/chat/todos', r => down ? r.fulfill({ status: 500, contentType: 'application/json', body: '{}' }) : r.continue())
      await head(page, 4).click()
      await field(page, 4, 'q2').fill('deploy to STAGING')
      hub.state.mode = 'lost'
      await sendBtn(page, 4).click()
      if (via === 'retry') await card(page, 4).locator('[data-todoretry]').click()
      await until(async () => (await head(page, 4).innerText()).includes('Sent to'), 'arrived')
      down = false
      if (via === 'retry') await head(page, 4).click()      // a delivered send folds the card
      await option(page, 4, 'q1', 0).click()
      hub.state.mode = 'stale'
      await sendBtn(page, 4).click()
      await until(async () => (await card(page, 4).locator('[data-k="err"]').count()) === 1, 'refused')
      assert.equal(await card(page, 4).locator('[data-k="err"]').innerText(), 'The questions changed, check again')
    })
  }

  for (const read of [false, true]) {
    t(`a sent card whose session went offline offers Take back${read ? ', which goes away when the session has the answers' : ' and fills the answers in again'}`, async ({ hub, page }) => {
      await unfoldSent(page)
      await head(page, 3).click()
      await option(page, 3, 'q1', 1).click()
      await sendBtn(page, 3).click()
      await until(async () => (await head(page, 3).innerText()).includes('Sent to web · pc'), 'sent')
      await head(page, 3).click()
      const back = card(page, 3).locator('[data-todorelease]')
      assert.equal(await back.count(), 0, 'not while the session is live')
      hub.peers.find(x => x.address === 'pc/web').online = false
      await page.evaluate(() => loadTodoPeers().then(() => renderTodo()))
      assert.match(await card(page, 3).innerText(), /web · pc is offline\. If it has not read your answers, take them back\./)
      if (read) hub.state.release = 'not_unknown'
      else if (engine.name === 'chromium') { await back.scrollIntoViewIfNeeded(); await shot(page, '7-take-back') }
      await back.click()
      if (read) {
        await until(async () => (await page.locator('body').innerText()).includes('Not taken back: the session has them or is back'), 'said')
        assert.equal(await back.count(), 0)
        assert.match(await head(page, 3).innerText(), /Sent to web · pc/)
        assert.doesNotMatch(await page.locator('body').innerText(), /not_unknown|unknown outcome/)
      } else {
        await until(async () => await option(page, 3, 'q1', 1).count() === 1, 'open again')
        assert.equal(await option(page, 3, 'q1', 1).getAttribute('aria-pressed'), 'true')
        assert.equal(await back.count(), 0)
        assert.deepEqual(hub.state.released, [{ id: tid(3), send_id: hub.state.sent[0].send_id }])
      }
    })
  }

  t('a picked session is sent with its conversation id; one without an id is not offered', async ({ hub, page }) => {
    hub.peers.find(x => x.address === 'nl/ops').conversation_id = null
    await page.evaluate(() => loadTodoPeers().then(() => renderTodo()))
    await head(page, 3).click()
    assert.equal(await target(page, 3).locator('option[value="p|nl/ops"]').count(), 0)
    await target(page, 3).selectOption('p|mac/dev')
    await option(page, 3, 'q1', 1).click()
    await sendBtn(page, 3).click()
    await until(() => hub.state.sent.length === 1, 'sent')
    assert.deepEqual(hub.state.sent[0].target, { kind: 'session', to: 'mac/dev', conv: 'mac-dev-conv' })
  })

  t('a session name that another conversation took after the pick is not sent to', async ({ hub, page }) => {
    await head(page, 3).click()
    await option(page, 3, 'q1', 1).click()
    await target(page, 3).selectOption('p|mac/dev')
    hub.peers.find(x => x.address === 'mac/dev').conversation_id = 'someone-else'
    await page.evaluate(() => loadTodoPeers().then(() => renderTodo()))
    assert.equal(await target(page, 3).inputValue(), '')
    assert.match(await card(page, 3).innerText(), /That target is gone\. Pick a target\./)
    assert.equal(await sendBtn(page, 3).isDisabled(), true)
    await target(page, 3).selectOption('p|mac/dev')      // picked again: now it means the new one
    await sendBtn(page, 3).click()
    await until(() => hub.state.sent.length === 1, 'sent')
    assert.equal(hub.state.sent[0].target.conv, 'someone-else')
  })

  t('a take-back the session may have seen says that sending again can be a duplicate', async ({ hub, page }) => {
    await unfoldSent(page)
    await head(page, 3).click()
    await option(page, 3, 'q1', 1).click()
    await sendBtn(page, 3).click()
    await until(async () => (await head(page, 3).innerText()).includes('Sent to web · pc'), 'sent')
    await head(page, 3).click()
    hub.peers.find(x => x.address === 'pc/web').online = false
    await page.evaluate(() => loadTodoPeers().then(() => renderTodo()))
    hub.state.note = 'that conversation is offline: it may have seen the answers, but did not confirm reading them'
    await card(page, 3).locator('[data-todorelease]').click()
    await until(async () => await option(page, 3, 'q1', 1).count() === 1, 'open again')
    const said = await card(page, 3).innerText()
    assert.ok(said.includes('web · pc: that conversation is offline: it may have seen the answers, but did not confirm reading them. Sending the answers again can be a duplicate.'), said)
    assert.doesNotMatch(said, /Nothing was delivered/)
    assert.match(await head(page, 3).innerText(), /Read not confirmed/)
    if (engine.name === 'chromium') { await card(page, 3).locator('[data-k="unread"]').scrollIntoViewIfNeeded(); await shot(page, '8-may-have-seen') }
  })

  t('a refused Take back is offered again the next time that session goes offline', async ({ hub, page }) => {
    await unfoldSent(page)
    await head(page, 3).click()
    await option(page, 3, 'q1', 1).click()
    await sendBtn(page, 3).click()
    await until(async () => (await head(page, 3).innerText()).includes('Sent to web · pc'), 'sent')
    await head(page, 3).click()
    const back = card(page, 3).locator('[data-todorelease]')
    const online = async v => {
      hub.peers.find(x => x.address === 'pc/web').online = v
      await page.evaluate(() => loadTodoPeers().then(() => renderTodo()))
    }
    await online(false)
    hub.state.release = 'not_unknown'
    await back.click()
    await until(async () => (await page.locator('body').innerText()).includes('Not taken back: the session has them or is back'), 'said')
    assert.equal(await back.count(), 0)
    await head(page, 3).click()      // the session comes and goes while the card is closed
    await online(true)
    await online(false)
    await head(page, 3).click()
    assert.equal(await back.count(), 1, 'offered again')
    hub.state.release = 'ok'
    await back.click()
    await until(async () => await option(page, 3, 'q1', 1).count() === 1, 'open again')
    assert.equal(hub.state.released.length, 2)
  })

  t('answers the hub takes back (the session ended before reading) are said, filled in again and resent', async ({ hub, page }) => {
    await unfoldSent(page)
    await head(page, 3).click()
    await option(page, 3, 'q1', 1).click()
    await field(page, 3, 'q1').fill('the short one')
    await sendBtn(page, 3).click()
    await until(async () => (await head(page, 3).innerText()).includes('Sent to web · pc'), 'sent')
    const todo = hub.state.todos[2]
    delete todo.questions[0].answer
    Object.assign(todo.sends[0], { state: 'failed', released: true, error: { code: 'target_gone', message: 'ended' } })
    Object.assign(todo, { rev: todo.rev + 1, origin_live: false, origin_peer: null })
    await poll(page)
    await until(async () => (await head(page, 3).innerText()).includes('Not read, send again'), 'head')
    await head(page, 3).click()
    assert.match(await card(page, 3).innerText(), /Nothing was delivered: web · pc ended before reading/)
    assert.equal(await field(page, 3, 'q1').inputValue(), 'the short one')
    assert.equal(await option(page, 3, 'q1', 1).getAttribute('aria-pressed'), 'true')
    assert.equal(await sendBtn(page, 3).innerText(), 'Start with 1 answer')
    await card(page, 3).evaluate(e => { e.scrollIntoView({ block: 'start' }); document.getElementById('toast').className = '' })
    await sleep(300)
    await shot(page, '6-not-read')
    await sendBtn(page, 3).click()
    await until(async () => (await head(page, 3).innerText()).includes('Sent to new session on pc'), 'resent')
    assert.notEqual(hub.state.sent[1].send_id, hub.state.sent[0].send_id)
    assert.equal(hub.state.sent[1].rev, todo.rev - 1)
  })

  t('dark mode', async ({ page }) => {
    await head(page, 1).click()
    await option(page, 1, 'q1', 0).click()
    await shot(page, '4-dark')
    const colors = await option(page, 1, 'q1', 0).evaluate(e => [getComputedStyle(e).backgroundColor, getComputedStyle(e).color])
    assert.notEqual(colors[0], colors[1])
  }, { scheme: 'dark' })

  // ---- the folded look: a caret, the first open question, a second edge; open: a header that stays and closes the card
  t('a closed card looks folded; the header of an open card stays on screen and closes it', async ({ page }) => {
    const edge = () => card(page, 1).evaluate(e => getComputedStyle(e, '::after').content)
    const caret = head(page, 1).locator('.todocaret'), peek = head(page, 1).locator('.todopeek')
    assert.equal(await caret.count(), 1, 'a caret in the header')
    const [hb, cb] = [await head(page, 1).boundingBox(), await caret.boundingBox()]
    assert.ok(hb.x + hb.width - (cb.x + cb.width) <= 2, 'the caret is at the right end')
    assert.equal(await peek.innerText(), 'Which version number?')
    assert.ok((await peek.boundingBox()).height < 24, 'one line')
    assert.ok((await card(page, 1).boundingBox()).height <= 104, 'a closed card stays small')
    assert.notEqual(await edge(), 'none', 'a second edge while closed')
    await page.emulateMedia({ reducedMotion: 'reduce' })
    assert.equal(await caret.evaluate(e => getComputedStyle(e).transitionDuration), '0s')
    await head(page, 1).click()
    assert.equal(await head(page, 1).getAttribute('aria-expanded'), 'true')
    assert.equal(await edge(), 'none')
    assert.equal(await peek.isVisible(), false)
    assert.match(await caret.evaluate(e => getComputedStyle(e).transform), /^matrix\(-1,/, 'the caret points up')
    assert.notEqual(await head(page, 1).evaluate(e => getComputedStyle(e).borderBottomStyle), 'none')
    await page.evaluate(() => { document.getElementById('view').scrollTop += 500 })
    const top = (await page.locator('#view').boundingBox()).y
    assert.ok(Math.abs((await head(page, 1).boundingBox()).y - top) < 2, 'the header stays at the top')
    await shot(page, 'card-open-scrolled')
    await head(page, 1).click()
    assert.equal(await head(page, 1).getAttribute('aria-expanded'), 'false')
    const after = (await card(page, 1).boundingBox()).y
    assert.ok(after >= top - 1 && after < top + 400, 'the closed card is on screen: ' + after)
  })

  t('a card whose answers are all delivered leaves Open for the folded Sent group', async ({ hub, page }) => {
    const fold = page.locator('[data-todosent]'), openHead = () => page.locator('[data-todolist] h2').textContent()
    await head(page, 3).click()
    await option(page, 3, 'q1', 0).click()
    await sendBtn(page, 3).click()
    await until(async () => await fold.count() === 1, 'the Sent group')
    assert.match(await fold.innerText(), /Sent, in progress \(1\)/)
    assert.equal(await card(page, 3).count(), 0, 'folded away')
    assert.equal(await openHead(), 'Open (7)')
    assert.equal(await page.locator('.todosum').innerText(), '12 questions, 5 sessions')
    // a send with no known outcome stays in Open
    hub.state.mode = 'unknown'
    await head(page, 2).click()
    await option(page, 2, 'q1', 0).click()
    await sendBtn(page, 2).click()
    await until(async () => (await head(page, 2).innerText()).includes('Delivery not confirmed'), 'not confirmed')
    assert.equal(await openHead(), 'Open (7)')
    // the home badge leaves the sent one out
    await page.evaluate(() => { location.hash = '' })
    await page.locator('[data-todotile]').waitFor()
    assert.equal(await page.locator('[data-todotile]').getAttribute('aria-label'), 'Todo, 7 open')
    await page.evaluate(() => { location.hash = '#/todo' })
    await fold.click()
    await shot(page, 'sent-group')
    await head(page, 3).click()
    assert.match(await card(page, 3).innerText(), /You chose: Yes/)
    assert.equal(await card(page, 3).locator('[data-tododone]').isVisible(), true)
    // the session reports: the hub closes the todo, it shows under Closed with its result line
    const done = hub.state.todos.find(x => x.id === tid(3))
    done.status = 'done'; done.result = { text: 'The copy is on the site' }
    await poll(page)
    await until(async () => await fold.count() === 0, 'gone from Sent')
    await page.locator('[data-todofold]').click()
    await until(async () => await card(page, 3).count() === 1, 'under Closed')
    if (await head(page, 3).getAttribute('aria-expanded') === 'true') await head(page, 3).click()
    assert.equal(await head(page, 3).locator('.todopeek').innerText(), 'The copy is on the site')
  })

  t('a card without questions sends to the asking session by default while it is live', async ({ hub, page }) => {
    for (const i of [2, 4]) delete hub.state.todos[i].questions      // 3: web · pc is live, 5: night · pi has ended
    await poll(page)
    const to = n => card(page, n).locator('[data-todosend]'), go = card(page, 3).locator('[data-todostart]')
    await head(page, 3).click()
    assert.equal(await to(3).inputValue(), 'p|pc/web')
    assert.equal(await to(3).locator('option:checked').textContent(), 'web · pc (asked)')
    assert.equal(await go.innerText(), 'Send')
    const live = hub.state.todos[2]
    // it ends while the card is open: the default does not turn into another target under the finger
    Object.assign(live, { origin_live: false, origin_peer: null })
    await poll(page)
    await until(async () => await to(3).inputValue() === '', 'no target')
    assert.equal(await go.isDisabled(), true)
    Object.assign(live, { origin_live: true, origin_peer: 'pc/web' })
    await poll(page)
    await until(async () => await to(3).inputValue() === 'p|pc/web', 'the asker again')
    await go.click()
    await until(async () => (await page.locator('body').innerText()).includes('Send to web · pc'), 'the send sheet names the asker')
    await page.locator('[data-todosendcancel]').click()
    await head(page, 5).click()
    assert.equal(await to(5).inputValue(), 'new')
    assert.equal(await card(page, 5).locator('[data-todostart]').innerText(), 'Start')
  })

  t('the answer message in the chat shows as one line; a tap shows all of it', async ({ hub, page }) => {
    const answer = (id, n, of) => `[todo ${id}] The owner answered ${n} of ${of} questions.\nQ: Which version number?\nOwner chose: 9.0.0\nTell the owner when an answer no longer applies.`
    const full = answer(tid(1), 4, 4), peers = answer(tid(2), 1, 1)
    hub.state.thread = [
      { id: 'm1', dir: 'in', at: Date.now() - 3000, text: peers, state: 'read' },
      { id: 'm2', dir: 'out', at: Date.now() - 2000, text: full, state: 'read' },
      { id: 'm3', dir: 'out', at: Date.now() - 1000, text: answer('td_ffffffffffff', 1, 2), state: 'read' },
    ]
    await page.evaluate(() => { location.hash = '#/peer/' + encodeURIComponent('pc/web') })
    const lines = page.locator('.bubble.out .answerline')
    await lines.first().waitFor({ timeout: 10_000 })
    assert.deepEqual(await lines.allTextContents(), ['Todo answers: Release plan, 4 of 4', 'Todo answers: td_ffffffffffff, 1 of 2'])
    const line = lines.first(), bubble = page.locator('.bubble.out').first(), body = bubble.locator('.answerfull')
    assert.equal(await line.getAttribute('aria-expanded'), 'false')
    assert.equal(await line.locator('.todocaret').count(), 1)
    assert.equal(await body.isVisible(), false)
    const shut = await bubble.boundingBox()
    assert.ok(shut.height >= 44 && shut.height <= 48, `folded height ${shut.height}`)
    assert.equal((await line.boundingBox()).height >= 44, true, 'a 44 px target')
    // a peer's words are never folded or reworded
    assert.equal(await page.locator('.bubble.md .answerline').count(), 0)
    assert.match(await page.locator('.bubble.md').innerText(), /Owner chose: 9\.0\.0/)
    await shot(page, 'msg-folded')
    const y = (await line.boundingBox()).y
    await line.click()
    assert.equal(await line.getAttribute('aria-expanded'), 'true')
    assert.equal(await body.locator('span').innerText(), full)
    assert.ok(Math.abs((await line.boundingBox()).y - y) < 2, 'the line stays under the finger')
    await shot(page, 'msg-open')
    await page.evaluate(() => renderThread(true))      // a poll redraws the thread
    assert.equal(await body.isVisible(), true)
    await page.evaluate(() => { window.copied = []; copyText = x => { window.copied.push(x); return Promise.resolve(true) } })
    await body.locator('[data-msgcopy]').click()
    assert.deepEqual(await page.evaluate(() => window.copied), [full])
    await line.click()
    assert.equal(await body.isVisible(), false)
    // the same text as a prompt in the session's activity (a new session started with it)
    await page.evaluate(text => { addActivity([{ seq: 1, t: Date.now(), k: 'user', text }]); renderThread(true) }, full)
    assert.equal(await page.locator('.act.user .answerline').textContent(), 'Todo answers: Release plan, 4 of 4')
    assert.equal(await page.locator('.act.user .answerfull').isVisible(), false)
    // a long title is cut, the count stays
    hub.state.todos[0].title = 'Release plan for the next version with every open choice '.repeat(3)
    await poll(page)
    await page.evaluate(() => renderThread(true))
    const count = await line.locator('.answern').boundingBox(), edge = await bubble.boundingBox()
    assert.ok(count.x + count.width <= edge.x + edge.width, 'the count is inside the bubble')
    assert.equal(await line.locator('.answert').evaluate(e => e.scrollWidth > e.clientWidth), true)
  })

  t('the target of an open card stays when the hub changes who asked; he picks again', async ({ hub, page }) => {
    const live = hub.state.todos[2], other = hub.state.todos[7]      // 3: web · pc, 8: ops · nl
    delete hub.state.todos[6].questions      // a card without questions, the same asker
    const origin = (x, peer, conv) => Object.assign(x, { origin: { kind: 'node', node: peer.split('/')[0], via: 'cli', conv }, origin_live: true, origin_peer: peer })
    origin(live, 'pc/web', 'pc-web-conv')
    origin(hub.state.todos[6], 'pc/web', 'pc-web-conv')
    await poll(page)
    await head(page, 3).click()
    await option(page, 3, 'q1', 0).click()
    const sel = target(page, 3), shown = () => sel.evaluate(e => [e.value, e.selectedOptions[0]?.textContent])
    assert.equal(await sel.inputValue(), 'p|pc/web')
    const changed = async () => {
      await until(async () => await sel.inputValue() === '', 'no target')
      assert.deepEqual(await shown(), ['', 'Pick a target'])
      assert.match(await card(page, 3).innerText(), /Asker changed, pick a target\./)
      assert.equal(await sendBtn(page, 3).isDisabled(), true)
    }
    // the hub names another session while the select has the focus
    await sel.focus()
    origin(live, 'nl/ops', 'nl-ops-conv')
    await poll(page)
    await changed()
    // back to the one that asked: the same target again
    origin(live, 'pc/web', 'pc-web-conv')
    await poll(page)
    await until(async () => await sel.inputValue() === 'p|pc/web', 'the asker again')
    // and with nothing focused; then the same name on another conversation
    await page.evaluate(() => document.activeElement.blur())
    origin(live, 'nl/ops', 'nl-ops-conv')
    await poll(page)
    await changed()
    origin(live, 'pc/web', 'another-conv')
    await poll(page)
    await changed()
    await sel.selectOption('p|nl/ops')
    await sendBtn(page, 3).click()
    await until(async () => hub.state.sent.length === 1, 'sent')
    assert.equal(hub.state.sent[0].target.to, 'nl/ops')
    // the menu of a card without questions
    const menu = card(page, 7).locator('[data-todosend]')
    await head(page, 7).click()
    assert.equal(await menu.inputValue(), 'p|pc/web')
    origin(hub.state.todos[6], other.origin_peer, `${other.origin.node}-${other.origin.name}-conv`)
    await poll(page)
    await until(async () => await menu.inputValue() === '', 'no target in the menu')
    assert.match(await card(page, 7).innerText(), /Asker changed, pick a target\./)
    assert.equal(await card(page, 7).locator('[data-todostart]').isDisabled(), true)
  })

  t('the asker whose conversation the hub moved is still the asker', async ({ hub, page }) => {
    delete hub.state.todos[6].questions
    const origin = (x, conv, was) => Object.assign(x, { origin: { kind: 'node', node: 'pc', via: 'cli', conv, ...(was ? { was } : {}) }, origin_live: true, origin_peer: 'pc/web' })
    const cards = [hub.state.todos[2], hub.state.todos[6]]
    for (const c of cards) origin(c, 'pc-web-conv')
    await poll(page)
    await head(page, 3).click()
    await option(page, 3, 'q1', 0).click()
    await head(page, 7).click()
    const sel = target(page, 3), menu = card(page, 7).locator('[data-todosend]')
    assert.equal(await sel.inputValue(), 'p|pc/web')
    assert.equal(await menu.inputValue(), 'p|pc/web')
    hub.peers.find(p => p.conversation_id === 'pc-web-conv').conversation_id = 'pc-web-conv-2'
    for (const c of cards) origin(c, 'pc-web-conv-2', ['pc-web-conv'])
    await poll(page)
    await page.evaluate(() => loadTodoPeers())
    await until(async () => await sel.inputValue() === 'p|pc/web' && await menu.inputValue() === 'p|pc/web', 'still the asker')
    assert.doesNotMatch(await card(page, 3).innerText() + await card(page, 7).innerText(), /Asker changed/)
    await sendBtn(page, 3).click()
    await until(async () => hub.state.sent.length === 1, 'sent')
    assert.deepEqual(hub.state.sent[0].target, { kind: 'session', to: 'pc/web', conv: 'pc-web-conv-2' })
  })

  t('a card with the focus or unsent text does not fold away when its questions are answered elsewhere', async ({ hub, page }) => {
    const fold = page.locator('[data-todosent]')
    const elsewhere = async n => {
      const x = hub.state.todos[n - 1]
      for (const k of x.questions) k.answer = { text: 'from the other phone', at: Date.now(), send_id: 'other' }
      x.sends = [{ send_id: 'other', at: Date.now(), kind: 'session', peer: x.origin_peer, state: 'sent', qids: x.questions.map(k => k.id) }]
      x.rev++
      await poll(page)
      await until(async () => (await card(page, n).count()) === 0 || (await head(page, n).innerText()).includes('Sent to'), 'the answers arrived')
    }
    const focusIn = n => page.evaluate(id => [document.activeElement.tagName, document.activeElement.closest('[data-todocard]')?.getAttribute('data-todocard') === id], tid(n))
    await head(page, 3).click()
    await field(page, 3, 'q1').click()
    await page.keyboard.type('my long unsent text')
    await elsewhere(3)
    assert.equal(await card(page, 3).isVisible(), true)
    assert.equal(await fold.count(), 0)
    assert.deepEqual(await focusIn(3), ['TEXTAREA', true])
    // the typed text alone keeps it in Open
    await page.evaluate(() => document.activeElement.blur())
    await poll(page)
    const kept = card(page, 3).locator('textarea')
    assert.equal(await kept.inputValue(), 'my long unsent text')
    assert.equal(await kept.isVisible(), true)
    assert.equal(await fold.count(), 0)
    // cleared and left: now it goes
    await kept.fill('')
    await page.evaluate(() => document.activeElement.blur())
    await poll(page)
    await until(async () => await fold.count() === 1 && await card(page, 3).count() === 0, 'in the folded group')
    // the focus alone, nothing typed
    await head(page, 2).click()
    await field(page, 2, 'q1').click()
    await elsewhere(2)
    assert.equal(await card(page, 2).isVisible(), true)
    assert.deepEqual(await focusIn(2), ['TEXTAREA', true])
    await page.evaluate(() => document.activeElement.blur())
    await poll(page)
    await until(async () => await card(page, 2).count() === 0, 'gone once left')
    // his own send with the keyboard open still moves at once
    await head(page, 7).click()
    await field(page, 7, 'q1').click()
    await page.keyboard.type('yes, do it')
    await sendBtn(page, 7).click()
    await until(async () => await card(page, 7).count() === 0, 'sent and folded')
    assert.match(await fold.innerText(), /\(3\)/)
  })
}
