import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startHub, tmpDir } from './helpers.js'
import zlib from 'node:zlib'
import { escapeHtml, chatPage, chatIconPng, CHAT_SESSION_RE, MAX_ENTRY_TEXT } from '../hub/chat.js'

const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'read-only' } }

async function withHub(fn, opts = {}) {
  const h = await startHub({ nodes: NODES, ...opts })
  try { await fn(h) } finally { await h.stop() }
}

const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })

// A Claude Code session (MCP mode) on `node`.
async function registerSession(h, node, session) {
  const r = await h.call(node, 'POST', '/v1/register', { session, session_id: `sid-${node}-${session}` })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return { ...r.body, headers: hdr(r.body) }
}

// What the phone UI does on load.
async function registerPhone(h, node = 'phone') {
  const r = await h.call(node, 'POST', '/v1/register', { session: 'mobile', session_id: `web-${node}`, chat: true, poll_wait_s: 0 })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return { ...r.body, headers: hdr(r.body) }
}

const threads = (h, p, node = 'phone') => h.call(node, 'GET', '/v1/chat/threads?session=mobile', undefined, p.headers)
const thread = (h, p, peer, node = 'phone') => h.call(node, 'GET', `/v1/chat/thread?session=mobile&peer=${encodeURIComponent(peer)}`, undefined, p.headers)
const send = (h, p, to, text) => h.call('phone', 'POST', '/v1/send', { to, text, from_session: 'mobile' }, p.headers)

test('the mobile page is self-contained; the tailnet listener does not serve it at all (only the passkey origin does)', async () => {
  await withHub(async h => {
    const html = chatPage()
    assert.match(html, /<meta name="viewport"/)
    assert.match(html, /prefers-color-scheme:dark/)
    assert.match(html, /localStorage/)
    assert.doesNotMatch(html, /(src|href)=["']https?:/i, 'no external resources')
    assert.doesNotMatch(html, /__ESCAPE_HTML__/)
    assert.ok(html.includes(escapeHtml.toString()), 'the page embeds the tested escape helper')

    // tailnet listener: no phone page for anybody
    for (const node of ['phone', 'pc', 'stranger', 'none']) assert.notEqual((await fetch(h.url + '/chat', { headers: { 'x-test-node': node } })).status, 200, node)
    assert.equal((await fetch(h.url + '/chat', { headers: { 'x-test-node': 'phone' } })).status, 404)
    // passkey origin: the page (script and style as separate files) with the strict CSP
    const res = await fetch(h.phoneUrl + '/chat')
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type'), /^text\/html/)
    assert.match(res.headers.get('content-security-policy'), /connect-src 'self'/)
    assert.equal(res.headers.get('x-frame-options'), 'DENY')
  })
})

test('phone registers as <node>/mobile and sees the other sessions', async () => {
  await withHub(async h => {
    await registerSession(h, 'pc', 'dev')
    const phone = await registerPhone(h)
    assert.equal(phone.address, 'phone/mobile')

    const peers = (await h.call('phone', 'GET', '/v1/peers')).body
    assert.equal(peers.you.node, 'phone')
    const byAddr = Object.fromEntries(peers.peers.map(p => [p.address, p]))
    assert.equal(byAddr['pc/dev'].online, true)
    assert.equal(typeof byAddr['pc/dev'].last_seen, 'number')
    assert.equal(byAddr['pc/dev'].chat, undefined)
    assert.equal(byAddr['phone/mobile'].chat, true)
    assert.equal(byAddr['phone/mobile'].online, true)
  })
})

test('chat endpoints need the phone session token; only mobile* sessions can be chat sessions', async () => {
  await withHub(async h => {
    const phone = await registerPhone(h)
    assert.equal((await h.call('phone', 'GET', '/v1/chat/threads?session=mobile')).status, 401)
    assert.equal((await h.call('phone', 'GET', '/v1/chat/threads?session=mobile', undefined, { 'x-mesh-token': 'nope' })).status, 401)
    assert.equal((await threads(h, phone)).status, 200)
    // another node cannot use the phone's token: "pc/mobile" does not exist
    assert.equal((await threads(h, phone, 'pc')).status, 404)
    // the tailnet listener refuses a chat registration outright; an ordinary session registered without it gets no chat log
    const rr = await fetch(h.url + '/v1/register', { method: 'POST', headers: { 'x-test-node': 'pc', 'content-type': 'application/json' }, body: JSON.stringify({ session: 'dev2', session_id: 'sid-dev2', chat: true }) })
    assert.equal(rr.status, 403)
    const r = await h.call('phone', 'POST', '/v1/register', { session: 'dev', session_id: 'sid-dev' })     // an ordinary session of the phone node
    const t = await fetch(h.phoneUrl + '/v1/chat/threads?session=dev', { headers: hdr(r.body) })
    assert.equal(t.status, 403)
    assert.equal((await t.json()).error, 'not_chat')
    assert.equal((await thread(h, phone, '')).status, 400)
    assert.ok(CHAT_SESSION_RE.test('mobile') && CHAT_SESSION_RE.test('mobile-2') && !CHAT_SESSION_RE.test('dev') && !CHAT_SESSION_RE.test('mobilex'))
  })
})

test('phone sends to a session, the session reads it with the phone node trust', async () => {
  await withHub(async h => {
    const dev = await registerSession(h, 'pc', 'dev')
    const phone = await registerPhone(h)

    const sent = await send(h, phone, 'pc/dev', 'status of the build?')
    assert.equal(sent.status, 200, JSON.stringify(sent.body))

    // the phone's view: outgoing, queued
    let t = (await thread(h, phone, 'pc/dev')).body
    assert.equal(t.entries.length, 1)
    assert.deepEqual([t.entries[0].dir, t.entries[0].text, t.entries[0].state], ['out', 'status of the build?', 'queued'])

    // the session's side: pointer, then read; stamped by the hub
    const ptr = (await h.call('pc', 'GET', '/v1/pointers?session=dev', undefined, dev.headers)).body.pointers
    assert.equal(ptr.length, 1)
    assert.equal(ptr[0].from, 'phone/mobile')
    assert.equal(ptr[0].trust, 'auto')
    const read = await h.call('pc', 'POST', '/v1/read', { session: 'dev', msg_id: sent.body.msg_id }, dev.headers)
    assert.equal(read.status, 200)
    assert.equal(read.body.message.text, 'status of the build?')
    assert.equal(read.body.message.from_node, 'phone')
    assert.equal(read.body.message.from_session, 'mobile')
    assert.equal(read.body.message.trust, 'auto')
    await new Promise(r => setTimeout(r, 30))    // the state flips once the response was written

    // delivery status follows, and the text survives the body being dropped from the hub
    t = (await thread(h, phone, 'pc/dev')).body
    assert.equal(t.entries[0].state, 'read')
    assert.equal(t.entries[0].text, 'status of the build?')
  })
})

test('session replies with mesh_reply and the phone sees it threaded in the history', async () => {
  await withHub(async h => {
    const dev = await registerSession(h, 'pc', 'dev')
    const phone = await registerPhone(h)
    const sent = (await send(h, phone, 'pc/dev', 'ping')).body

    const reply = await h.call('pc', 'POST', '/v1/reply', { session: 'dev', msg_id: sent.msg_id, text: 'pong <b>bold</b>' }, dev.headers)
    assert.equal(reply.status, 200, JSON.stringify(reply.body))
    assert.equal(reply.body.to, 'phone/mobile')

    // thread list: one unread conversation with the preview
    const list = (await threads(h, phone)).body.threads
    assert.equal(list.length, 1)
    assert.deepEqual([list[0].peer, list[0].unread, list[0].last_dir, list[0].last_text], ['pc/dev', 1, 'in', 'pong <b>bold</b>'])
    // another conversation's thread does not read it
    await send(h, phone, 'pc/dev', 'second')
    assert.equal((await thread(h, phone, 'mac/other')).body.entries.length, 0)
    assert.equal((await threads(h, phone)).body.threads[0].unread, 1)

    const t = (await thread(h, phone, 'pc/dev')).body
    assert.deepEqual(t.entries.map(e => [e.dir, e.text]), [['out', 'ping'], ['in', 'pong <b>bold</b>'], ['out', 'second']])
    assert.equal(t.entries[1].reply_to, sent.msg_id)       // threaded under the phone's message
    assert.equal(t.entries[0].phone, undefined)

    // opening the thread read the reply: unread is 0 and the replier's receipt says read
    assert.equal((await threads(h, phone)).body.threads[0].unread, 0)
    const receipt = await h.call('pc', 'GET', `/v1/status?session=dev&msg_id=${reply.body.msg_id}`, undefined, dev.headers)
    assert.equal(receipt.body.state, 'read')
  })
})

test('a session can start the conversation; a bare-node sender shows up as its own thread', async () => {
  await withHub(async h => {
    const dev = await registerSession(h, 'pc', 'dev')
    const phone = await registerPhone(h)
    const r = await h.call('pc', 'POST', '/v1/send', { to: 'phone/mobile', text: 'build finished', from_session: 'dev' }, dev.headers)
    assert.equal(r.status, 200)
    await h.call('mac', 'POST', '/v1/send', { to: 'phone/mobile', text: 'from a bare node' })
    const list = (await threads(h, phone)).body.threads.map(t => [t.peer, t.unread]).sort()
    assert.deepEqual(list, [['mac', 1], ['pc/dev', 1]])
    assert.equal((await thread(h, phone, 'mac')).body.entries[0].text, 'from a bare node')
  })
})

test('chat history survives a hub restart', async () => {
  const dataDir = tmpDir()
  const h1 = await startHub({ nodes: NODES, dataDir })
  await registerSession(h1, 'pc', 'dev')
  const p1 = await registerPhone(h1)
  await send(h1, p1, 'pc/dev', 'remember me')
  await h1.stop()

  const h2 = await startHub({ nodes: NODES, dataDir })
  try {
    const t = await h2.call('phone', 'GET', '/v1/chat/thread?session=mobile&peer=pc%2Fdev', undefined, p1.headers)
    assert.equal(t.status, 200, JSON.stringify(t.body))
    assert.deepEqual(t.body.entries.map(e => e.text), ['remember me'])
  } finally { await h2.stop() }
})

test('escapeHtml neutralises markup, attribute breakouts and non-strings', () => {
  assert.equal(escapeHtml('<script>alert(1)</script>'), '&lt;script&gt;alert(1)&lt;/script&gt;')
  assert.equal(escapeHtml('"><img src=x onerror=alert(1)>'), '&quot;&gt;&lt;img src=x onerror=alert(1)&gt;')
  assert.equal(escapeHtml(`a'b & c`), 'a&#39;b &amp; c')
  assert.equal(escapeHtml('&lt;'), '&amp;lt;')           // no double-decoding games
  assert.equal(escapeHtml(null), '')
  assert.equal(escapeHtml(undefined), '')
  assert.equal(escapeHtml(42), '42')
})

test('unread counts are per peer and cleared only by opening that peer', async () => {
  await withHub(async h => {
    const dev = await registerSession(h, 'pc', 'dev')
    const ops = await registerSession(h, 'pc', 'ops')
    const phone = await registerPhone(h)
    for (const [from, s, text] of [['dev', dev, 'a'], ['dev', dev, 'b'], ['dev', dev, 'c'], ['ops', ops, 'd']]) {
      await h.call('pc', 'POST', '/v1/send', { to: 'phone/mobile', text, from_session: from }, s.headers)
    }
    const unread = async () => Object.fromEntries((await threads(h, phone)).body.threads.map(t => [t.peer, t.unread]))
    assert.deepEqual(await unread(), { 'pc/dev': 3, 'pc/ops': 1 })
    await thread(h, phone, 'pc/dev')
    assert.deepEqual(await unread(), { 'pc/dev': 0, 'pc/ops': 1 })
    // new mail after opening counts again
    await h.call('pc', 'POST', '/v1/send', { to: 'phone/mobile', text: 'e', from_session: 'dev' }, dev.headers)
    assert.deepEqual(await unread(), { 'pc/dev': 1, 'pc/ops': 1 })
    // newest conversation first
    assert.equal((await threads(h, phone)).body.threads[0].peer, 'pc/dev')
  })
})

test('multiline, zh-TW, emoji and markup survive both ways byte for byte; long entries are capped in the log only', async () => {
  await withHub(async h => {
    const dev = await registerSession(h, 'pc', 'dev')
    const phone = await registerPhone(h)
    const text = '你好，請幫我看一下 🚀🇹🇼\n\n  第二行 <script>alert(1)</script> & "quotes" \'single\'\r\n\ttabbed 𠮷'
    const sent = (await send(h, phone, 'pc/dev', text)).body
    const read = await h.call('pc', 'POST', '/v1/read', { session: 'dev', msg_id: sent.msg_id }, dev.headers)
    assert.equal(read.body.message.text, text)
    await h.call('pc', 'POST', '/v1/reply', { session: 'dev', msg_id: sent.msg_id, text: '收到\n✅ ' + text }, dev.headers)
    const t = (await thread(h, phone, 'pc/dev')).body.entries
    assert.equal(t[0].text, text)                  // stored raw; the page escapes on render
    assert.equal(t[1].text, '收到\n✅ ' + text)

    const big = 'x'.repeat(MAX_ENTRY_TEXT + 500)
    const sentBig = (await send(h, phone, 'pc/dev', big)).body
    assert.equal(sentBig.ok, true)
    const readBig = await h.call('pc', 'POST', '/v1/read', { session: 'dev', msg_id: sentBig.msg_id }, dev.headers)
    assert.equal(readBig.body.message.text.length, big.length)           // the session gets all of it
    assert.equal((await thread(h, phone, 'pc/dev')).body.entries.at(-1).text.length, MAX_ENTRY_TEXT)
  })
})

test('XSS payloads in bodies and peer filters are stored as text and returned as JSON strings', async () => {
  await withHub(async h => {
    const phone = await registerPhone(h)
    const payload = '"><img src=x onerror=alert(document.cookie)><svg/onload=alert(1)>'
    await h.call('pc', 'POST', '/v1/send', { to: 'phone/mobile', text: payload })
    const res = await fetch(h.phoneUrl + '/v1/chat/thread?session=mobile&peer=pc', { headers: phone.headers })
    assert.match(res.headers.get('content-type'), /application\/json/)    // never rendered as HTML by the hub
    assert.equal((await res.json()).entries[0].text, payload)
    // an exotic peer filter cannot break out of anything either
    const t = await thread(h, phone, payload)
    assert.equal(t.status, 200)
    assert.deepEqual(t.body.entries, [])
    assert.equal(t.body.peer, payload)
  })
})

test('a peer that is offline still takes the message: it stays queued until the session returns', async () => {
  await withHub(async h => {
    const dev = await registerSession(h, 'pc', 'dev')
    const phone = await registerPhone(h)
    assert.equal((await h.call('pc', 'POST', '/v1/unregister', { session: 'dev' }, dev.headers)).status, 200)
    const peers = (await h.call('phone', 'GET', '/v1/peers')).body.peers
    assert.equal(peers.find(p => p.address === 'pc/dev').online, false)

    const sent = await send(h, phone, 'pc/dev', 'are you there?')
    assert.equal(sent.status, 200)
    assert.equal((await thread(h, phone, 'pc/dev')).body.entries[0].state, 'queued')
    // the session comes back (same name, same session id) and finds it
    const back = await registerSession(h, 'pc', 'dev')
    const ptr = (await h.call('pc', 'GET', '/v1/pointers?session=dev', undefined, back.headers)).body.pointers
    assert.deepEqual(ptr.map(p => p.msg_id), [sent.body.msg_id])
  })
})

test('token lifecycle: re-register rotates the token, history stays, a second browser is refused while the first is live', async () => {
  let t = Date.now()
  await withHub(async h => {
    const first = await registerPhone(h)
    await registerSession(h, 'pc', 'dev')
    await send(h, first, 'pc/dev', 'two')

    // same browser re-registers with its current token: new token, old one is dead
    const r = await h.call('phone', 'POST', '/v1/register', { session: 'mobile', session_id: 'web-phone', chat: true }, first.headers)
    assert.equal(r.status, 200)
    const second = { ...r.body, headers: hdr(r.body) }
    assert.notEqual(second.token, first.token)
    assert.equal((await threads(h, first)).status, 401)
    assert.deepEqual((await thread(h, second, 'pc/dev')).body.entries.map(e => e.text), ['two'])

    // another browser (new session id, no token) is refused while the first is live ...
    const other = await h.call('phone', 'POST', '/v1/register', { session: 'mobile', session_id: 'web-other', chat: true })
    assert.equal(other.status, 409)
    assert.equal(other.body.error, 'name_taken')
    // ... a same-id register without the token is refused too
    assert.equal((await h.call('phone', 'POST', '/v1/register', { session: 'mobile', session_id: 'web-phone', chat: true })).status, 409)

    // once the first one has been gone for a while, the new browser takes the name and keeps the history
    t += 70_000
    const third = await h.call('phone', 'POST', '/v1/register', { session: 'mobile', session_id: 'web-other', chat: true })
    assert.equal(third.status, 200, JSON.stringify(third.body))
    assert.ok((await threads(h, second)).status >= 400, 'old token is dead')
    assert.deepEqual((await thread(h, { headers: hdr(third.body) }, 'pc/dev')).body.entries.map(e => e.text), ['two'])
  }, { now: () => t })
})

test('two browsers at once (mobile and mobile-2): separate sessions, tokens, histories and replies', async () => {
  await withHub(async h => {
    const dev = await registerSession(h, 'pc', 'dev')
    const reg2 = async name => {
      const r = await h.call('phone', 'POST', '/v1/register', { session: name, session_id: `web-${name}`, chat: true, poll_wait_s: 0 })
      assert.equal(r.status, 200, JSON.stringify(r.body))
      return { ...r.body, headers: hdr(r.body) }
    }
    const p1 = await reg2('mobile')
    const p2 = await reg2('mobile-2')
    assert.equal(p2.address, 'phone/mobile-2')
    const thread2 = (p, session, peer) => h.call('phone', 'GET', `/v1/chat/thread?session=${session}&peer=${encodeURIComponent(peer)}`, undefined, p.headers)

    const m1 = (await h.call('phone', 'POST', '/v1/send', { to: 'pc/dev', text: 'from browser one', from_session: 'mobile' }, p1.headers)).body
    const m2 = (await h.call('phone', 'POST', '/v1/send', { to: 'pc/dev', text: 'from browser two', from_session: 'mobile-2' }, p2.headers)).body
    const ptrs = (await h.call('pc', 'GET', '/v1/pointers?session=dev', undefined, dev.headers)).body.pointers
    assert.deepEqual(Object.fromEntries(ptrs.map(p => [p.from, p.trust])), { 'phone/mobile': 'auto', 'phone/mobile-2': 'auto' })

    await h.call('pc', 'POST', '/v1/reply', { session: 'dev', msg_id: m2.msg_id, text: 'only for two' }, dev.headers)
    await h.call('pc', 'POST', '/v1/reply', { session: 'dev', msg_id: m1.msg_id, text: 'only for one' }, dev.headers)

    assert.deepEqual((await thread2(p1, 'mobile', 'pc/dev')).body.entries.map(e => e.text), ['from browser one', 'only for one'])
    assert.deepEqual((await thread2(p2, 'mobile-2', 'pc/dev')).body.entries.map(e => e.text), ['from browser two', 'only for two'])
    // a token from one browser is useless for the other session
    assert.ok((await thread2(p1, 'mobile-2', 'pc/dev')).status >= 400)
    const chats = (await h.call('pc', 'GET', '/v1/peers')).body.peers.filter(p => p.chat).map(p => p.address)
    assert.deepEqual(chats, ['phone/mobile', 'phone/mobile-2'])
  })
})

test('home screen app: manifest and icons are served on the passkey origin and the page links them', async () => {
  await withHub(async h => {
    const get = (p, base = h.phoneUrl) => fetch(base + p, { headers: { 'x-test-node': 'phone' } })
    const mf = await get('/chat/manifest.webmanifest')
    assert.equal(mf.status, 200)
    assert.match(mf.headers.get('content-type'), /manifest\+json/)
    const m = await mf.json()
    assert.equal(m.start_url, '/chat')
    assert.equal(m.display, 'standalone')
    for (const icon of m.icons) assert.equal((await get(icon.src)).status, 200, icon.src)

    const png = Buffer.from(await (await get('/chat/icon-192.png')).arrayBuffer())
    assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    assert.equal(png.readUInt32BE(16), 192)
    assert.equal(png.readUInt32BE(20), 192)
    const idat = png.subarray(png.indexOf('IDAT') + 4, png.indexOf('IEND') - 4)
    assert.equal(zlib.inflateSync(idat).length, (192 * 4 + 1) * 192)       // a well-formed zlib stream of the right size
    assert.equal(chatIconPng(512).readUInt32BE(16), 512)
    assert.match(await (await get('/chat/icon.svg')).text(), /^<svg /)

    const html = await (await get('/chat')).text()
    for (const href of ['/chat/manifest.webmanifest', '/chat/icon.svg', '/chat/icon-192.png']) assert.ok(html.includes(`href="${href}"`), href)
    assert.equal((await get('/chat/manifest.webmanifest', h.url)).status, 404, 'not on the tailnet listener')
    assert.equal((await get('/chat/nope')).status, 404)
  })
})
