// E2E-3: one thread both ways. The phone talks to a Claude Code session (real MCP server over stdio) and the
// session answers: first through the API (POST /v1/send -> postman -> mesh_read / mesh_reply -> /v1/chat/thread), then
// through the real /chat page in a headless browser (#input / #send, hash #/peer/pc%2Fdev).
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { startE2E, until, closeBrowser } from './harness.js'
import { allText } from '../acceptance/helpers.js'

after(closeBrowser)

const ID = /^[A-Za-z0-9_-]{8,}$/
const msgsText = page => page.evaluate(() => (document.querySelector('.msgs')?.textContent ?? ''))
const peerQ = '/v1/chat/thread?peer=' + encodeURIComponent('pc/dev')

test('E2E-3 thread both ways over the API: phone sends, the postman wakes the session, it reads and replies, thread and unread follow', async () => {
  const x = await startE2E()
  try {
    const dev = await x.session('dev')
    const body = 'hello dev from the phone, SECRET-BODY-e2e3'

    const sent = await x.phone.post('/v1/send', { to: 'pc/dev', text: body, from_session: 'mobile' })
    assert.equal(sent.status, 200, JSON.stringify(sent.body))
    const id = sent.body.msg_id
    assert.match(id, ID)
    assert.equal(sent.body.to, 'pc/dev')

    // the idle session is woken by the postman: the pointer names the sender and the msg_id, never the body
    const [call] = await until(() => { const c = dev.claude.callsFor(id); return c.length && c }, 'the postman call for the phone message', 30000, 100)
    const pointer = allText(call)
    assert.ok(pointer.includes('phone/mobile'), 'the pointer names the sender')
    assert.ok(!pointer.includes('SECRET-BODY-e2e3'), 'the pointer must not carry the body')
    // the hub marks it notified once the postman call has returned, so this can come a moment after the call itself
    await until(async () => (await x.hub.call('phone', 'GET', `/v1/status?session=mobile&msg_id=${id}`, undefined, x.phone.headers)).body.state === 'notified', 'the state notified (handed over, not read yet)', 10000, 100)

    const read = await dev.ok('mesh_read', { msg_id: id })
    assert.equal(read.text, body)
    assert.equal(read.from, 'phone/mobile')
    assert.equal(read.msg_id, id)
    const st = await x.hub.call('phone', 'GET', `/v1/status?session=mobile&msg_id=${id}`, undefined, x.phone.headers)
    assert.equal(st.status, 200, JSON.stringify(st.body))
    assert.equal(st.body.state, 'read')
    assert.equal((await dev.ok('mesh_status', { msg_id: id })).state, 'read')

    const reply = await dev.ok('mesh_reply', { msg_id: id, text: 'hello phone from dev' })
    assert.match(reply.msg_id, ID)
    assert.notEqual(reply.msg_id, id)

    // the home list has the reply as the newest message, unread until the thread is opened
    const list = await x.phone.get('/v1/chat/threads')
    assert.equal(list.status, 200)
    assert.equal(list.body.threads.filter(t => t.peer === 'pc/dev').length, 1)
    const row = list.body.threads.find(t => t.peer === 'pc/dev')
    assert.equal(row.last_text, 'hello phone from dev')
    assert.equal(row.last_dir, 'in')
    assert.equal(row.unread, 1)

    // both directions are in the thread, in order; the reply points at the original
    const thread = await x.phone.get(peerQ)
    assert.equal(thread.status, 200)
    const [e0, e1] = thread.body.entries
    assert.equal(thread.body.entries.length, 2)
    assert.deepEqual([e0.dir, e0.id, e0.text, e0.state], ['out', id, body, 'read'])
    assert.deepEqual([e1.dir, e1.id, e1.text, e1.reply_to], ['in', reply.msg_id, 'hello phone from dev', id])

    // opening the thread cleared the badge
    await until(async () => (await x.phone.get('/v1/chat/threads')).body.threads.find(t => t.peer === 'pc/dev')?.unread === 0, 'the thread to be marked read', 8000, 150)
  } finally { await x.stop() }
})

test('E2E-3 thread both ways in the browser: #input / #send, the session reads it, its reply appears without a reload, no page errors', async () => {
  // the page is the phone's session "mobile"; the API phone of the harness is a second chat session, so it cannot read the page's thread
  const x = await startE2E({ phoneSession: 'mobile-api' })
  try {
    const dev = await x.session('dev')
    const page = await x.openPage({ hash: '#/peer/' + encodeURIComponent('pc/dev') })
    await page.waitForSelector('#input', { state: 'visible' })
    assert.equal(await page.isVisible('#send'), false, 'no Send button without text')
    assert.equal(decodeURIComponent(new URL(page.url()).hash), '#/peer/pc/dev')

    const text = 'sent from the real chat page'
    await page.fill('#input', text)
    await page.waitForSelector('#send', { state: 'visible' })
    await page.click('#send')

    // the phone's own bubble is in the thread at once
    await until(async () => (await msgsText(page)).includes(text), 'the sent text in the thread view', 8000, 100)

    // the session is woken and reads exactly that text: the msg_id comes from the page session's own thread on the hub
    const creds = JSON.parse(await page.evaluate(() => localStorage.getItem('agentMeshChat.v1')))
    const headers = { 'x-mesh-token': creds.token, 'x-mesh-session-id': creds.session_id }
    const entry = await until(async () => {
      const t = await x.hub.call('phone', 'GET', peerQ.replace('/thread?', '/thread?session=mobile&'), undefined, headers)
      return (t.body.entries ?? []).find(e => e.dir === 'out' && e.text === text) ?? null
    }, 'the browser-sent message on the hub', 15000, 150)
    assert.match(entry.id, ID)
    await until(() => dev.claude.callsFor(entry.id).length, 'the postman call for the browser message', 30000, 100)
    const read = await dev.ok('mesh_read', { msg_id: entry.id })
    assert.equal(read.text, text)
    assert.equal(read.from, 'phone/mobile')

    // the session answers; the page shows the reply without a reload
    const reply = await dev.ok('mesh_reply', { msg_id: entry.id, text: 'reply from the session' })
    assert.match(reply.msg_id, ID)
    await until(async () => (await msgsText(page)).includes('reply from the session'), 'the session reply in the thread view', 15000, 150)
    assert.ok((await msgsText(page)).includes(text), 'the phone bubble is still there')

    // the hash still names the same conversation, and nothing threw
    assert.equal(decodeURIComponent(new URL(page.url()).hash), '#/peer/pc/dev')
    assert.deepEqual(page.errors, [])
  } finally { await x.stop() }
})
