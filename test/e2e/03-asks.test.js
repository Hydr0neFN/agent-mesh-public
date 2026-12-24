// E2E-4: the ask lifecycle. A Claude Code session (real MCP server over stdio) posts asks; the phone lists and answers them over the
// real HTTP API and in the real /chat page (headless browser); the answer reaches the session; the blocking-ask push, a subagent's
// ask (from_agent) and the withdrawn-ask notification tap are checked on the way. docs/MOBILE.md "Asks".
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { startE2E, until, sleep, closeBrowser } from './harness.js'
import { allText } from '../acceptance/helpers.js'

after(closeBrowser)

const ASK_ID = /^ask_[a-z0-9]{8,40}$/
const phoneAsks = async x => (await x.phone.get('/v1/chat/asks')).body
const answer = (x, ask_id, a) => x.phone.post('/v1/chat/asks/answer', { ask_id, ...a })
// the msg_id of the "New message <id> from phone/mobile" pointer the postman handed to the session
const answerMsgId = dev => {
  for (const c of dev.claude.calls()) { const m = /New message (\S+) from phone\/mobile/.exec(allText(c)); if (m) return m[1] }
  return null
}

test('E2E-4 ask lifecycle over API and MCP: post, dedupe, phone lists and answers, session gets the answer, consumed when the answer message is read', async () => {
  const x = await startE2E()
  try {
    const dev = await x.session('dev')
    const post = { question: 'Which database?', options: ['sqlite', 'postgres'], dedupe_key: 'db-choice' }
    const a = await dev.ok('ask_post', post)
    assert.match(a.ask_id, ASK_ID)
    assert.deepEqual([a.status, a.existing, a.mine], ['open', false, true])
    const again = await dev.ok('ask_post', post)
    assert.deepEqual([again.ask_id, again.existing], [a.ask_id, true])

    // the phone sees one open (non-blocking) ask from pc/dev, and the counts say so
    const list = await phoneAsks(x)
    assert.equal(list.asks.length, 1)
    const row = list.asks[0]
    assert.deepEqual([row.ask_id, row.group, row.status, row.from, row.question, row.options, row.blocking], [a.ask_id, 'open', 'open', 'pc/dev', 'Which database?', ['sqlite', 'postgres'], false])
    assert.deepEqual(list.counts, { blocking: 0, open: 1, info: 0, answered: 0, badge: 1 })
    assert.deepEqual((await x.phone.get('/v1/chat/asks/count')).body, list.counts)
    assert.equal((await dev.ok('ask_wait', { ask_id: a.ask_id, timeout: 0 })).status, 'pending')

    // the owner taps option 1
    const r = await answer(x, a.ask_id, { option: 1 })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(r.body.ask.status, 'answered')
    assert.equal(r.body.ask.answer, 'postgres')
    assert.deepEqual(r.body.counts, { blocking: 0, open: 0, info: 0, answered: 1, badge: 0 })

    // the first answer stays; a second one is refused
    const second = await answer(x, a.ask_id, { option: 0 })
    assert.equal(second.status, 409)
    assert.equal(second.body.error, 'already_answered')

    // the session reads the answer through ask_wait / ask_get: tapped option, index and letter per the docs
    const w = await dev.ok('ask_wait', { ask_id: a.ask_id, timeout: 5 })
    assert.equal(w.status, 'answered')
    assert.equal(w.untrusted_data, true)
    assert.deepEqual(
      [w.ask.answer, w.ask.answer_index, w.ask.answer_picked, w.ask.answer_letter, w.ask.answer_option, w.ask.answer_rest, w.ask.answered_by],
      ['postgres', 1, true, 'B', 'postgres', null, 'phone'])
    // reading it with get / wait does not consume it: still answered and still listed
    const g = await dev.ok('ask_get', { ask_id: a.ask_id })
    assert.equal(g.status, 'answered')
    const l1 = await dev.ok('ask_list', {})
    assert.deepEqual(l1.asks.map(e => [e.ask_id, e.status]), [[a.ask_id, 'answered']])

    // the answer also came as an ordinary mesh message that woke the idle session; reading it closes the ask by itself
    const id = await until(() => answerMsgId(dev), 'the postman call for the answer message', 30000, 100)
    assert.equal((await dev.ok('ask_get', { ask_id: a.ask_id })).status, 'answered', 'not consumed before the message is read')
    const msg = await dev.ok('mesh_read', { msg_id: id })
    assert.equal(msg.from, 'phone/mobile')
    assert.match(msg.text, new RegExp(`to your ask ${a.ask_id}`))
    assert.match(msg.text, /The owner picked B \(postgres\)/)
    await until(async () => (await dev.ok('ask_get', { ask_id: a.ask_id })).status === 'consumed', 'the ask to be consumed by the read', 8000, 100)

    // final state: gone from the session's list, in the phone's answered group as consumed, still not answerable again
    assert.deepEqual((await dev.ok('ask_list', {})).asks, [])
    const fin = await phoneAsks(x)
    assert.deepEqual(fin.asks.map(e => [e.ask_id, e.group, e.status, e.answer]), [[a.ask_id, 'answered', 'consumed', 'postgres']])
    assert.equal((await answer(x, a.ask_id, { option: 0 })).status, 409)
    // consume is optional and idempotent
    assert.equal((await dev.ok('ask_consume', { ask_id: a.ask_id })).status, 'consumed')
  } finally { await x.stop() }
})

test('E2E-4 blocking ask push: "Answer needed", the session name, tag ask:<id>, url /chat#/asks/<id>, badge counts open asks, terminal presence does not hold it back', async () => {
  const x = await startE2E()
  try {
    const dev = await x.session('dev')
    await x.phone.subscribe()

    // the owner is typing in a terminal right now (that holds back "finished" pushes, never a blocking ask)
    const term = await x.rawSession('term')
    const act = await term.call('POST', '/v1/activity', { session: 'term', events: [{ id: 'u1', t: Date.now(), k: 'user', text: 'typing at the keyboard' }] })
    assert.equal(act.status, 200, JSON.stringify(act.body))
    assert.ok(act.body.accepted >= 1, JSON.stringify(act.body))

    const a = await dev.ok('ask_post', { question: 'Deploy to production now?', options: ['yes', 'no'], dedupe_key: 'deploy', blocking: true })
    const [p] = await x.push.waitFor(1)
    assert.equal(p.title, 'Answer needed')
    assert.equal(p.body, 'dev')
    assert.equal(p.tag, `ask:${a.ask_id}`)
    assert.equal(p.url, `/chat#/asks/${a.ask_id}`)
    assert.equal(p.badge, 1)
    assert.equal((await phoneAsks(x)).asks[0].group, 'blocking')

    // a dedupe hit pushes nothing; a non-blocking ask pushes nothing; the second blocking ask carries badge 3 (every open ask counts)
    await dev.ok('ask_post', { question: 'Deploy to production now?', options: ['yes', 'no'], dedupe_key: 'deploy', blocking: true })
    await dev.ok('ask_post', { question: 'Which colour?', options: ['red'], dedupe_key: 'colour' })
    await x.push.quiet(1)
    const b = await dev.ok('ask_post', { question: 'Second blocking one?', options: ['ok'], dedupe_key: 'second', blocking: true })
    const pushes = await x.push.waitFor(2)
    assert.equal(pushes[1].tag, `ask:${b.ask_id}`)
    assert.equal(pushes[1].badge, 3)
    assert.deepEqual((await x.phone.get('/v1/chat/asks/count')).body, { blocking: 2, open: 1, info: 0, answered: 0, badge: 3 })

    // the answer pushes nothing
    assert.equal((await answer(x, a.ask_id, { option: 0 })).status, 200)
    await x.push.quiet(2)
  } finally { await x.stop() }
})

test('E2E-4 subagent ask (from_agent): listed with the agent label, the answer is read by the agent with ask_wait / ask_get and is not pushed into the session', async () => {
  const x = await startE2E()
  try {
    const dev = await x.session('dev')
    const a = await dev.ok('ask_post', { question: 'Rename the module?', options: ['rename', 'keep'], dedupe_key: 'rename', from_agent: 'reviewer-1' })
    const row = (await phoneAsks(x)).asks.find(e => e.ask_id === a.ask_id)
    assert.deepEqual([row.from, row.from_agent, row.from_session], ['pc/dev', 'reviewer-1', 'dev'])
    assert.equal((await dev.ok('ask_get', { ask_id: a.ask_id })).ask.from_agent, 'reviewer-1')

    // the agent is already parked in ask_wait when the owner answers: that wait is released with the answer
    const waiting = dev.ok('ask_wait', { ask_id: a.ask_id, timeout: 20 })
    await sleep(300)
    assert.equal((await answer(x, a.ask_id, { option: 0 })).status, 200)
    const w = await waiting
    assert.equal(w.status, 'answered')
    assert.deepEqual([w.ask.answer, w.ask.answer_index, w.ask.answer_picked, w.ask.from_agent], ['rename', 0, true, 'reviewer-1'])

    // docs: "its answer is only readable with ask_get / ask_wait": no mesh message wakes the session, and nothing consumes the ask until ask_consume
    await sleep(800)
    assert.equal(dev.claude.calls().length, 0, 'no postman call for a subagent answer')
    assert.equal((await dev.ok('ask_get', { ask_id: a.ask_id })).status, 'answered')
    assert.equal((await dev.ok('ask_consume', { ask_id: a.ask_id })).status, 'consumed')
    assert.equal((await dev.ok('ask_get', { ask_id: a.ask_id })).status, 'consumed')
    assert.equal((await phoneAsks(x)).asks.find(e => e.ask_id === a.ask_id).status, 'consumed')
  } finally { await x.stop() }
})

test('E2E-4 withdrawn ask: leaves the open list, cannot be answered, and a notification tap on it lands on the session thread with a note (browser)', async () => {
  const x = await startE2E({ phoneSession: 'mobile-api' })
  try {
    const dev = await x.session('dev')
    await x.phone.subscribe()
    const a = await dev.ok('ask_post', { question: 'Ship it?', options: ['yes', 'no'], dedupe_key: 'ship', blocking: true })
    const [p] = await x.push.waitFor(1)
    const target = p.url
    assert.equal(target, `/chat#/asks/${a.ask_id}`)
    assert.equal((await x.phone.get('/v1/chat/asks/count')).body.badge, 1)

    const wd = await dev.ok('ask_withdraw', { ask_id: a.ask_id })
    assert.deepEqual([wd.ask_id, wd.status], [a.ask_id, 'withdrawn'])
    const list = await phoneAsks(x)
    assert.deepEqual(list.asks, [])
    assert.deepEqual(list.counts, { blocking: 0, open: 0, info: 0, answered: 0, badge: 0 })
    // the tapped target names the ask: the hub still returns that one id (any status) so the page can land on its session
    const want = await x.phone.get(`/v1/chat/asks?ask=${a.ask_id}`)
    assert.deepEqual(want.body.asks.map(e => [e.ask_id, e.status]), [[a.ask_id, 'withdrawn']])
    const late = await answer(x, a.ask_id, { option: 0 })
    assert.equal(late.status, 409)
    assert.equal(late.body.error, 'ask_closed')

    // the user's own navigation to #/asks/<id> never redirects: the Inbox shows the card greyed out
    // no service worker: with one registered, the second navigation of the same page fails (net::ERR_FAILED) behind the harness proxy; the tap goes through the Cache API either way
    const page = await x.openPage({ hash: '#' + target.split('#')[1], serviceWorkers: 'block' })
    await page.waitForSelector(`[data-askcard="${a.ask_id}"]`)
    assert.ok((await page.textContent(`[data-askcard="${a.ask_id}"]`)).includes('Ship it?'))
    assert.ok(await page.$(`[data-askcard="${a.ask_id}"].off`), 'the card is greyed')
    assert.equal(await page.$(`[data-askcard="${a.ask_id}"] [data-askopt]`), null, 'no option buttons on a withdrawn ask')
    assert.equal(new URL(page.url()).hash, `#/asks/${a.ask_id}`)

    // a notification tap leaves the target in the Cache API where the service worker puts it; the page reads it on start
    await page.evaluate(async url => {
      const c = await caches.open('mesh-pending-open')
      await c.put('/chat/pending-open', new Response(JSON.stringify({ url, ts: Date.now() }), { headers: { 'content-type': 'application/json' } }))
    }, target)
    await page.goto(new URL('/chat', page.url()).href)
    await until(() => decodeURIComponent(new URL(page.url()).hash) === '#/peer/pc/dev', 'the tap to land on the asking session thread', 8000, 100)
    await page.waitForSelector('#input', { state: 'visible' })
    await until(async () => (await page.textContent('#toast')).includes('That question was withdrawn'), 'the withdrawn note', 8000, 50)
    assert.equal(await page.$('[data-askcard]'), null, 'no dead ask view')
    assert.deepEqual(page.errors, [])
  } finally { await x.stop() }
})

test('E2E-4 ask in the browser: #/asks shows the card and its option buttons, a click answers it, the session gets the answer, no page errors', async () => {
  const x = await startE2E({ phoneSession: 'mobile-api' })
  try {
    const dev = await x.session('dev')
    const a = await dev.ok('ask_post', { question: 'Merge the branch?', options: ['merge now', 'wait'], dedupe_key: 'merge', blocking: true })
    const page = await x.openPage({ hash: '#/asks' })
    const card = `[data-askcard="${a.ask_id}"]`
    await page.waitForSelector(card)
    const text = await page.textContent(card)
    assert.ok(text.includes('Merge the branch?') && text.includes('pc/dev'), text)
    assert.ok((await page.textContent('body')).includes('Needs an answer'), 'a blocking ask sits in the "Needs an answer" section')
    assert.deepEqual(await page.$$eval(`${card} [data-askopt]`, bs => bs.map(b => b.textContent.trim())), ['merge now', 'wait'])

    await page.click(`${card} [data-askopt="${a.ask_id}|0"]`)
    const w = await dev.ok('ask_wait', { ask_id: a.ask_id, timeout: 10 })
    assert.equal(w.status, 'answered')
    assert.deepEqual([w.ask.answer, w.ask.answer_index, w.ask.answer_picked, w.ask.answer_letter], ['merge now', 0, true, 'A'])
    // without a reload the card stays as its receipt line for ASK_RECEIPT_MS (8 s), then leaves the open sections for the collapsed "Answered (1)" group, where it shows the answer and no buttons
    await page.waitForSelector('[data-askans]', { timeout: 20000 })
    assert.equal(await page.$(card), null, 'not an open card any more')
    assert.match(await page.textContent('[data-askans]'), /Answered \(1\)/)
    await page.click('[data-askans]')
    await page.waitForSelector(`${card} .askans .recpt`)
    assert.ok((await page.textContent(`${card} .askans .recpt`)).includes('merge now'))
    assert.equal(await page.$(`${card} [data-askopt]`), null)
    assert.deepEqual(page.errors, [])
  } finally { await x.stop() }
})
