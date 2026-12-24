// The phone's Todo screen against the real hub: sessions ask with POST /v1/todos/add, the page (in Chrome, through a
// proxy that adds the passkey session cookie) answers, and the session gets the hub's message.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import { sha256 } from '../hub/conversations.js'
import { startHub, tmpDir } from './helpers.js'
import { createAuthenticator } from './software-authenticator.js'

const HOST = 'remote.test', ORIGIN = `https://${HOST}`
const NODES = { 'my-phone': { trust: 'auto' }, pc: { trust: 'auto' }, mac: { trust: 'auto' } }
const CONFIG = { remote_host: HOST, remote_phone_node: 'my-phone', remote_enroll_nodes: ['my-phone'] }
const CHROME = [process.env.CHROME_PATH, process.env.E2E_BROWSER, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(p => p && fs.existsSync(p))
let chromium = null
try { ({ chromium } = await import('playwright-core')) } catch { /* optional */ }
const skip = !chromium ? 'playwright-core missing' : !CHROME ? 'no Chromium/Chrome found (set CHROME_PATH)' : false

// enroll and log in a phone on the remote listener, then serve it to the browser with that session
async function setup(t, { now } = {}) {
  const h = await startHub({ nodes: NODES, config: CONFIG, dataDir: tmpDir(), now, hubOptions: { pushOptions: { allowInsecure: true } } })
  t.after(() => h.stop())
  const { port } = await h.hub.listenRemote('127.0.0.1', 0)
  const rq = (method, path, body) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: { host: HOST, origin: ORIGIN, 'content-type': 'application/json' } }, res => {
      let raw = ''
      res.on('data', c => { raw += c })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(raw) }))
    })
    req.on('error', reject)
    req.end(body === undefined ? undefined : JSON.stringify(body))
  })
  const auth = createAuthenticator()
  const { code } = (await h.call('my-phone', 'POST', '/v1/remote/enroll-code', {})).body
  const en = (await rq('POST', '/chat/enroll/options', { code })).body
  const reg = auth.create({ challenge: en.options.challenge, origin: ORIGIN, rpId: HOST })
  assert.equal((await rq('POST', '/chat/enroll/verify', { code, challenge_id: en.challenge_id, name: 'test phone', response: reg.response })).status, 200)
  const lo = (await rq('POST', '/chat/login/options', {})).body
  const a = auth.get({ challenge: lo.options.challenge, origin: ORIGIN, rpId: HOST })
  const lv = await rq('POST', '/chat/login/verify', { challenge_id: lo.challenge_id, response: { id: a.id, ...a.response } })
  assert.equal(lv.status, 200)
  const cookie = lv.headers['set-cookie'][0].split(';')[0]
  const proxy = http.createServer((req, res) => {
    const up = http.request({ host: '127.0.0.1', port, method: req.method, path: req.url, headers: { ...req.headers, host: HOST, origin: ORIGIN, cookie } }, r => { res.writeHead(r.statusCode, r.headers); r.pipe(res) })
    up.on('error', () => res.destroy())
    res.on('close', () => up.destroy())
    req.pipe(up)
  })
  await new Promise(r => proxy.listen(0, '127.0.0.1', r))
  t.after(() => new Promise(r => { proxy.closeAllConnections(); proxy.close(r) }))
  return { h, origin: `http://127.0.0.1:${proxy.address().port}` }
}

async function agent(h, node, session, sid = `sid-${node}-${session}`) {
  const r = await h.call(node, 'POST', '/v1/register', { session, session_id: sid, conversation_id: null })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  const hd = { 'x-mesh-token': r.body.token, 'x-mesh-session-id': r.body.session_id }
  return {
    async ask(body) {
      const x = await h.call(node, 'POST', '/v1/todos/add', { ...body, session }, hd)
      assert.equal(x.status, 200, JSON.stringify(x.body))
      return x.body
    },
    async inbox() {
      const { pointers } = (await h.call(node, 'GET', `/v1/pointers?session=${session}&wait=0`, undefined, hd)).body
      const out = []
      for (const p of pointers) out.push((await h.call(node, 'POST', '/v1/read', { session, msg_id: p.msg_id }, hd)).body.message.text)
      return out
    },
    poll: () => h.call(node, 'GET', '/v1/control/poll?session=agentd&wait=0', undefined, hd),
    leave: () => h.call(node, 'POST', '/v1/unregister', { session }, hd),
    reply: (id, body) => h.call(node, 'POST', '/v1/control/result', { session, id, ...body }, hd),
  }
}

const QS = [{ q: 'Which database?', options: ['sqlite', 'postgres'], recommended: 0, why: 'small' }, { q: 'Ship on Friday?' }, { q: 'Any name?' }]

test('the Todo screen against the real hub: answer, stale card, new session', { skip, timeout: 90_000 }, async t => {
  const x = await setup(t)
  const pc = await agent(x.h, 'pc', 'dev'), mac = await agent(x.h, 'mac', 'dev'), agentd = await agent(x.h, 'mac', 'agentd')
  const one = await pc.ask({ title: 'Storage choices', summary: 'Before the release.', questions: QS })
  const two = await mac.ask({ title: 'Cleanup', key: 'k', target: { dir: '/work/app' }, questions: [{ q: 'Delete?', options: ['Yes', 'No'] }, { q: 'Keep logs?' }] })

  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] })
  t.after(() => browser.close())
  const page = await (await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' })).newPage()
  const errors = []
  page.on('pageerror', e => errors.push(String(e)))
  const card = id => page.locator(`[data-todocard="${id}"]`)
  const head = id => card(id).locator('.todohead')
  const until = async (fn, what) => {
    for (let i = 0; i < 100; i++) { if (await fn()) return; await sleep(50) }
    assert.fail('timeout: ' + what + '\n' + await page.locator('#view').innerText())
  }

  await page.goto(`${x.origin}/chat#/todo/${one.id}`)      // the link of the "Questions from" push
  await until(async () => await head(one.id).count() === 1 && await head(one.id).getAttribute('aria-expanded') === 'true', 'the card opens')
  assert.match(await head(one.id).innerText(), /dev · pc[\s\S]*3 questions/)
  assert.match(await head(two.id).innerText(), /dev · mac[\s\S]*2 questions/)
  await card(one.id).locator(`[data-todoopt="${one.id}|q1|1"]`).click()
  await card(one.id).locator(`[data-todotext="${one.id}|q2"]`).fill('after the tests')
  await card(one.id).locator('[data-todoanswer]').click()
  await until(async () => (await head(one.id).innerText()).includes('Sent to dev · pc, 1 left'), 'sent')
  const [message] = await pc.inbox()
  assert.match(message, /The owner answered 2 of 3 questions\.[\s\S]*Q: Which database\?\nOwner chose: postgres[\s\S]*Q: Ship on Friday\?\nOwner wrote: after the tests[\s\S]*Not answered, parked \(this is no approval\): Any name\?/)

  // the session changes its question after the page has drawn it
  await head(two.id).click()
  await card(two.id).locator(`[data-todotext="${two.id}|q2"]`).fill('a week')
  await mac.ask({ title: 'Cleanup', key: 'k', target: { dir: '/work/app' }, questions: [{ q: 'Delete the old ones?', options: ['Yes', 'No'] }, { q: 'Keep logs?' }] })
  await card(two.id).locator('[data-todoanswer]').click()
  await until(async () => (await card(two.id).innerText()).includes('The questions changed, check again'), 'stale')
  await until(async () => (await card(two.id).innerText()).includes('Delete the old ones?'), 'the new card')
  assert.equal(await card(two.id).locator(`[data-todotext="${two.id}|q2"]`).inputValue(), 'a week')

  // a new session in the todo's directory, on a machine whose agentd is not there: nothing is sent, pick again
  await card(two.id).locator('[data-todoto]').selectOption('new')
  await card(two.id).locator('[data-todoanswer]').click()
  await until(async () => (await card(two.id).innerText()).includes('Pick a target again'), 'gone')
  assert.equal(await card(two.id).locator('[data-todoto]').inputValue(), '')

  // the agentd is there: the same passkey session and agentd path as a start
  const started = []
  let polling = true
  t.after(() => { polling = false })
  const serve = (async () => {
    while (polling) {
      for (const req of (await agentd.poll()).body.requests) {
        const start = req.action === 'start'
        if (start) started.push(req)
        await agentd.reply(req.id, { ok: true, result: start ? { id: 'fedcba9876543210', dir: '/work/app' } : { sessions: [] } })
      }
      await sleep(25)
    }
  })()
  await sleep(200)
  await card(two.id).locator('[data-todoto]').selectOption('new')
  await card(two.id).locator('[data-todoanswer]').click()
  await until(async () => (await head(two.id).innerText()).includes('Sent to new session on mac, 1 left'), 'started')
  polling = false
  await serve
  assert.equal(started.length, 1)
  assert.equal(started[0].params.dir, '/work/app')
  assert.match(started[0].params.prompt, /Q: Keep logs\?\nOwner wrote: a week/)
  assert.deepEqual(errors, [])
})

test('the Todo screen against the real hub: unread answers are taken back once the session is offline', { skip, timeout: 90_000 }, async t => {
  const clock = { t: Date.now() }
  const x = await setup(t, { now: () => clock.t })
  const pc = await agent(x.h, 'pc', 'dev')
  const todo = await pc.ask({ title: 'Storage choices', questions: QS })

  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] })
  t.after(() => browser.close())
  const page = await (await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' })).newPage()
  const errors = []
  page.on('pageerror', e => errors.push(String(e)))
  const card = page.locator(`[data-todocard="${todo.id}"]`)
  const until = async (fn, what) => {
    for (let i = 0; i < 100; i++) { if (await fn()) return; await sleep(50) }
    assert.fail('timeout: ' + what + '\n' + await page.locator('#view').innerText())
  }
  await page.goto(`${x.origin}/chat#/todo/${todo.id}`)
  await until(async () => await card.locator('[data-todoanswer]').isVisible(), 'the card opens')
  await card.locator(`[data-todoopt="${todo.id}|q1|1"]`).click()
  await card.locator('[data-todoanswer]').click()
  await until(async () => (await card.innerText()).includes('Sent to dev · pc'), 'sent')
  await card.locator('.todohead').click()
  assert.equal(await card.locator('[data-todorelease]').count(), 0, 'not while the session is live')

  clock.t += 600_000      // the session stopped polling: offline, its conversation not ended
  await page.evaluate(() => Promise.all([loadTodos(), loadTodoPeers()]).then(() => renderTodo()))
  await until(async () => (await card.innerText()).includes('dev · pc is offline'), 'offline')
  await card.locator('[data-todorelease]').click()
  await until(async () => (await card.innerText()).includes('Nothing was delivered'), 'taken back')
  assert.equal(await card.locator(`[data-todoopt="${todo.id}|q1|1"]`).getAttribute('aria-pressed'), 'true')
  assert.deepEqual(await pc.inbox(), [])
  assert.deepEqual(errors, [])
})

test('the Todo screen against the real hub: a picked session other than the asker is bound by its conversation', { skip, timeout: 90_000 }, async t => {
  const x = await setup(t)
  const pc = await agent(x.h, 'pc', 'dev'), mac = await agent(x.h, 'mac', 'dev')
  const todo = await mac.ask({ title: 'Storage choices', questions: QS })

  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] })
  t.after(() => browser.close())
  const page = await (await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' })).newPage()
  const errors = []
  page.on('pageerror', e => errors.push(String(e)))
  const card = page.locator(`[data-todocard="${todo.id}"]`)
  const until = async (fn, what) => {
    for (let i = 0; i < 100; i++) { if (await fn()) return; await sleep(50) }
    assert.fail('timeout: ' + what + '\n' + await page.locator('#view').innerText())
  }
  await page.goto(`${x.origin}/chat#/todo/${todo.id}`)
  await until(async () => await card.locator('option[value="p|pc/dev"]').count() === 1, 'the other session is offered')
  await card.locator('[data-todoto]').selectOption('p|pc/dev')
  await card.locator(`[data-todoopt="${todo.id}|q1|1"]`).click()
  await card.locator('[data-todoanswer]').click()
  await until(async () => (await card.innerText()).includes('Sent to dev · pc'), 'sent')
  assert.match((await pc.inbox()).join('\n'), /Q: Which database\?\nOwner chose: postgres/)
  assert.deepEqual(await mac.inbox(), [])
  assert.deepEqual(errors, [])
})

test('the Todo screen against the real hub: the send sheet of a card without questions goes to the conversation it was opened for, not to whoever holds the name', { skip, timeout: 90_000 }, async t => {
  const x = await setup(t)
  const first = await agent(x.h, 'pc', 'dev')
  const { todo } = await first.ask({ title: 'Park it', handoff: 'Finish the parked work.' })

  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] })
  t.after(() => browser.close())
  const page = await (await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' })).newPage()
  const errors = []
  page.on('pageerror', e => errors.push(String(e)))
  const until = async (fn, what) => {
    for (let i = 0; i < 100; i++) { if (await fn()) return; await sleep(50) }
    assert.fail('timeout: ' + what + '\n' + await page.locator('#view').innerText())
  }
  await page.goto(`${x.origin}/chat#/todo/${todo.id}`)
  await until(async () => await page.locator('[data-todosend]').count() === 1 && await page.locator('[data-todosend]').inputValue() === 'p|pc/dev', 'the asker is offered')
  await page.locator('[data-todostart]').click()
  await page.locator('[data-todosendgo]').waitFor()
  // the sheet is open: that session goes and another one takes its name
  await first.leave()
  const next = await agent(x.h, 'pc', 'dev', 'sid-after')
  await page.locator('[data-todosendgo]').click()
  await until(async () => await page.locator('[data-todosendgo]').count() === 0 || (await page.locator('body').innerText()).includes('nothing was sent'), 'an answer from the hub')
  assert.deepEqual(await next.inbox(), [], 'the new holder of the name got the text')
  assert.equal(await page.locator('[data-todosendgo]').count(), 1, 'the sheet keeps the text')
  assert.deepEqual(errors, [])
})
