// Identity Phase B, sub-phase B3: the phone chat list and send path with durable conversations (checklist rows 10, 12),
// written from the test plan before the implementation. A real hub (fake clock) plus the phone
// page's inline script running in a vm against a DOM shim (same approach as mobile-agents-ui.test.js). Test names are the plan's.
// Signal for "two live sessions share a display name": register field `share_name: true` (design-b23.md section 2).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { startHub } from './helpers.js'
import { chatPage, chatAppJs } from '../hub/chat.js'

const H = 3600_000, MIN = 60_000
const T0 = Date.parse('2026-10-23T10:00:00Z')
const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'auto' } }
const SID_A = '11111111-1111-4111-8111-111111111111'   // old tab
const SID_B = '22222222-2222-4222-8222-222222222222'   // resumed tab (same conversation as A)
const SID_U = '33333333-3333-4333-8333-333333333333'   // unrelated tab, same display name
const SID_V = '44444444-4444-4444-8444-444444444444'   // third unrelated tab, same display name
const PIPE_A = '\\\\.\\pipe\\LOCAL\\cc-msg-a', PIPE_B = '\\\\.\\pipe\\LOCAL\\cc-msg-b', PIPE_U = '\\\\.\\pipe\\LOCAL\\cc-msg-u'

const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })
// B1 wire (as built): `conversation_id: null` (key present) = B1-aware client -> the response carries a resume_token; epoch is lease.epoch.
async function reg(h, node, session, session_id, extra = {}) {
  const r = await h.call(node, 'POST', '/v1/register', { session, session_id, conversation_id: null, ...extra })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return { ...r.body, name: session, epoch: r.body.lease?.epoch, headers: hdr(r.body) }
}
// `extra` is spread last (a row may need share_name on tabA when it registers after another tab, or another cwd).
const tabA = (h, extra = {}) => reg(h, 'pc', 'AgentMesh6', SID_A, { local_address: PIPE_A, cwd: '/work/proj', started_at: T0 - 2 * H, ...extra })
const tabU = (h, extra = {}) => reg(h, 'pc', 'AgentMesh6', SID_U, { local_address: PIPE_U, cwd: '/work/other', started_at: T0 - 1 * H, share_name: true, ...extra })
const tabV = (h, extra = {}) => reg(h, 'pc', 'AgentMesh6', SID_V, { cwd: '/work/third', started_at: T0 - 30 * MIN, share_name: true, ...extra })
async function resume(h, A, sid = SID_B, extra = {}) {
  const B = await reg(h, 'pc', A.name, sid, { conversation_id: A.conversation_id, resume_token: A.resume_token, previous_session_id: A.session_id, supersede: true, local_address: PIPE_B, cwd: '/work/proj', started_at: T0 - 10 * MIN, ...extra })
  assert.equal(B.conversation_id, A.conversation_id); assert.equal(B.epoch, A.epoch + 1)
  return B
}
const phone = h => reg(h, 'phone', 'mobile', 'web-phone', { chat: true, poll_wait_s: 0 })
const phoneSend = (h, p, to, text) => h.call('phone', 'POST', '/v1/send', { to, text, from_session: 'mobile' }, p.headers)
const poll = (h, s) => h.call('pc', 'GET', `/v1/pointers?session=${encodeURIComponent(s.name)}&wait=0`, undefined, s.headers)
const read = (h, s, msg_id) => h.call('pc', 'POST', '/v1/read', { session: s.name, msg_id }, s.headers)
const ptrIds = r => (r.status === 200 ? r.body.pointers.map(p => p.msg_id) : [])
const unregister = (h, s) => h.call('pc', 'POST', '/v1/unregister', { session: 'AgentMesh6' }, s.headers)

// ---- DOM shim: sleep, until, El, tap, openPage are copied from test/mobile-agents-ui.test.js lines 12-71 ----
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until(fn, what = 'condition', ms = 3000) {
  const end = Date.now() + ms
  for (;;) {
    let v
    try { v = fn() } catch { v = false }
    if (v) return v
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`)
    await sleep(15)
  }
}

class El {
  constructor(id) { Object.assign(this, { id, innerHTML: '', textContent: '', className: '', hidden: false, value: '', disabled: false, title: '', style: {}, scrollTop: 0, scrollHeight: 0, clientHeight: 0, listeners: {} }) }
  addEventListener(t, f) { (this.listeners[t] ??= []).push(f) }
  fire(t, ev = {}) { for (const f of this.listeners[t] ?? []) f({ preventDefault() { ev.prevented = true }, ...ev }); return ev }
  focus() {}
  click() { this.fire('click') }
  requestSubmit() { this.fire('submit') }
}

// a click on an element carrying one data attribute
const tap = (attr, value) => ({ target: { closest: sel => (sel === `[${attr}]` ? { getAttribute: () => value } : null) } })

function openPage({ url, node = 'phone', navigator: nav, Notification, PushManager, secure = true, remote = false, fetchHook }) {
  const ids = ['view', 'input', 'composer', 'back', 'title', 'conn', 'toast', 'send', 'staged', 'camera', 'attach', 'photo', 'pick', 'bell', 'scope', 'logout', 'ptr', 'filter', 'agentchips', 'ctxmeter', 'ctxtxt', 'ctxfill', 'ctxtick']
  const els = Object.fromEntries(ids.map(id => [id, new El(id)]))
  els.composer.hidden = true
  els.bell.hidden = true
  els.logout.hidden = true
  els.agentchips.hidden = true
  els.ctxmeter.hidden = true
  const win = new El('window')
  win.isSecureContext = secure
  win.matchMedia = () => ({ matches: false })
  const location = {}
  let hash = ''
  Object.defineProperty(location, 'hash', { get: () => hash, set: v => { hash = v.startsWith('#') || v === '' ? v : '#' + v; win.fire('hashchange') } })
  const calls = []
  const store = {}
  const ctx = vm.createContext({
    document: { getElementById: id => els[id], title: 'Mesh chat', body: { appendChild() {}, removeChild() {} }, createElement: () => ({}) },
    window: win, location, console, innerHeight: 800, crypto: globalThis.crypto, atob: globalThis.atob,
    localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v) } },
    AbortController, TextDecoder, Blob, Uint8Array,
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
    setInterval: () => 1, setTimeout: () => 0, clearTimeout: () => {},
    navigator: nav, Notification, PushManager,
    fetch: async (p, init = {}) => {
      calls.push({ method: init.method ?? 'GET', path: p, body: init.body })
      const hooked = fetchHook?.(p, init)
      if (hooked) return hooked
      return fetch(url + p, { ...init, headers: { ...init.headers, 'x-test-node': node } })
    },
  })
  if (Notification === undefined) delete ctx.Notification
  if (PushManager === undefined) delete ctx.PushManager
  const html = chatPage()
  vm.runInContext(remote ? chatAppJs() : html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>')), ctx)
  return {
    els, ctx, calls, run: code => vm.runInContext(code, ctx),
    go: h => { location.hash = h },
    text: () => els.view.innerHTML,
  }
}
// ---- end of the copied shim ----

const rowOf = (html, peer) => { const i = html.indexOf(`data-peer="${peer}"`); if (i < 0) return null; const j = html.indexOf('data-peer="', i + 1); return html.slice(i, j < 0 ? undefined : j) }
const sends = page => page.calls.filter(c => c.method === 'POST' && c.path === '/v1/send').map(c => JSON.parse(c.body))
const SUFFIX = k => new RegExp(`AgentMesh6 (·|&middot;)${k}`)

const newHub = () => { const clock = { t: T0 }; return startHub({ nodes: NODES, now: () => clock.t }).then(h => ({ h, clock })) }
// Poll a session until it has handed out `n` pointers or the time is up (the page's send is asynchronous).
async function pointers(h, s, n, ms = 3000) {
  const end = Date.now() + ms
  const ids = []
  for (;;) {
    for (const id of ptrIds(await poll(h, s))) if (!ids.includes(id)) ids.push(id)
    if (ids.length >= n || Date.now() > end) return ids
    await sleep(30)
  }
}
const type = (page, text) => { page.els.input.value = text; page.els.input.fire('keydown', { key: 'Enter' }) }

// ---- row 10 ----

test('B3 10.1 /v1/peers: one entry per live conversation; the superseded process is not listed', async () => {
  const { h } = await newHub()
  try {
    const A = await tabA(h)
    await resume(h, A)
    const U = await tabU(h)
    const r = await h.call('phone', 'GET', '/v1/peers')
    const pc = r.body.peers.filter(p => p.node === 'pc')
    assert.equal(pc.length, 2, JSON.stringify(pc))
    assert.deepEqual(new Set(pc.map(p => p.conversation_id)), new Set([A.conversation_id, U.conversation_id]))
    const ea = pc.find(p => p.conversation_id === A.conversation_id)
    assert.equal(ea.session_id, SID_B)
    assert.equal(ea.online, true)
    assert.equal(ea.started_at, T0 - 2 * H)
    assert.equal(ea.cwd, '/work/proj')
    assert.ok(!pc.some(p => p.session_id === SID_A), 'the superseded process is not listed')
  } finally { await h.stop() }
})

test('B3 10.2 home list: duplicate names are two rows, the later-started one labelled ·2', async () => {
  const { h } = await newHub()
  try {
    const U = await tabU(h)
    const A = await tabA(h, { share_name: true })   // registration order must not matter
    const page = openPage({ url: h.phoneUrl })
    await until(() => page.text().includes('data-peer="pc/@' + U.conversation_id + '"'), 'list')
    const ra = rowOf(page.text(), 'pc/@' + A.conversation_id), ru = rowOf(page.text(), 'pc/@' + U.conversation_id)
    assert.ok(ra, 'row of A'); assert.ok(ru, 'row of U')
    assert.ok(ra.includes('AgentMesh6'))
    assert.doesNotMatch(ra, /AgentMesh6 (·|&middot;)\d/)
    assert.match(ru, SUFFIX(2))
    assert.ok(!page.text().includes('data-peer="pc/AgentMesh6"'))
    assert.match(page.text(), /Online \(2\)/)
  } finally { await h.stop() }
})

test('B3 10.3 after a resume the conversation is one row, no suffix, nothing on Older sessions', async () => {
  const { h } = await newHub()
  try {
    const A = await tabA(h)
    await resume(h, A)
    const page = openPage({ url: h.phoneUrl })
    await until(() => page.text().includes('data-peer="pc/AgentMesh6"'), 'list')
    const t = page.text()
    assert.equal(t.split('data-peer="pc/AgentMesh6"').length - 1, 1)
    assert.ok(!t.includes('data-peer="pc/@'))
    assert.doesNotMatch(t, SUFFIX(2))
    assert.match(t, /Online \(1\)/)
    assert.ok(!t.includes('data-older="1"'))
  } finally { await h.stop() }
})

test('B3 10.4 three duplicates number ·2 ·3 by start time; when the oldest ends the rest renumber and it moves to Older sessions', async () => {
  const { h } = await newHub()
  try {
    const V = await tabV(h)
    const A = await tabA(h, { share_name: true })
    const U = await tabU(h)
    const page1 = openPage({ url: h.phoneUrl })
    await until(() => [A, U, V].every(x => page1.text().includes('data-peer="pc/@' + x.conversation_id + '"')), 'three rows')
    const t1 = page1.text()
    assert.doesNotMatch(rowOf(t1, 'pc/@' + A.conversation_id), /AgentMesh6 (·|&middot;)\d/)
    assert.match(rowOf(t1, 'pc/@' + U.conversation_id), SUFFIX(2))
    assert.match(rowOf(t1, 'pc/@' + V.conversation_id), SUFFIX(3))

    assert.equal((await unregister(h, A)).status, 200)
    const page2 = openPage({ url: h.phoneUrl })
    await until(() => page2.text().includes('data-peer="pc/@' + V.conversation_id), 'list after the unregister')
    const t2 = page2.text()
    assert.doesNotMatch(rowOf(t2, 'pc/@' + U.conversation_id), /AgentMesh6 (·|&middot;)\d/)
    assert.match(rowOf(t2, 'pc/@' + V.conversation_id), SUFFIX(2))
    assert.ok(!t2.includes('data-peer="pc/@' + A.conversation_id), 'A is no longer on the home list')
    assert.ok(t2.includes('data-older="1"'), 'Older sessions entry')
    page2.els.view.fire('click', tap('data-older', '1'))
    await until(() => page2.text().includes(A.conversation_id), 'older sessions page lists A')
    assert.doesNotMatch(page2.text(), SUFFIX('\\d'))
  } finally { await h.stop() }
})

test('B3 10.5 the same name on two nodes gets no suffix', async () => {
  const { h } = await newHub()
  try {
    await tabA(h)
    await reg(h, 'mac', 'AgentMesh6', SID_U, { cwd: '/w', started_at: T0 })
    const page = openPage({ url: h.phoneUrl })
    await until(() => page.text().includes('data-peer="pc/AgentMesh6"') && page.text().includes('data-peer="mac/AgentMesh6"'), 'both rows')
    for (const peer of ['pc/AgentMesh6', 'mac/AgentMesh6']) assert.doesNotMatch(rowOf(page.text(), peer), /AgentMesh6 (·|&middot;)\d/)
  } finally { await h.stop() }
})

// chat history across a resume (rows 10.7 and 10.8 share this setup)
async function historyAcrossResume(h) {
  const p = await phone(h)
  const A = await tabA(h)
  const m1 = (await phoneSend(h, p, 'pc/AgentMesh6', 'before')).body.msg_id
  await read(h, A, m1)
  await h.call('pc', 'POST', '/v1/reply', { session: 'AgentMesh6', msg_id: m1, text: 'a-reply' }, A.headers)
  const B = await resume(h, A)
  const m2 = (await phoneSend(h, p, 'pc/AgentMesh6', 'after')).body.msg_id
  await read(h, B, m2)
  await h.call('pc', 'POST', '/v1/reply', { session: 'AgentMesh6', msg_id: m2, text: 'b-reply' }, B.headers)
  return { p, A, B }
}

test('B3 10.7 chat history continues across a resume (hub thread by name and by @id)', async () => {
  const { h } = await newHub()
  try {
    const { p, A } = await historyAcrossResume(h)
    const want = ['before', 'a-reply', 'after', 'b-reply']
    const t1 = await h.call('phone', 'GET', '/v1/chat/thread?session=mobile&peer=pc%2FAgentMesh6', undefined, p.headers)
    const t2 = await h.call('phone', 'GET', '/v1/chat/thread?session=mobile&peer=pc%2F%40' + A.conversation_id, undefined, p.headers)
    for (const t of [t1, t2]) assert.deepEqual(t.body.entries.map(e => e.text).filter(x => want.includes(x)), want, JSON.stringify(t.body))
  } finally { await h.stop() }
})

test('B3 10.8 the phone thread view shows the whole conversation after a resume', async () => {
  const { h } = await newHub()
  try {
    const { p } = await historyAcrossResume(h)
    // the page registers its own phone session: the test's helper session must be gone first (a live 'mobile' would answer 409 name_taken)
    assert.equal((await h.call('phone', 'POST', '/v1/unregister', { session: 'mobile' }, p.headers)).status, 200)
    const page = openPage({ url: h.phoneUrl })
    await until(() => page.text().includes('data-peer="pc/AgentMesh6"'), 'list')
    page.els.view.fire('click', tap('data-peer', 'pc/AgentMesh6'))
    await until(() => page.text().includes('b-reply'), 'thread')
    const t = page.text()
    const i = ['before', 'a-reply', 'after', 'b-reply'].map(x => t.indexOf(x))
    assert.ok(i.every(x => x >= 0), JSON.stringify(i))
    assert.ok(i[0] < i[1] && i[1] < i[2] && i[2] < i[3], JSON.stringify(i))
  } finally { await h.stop() }
})

test('B3 10.9 a name thread shows and reads only its own conversation when the name has an offline record', async () => {
  const { h } = await newHub()
  try {
    const p = await phone(h)
    const A = await tabA(h)
    const U = await tabU(h)
    const solo = await reg(h, 'mac', 'Solo', SID_V, { started_at: T0 })
    const from = (node, s, text) => h.call(node, 'POST', '/v1/send', { to: 'phone/mobile', text, from_session: s.name }, s.headers)
    await from('pc', A, 'live-one')
    const uMsg = (await from('pc', U, 'offline-one')).body.msg_id
    await from('mac', solo, 'solo-one')
    await from('mac', solo, 'solo-two')
    assert.equal((await unregister(h, U)).status, 200)
    const thread = peer => h.call('phone', 'GET', `/v1/chat/thread?session=mobile&peer=${encodeURIComponent(peer)}`, undefined, p.headers)
    const texts = r => r.body.entries.map(e => e.text)
    const state = async (node, s, id) => (await h.call(node, 'GET', `/v1/status?session=${encodeURIComponent(s.name)}&msg_id=${id}`, undefined, s.headers)).body.state

    const name = await thread('pc/AgentMesh6')
    assert.deepEqual(texts(name), ['live-one'], JSON.stringify(name.body))
    assert.notEqual(await state('pc', U, uMsg), 'read', 'the offline conversation stays unread')

    const own = await thread('pc/@' + U.conversation_id)
    assert.deepEqual(texts(own), ['offline-one'])
    assert.equal(await state('pc', U, uMsg), 'read')

    assert.deepEqual(texts(await thread('mac/Solo')), ['solo-one', 'solo-two'], 'a single-record name keeps its whole thread')
  } finally { await h.stop() }
})

// ---- row 12 ----

// The page shows pc/AgentMesh6 as a thread, then a second same-name tab appears (the page is not reloaded); the owner sends.
// The hub now delivers a shared name to the newest session, so the picker is provoked by a stubbed 409 (as an older hub would answer).
async function openPicker(h, uExtra = {}) {
  const A = await tabA(h)
  let cands = null
  const page = openPage({
    url: h.phoneUrl,
    fetchHook: (p, init = {}) => {
      if (p !== '/v1/send' || init.method !== 'POST' || !cands) return null
      let b = {}
      try { b = JSON.parse(init.body) } catch { /* not our send */ }
      if (b.to !== 'pc/AgentMesh6') return null      // a pick goes to pc/@<id> and reaches the real hub
      return Promise.resolve(new Response(JSON.stringify({ error: 'ambiguous', message: 'several live sessions share this name', candidates: cands }), { status: 409, headers: { 'content-type': 'application/json' } }))
    },
  })
  await until(() => page.text().includes('data-peer="pc/AgentMesh6"'), 'list')
  page.els.view.fire('click', tap('data-peer', 'pc/AgentMesh6'))
  const U = await tabU(h, uExtra)
  cands = [
    { conversation_id: A.conversation_id, display_name: 'AgentMesh6', started_at: T0 - 2 * H, cwd: '/work/proj' },
    { conversation_id: U.conversation_id, display_name: 'AgentMesh6', started_at: uExtra.started_at ?? T0 - 1 * H, cwd: uExtra.cwd ?? '/work/other' },
  ]
  type(page, 'hello both')
  await until(() => page.text().includes('data-pick="' + U.conversation_id + '"'), 'picker')
  return { A, U, page }
}

test('B3 12.1 a send to a name that became ambiguous opens a picker; a pick sends once to that conversation', async () => {
  const { h } = await newHub()
  try {
    const { A, U, page } = await openPicker(h)
    const t = page.text()
    assert.ok(t.includes(`data-pick="${A.conversation_id}"`))
    assert.ok(t.includes(`data-pick="${U.conversation_id}"`))
    assert.ok(t.includes('/work/proj') && t.includes('/work/other'))
    assert.match(t, SUFFIX(2))
    assert.deepEqual(ptrIds(await poll(h, A)), [])
    assert.deepEqual(ptrIds(await poll(h, U)), [])

    page.els.view.fire('click', tap('data-pick', U.conversation_id))
    await until(() => sends(page).some(b => b.to === 'pc/@' + U.conversation_id), 'picked send')
    assert.equal(sends(page).filter(b => b.to === 'pc/@' + U.conversation_id && b.text === 'hello both').length, 1)
    const ids = await pointers(h, U, 1)
    assert.equal(ids.length, 1)
    assert.equal((await read(h, U, ids[0])).body.message.text, 'hello both')
    assert.deepEqual(ptrIds(await poll(h, A)), [])
    assert.ok(!page.text().includes('data-pick='))
  } finally { await h.stop() }
})

test('B3 12.1b a plain send with two live conversations goes to the newest registered one, no picker', async () => {
  const { h, clock } = await newHub()
  try {
    const A = await tabA(h)
    const page = openPage({ url: h.phoneUrl })   // the thread opens while A alone holds the name
    await until(() => page.text().includes('data-peer="pc/AgentMesh6"'), 'list')
    page.els.view.fire('click', tap('data-peer', 'pc/AgentMesh6'))
    clock.t += 10_000                        // a distinct registered_at: U registers after A
    const U = await tabU(h)
    type(page, 'newest please')
    await until(() => sends(page).length === 1, 'send')
    assert.equal(sends(page)[0].to, 'pc/AgentMesh6')
    const ids = await pointers(h, U, 1)
    assert.equal(ids.length, 1)
    assert.equal((await read(h, U, ids[0])).body.message.text, 'newest please')
    assert.deepEqual(ptrIds(await poll(h, A)), [])
    assert.ok(!page.text().includes('data-pick='))
  } finally { await h.stop() }
})

test('B3 12.2 cancelling the picker sends nothing and gives the draft back', async () => {
  const { h } = await newHub()
  try {
    const { A, U, page } = await openPicker(h)
    page.els.view.fire('click', tap('data-pick-cancel', '1'))
    assert.ok(!page.text().includes('data-pick='))
    assert.equal(page.els.input.value, 'hello both')
    assert.ok(!sends(page).some(b => String(b.to).startsWith('pc/@')))
    assert.deepEqual(ptrIds(await poll(h, A)), [])
    assert.deepEqual(ptrIds(await poll(h, U)), [])
  } finally { await h.stop() }
})

test('B3 12.3 picker entries are escaped', async () => {
  const { h } = await newHub()
  try {
    const { page } = await openPicker(h, { cwd: '<img src=x onerror=1>' })
    assert.ok(!page.text().includes('<img src=x'))
    assert.ok(page.text().includes('&lt;img src=x onerror=1&gt;'))
  } finally { await h.stop() }
})

test('B3 12.4 a duplicate row sends straight to its conversation, no picker', async () => {
  const { h } = await newHub()
  try {
    const A = await tabA(h)
    const U = await tabU(h)
    const page = openPage({ url: h.phoneUrl })
    await until(() => page.text().includes('data-peer="pc/@' + U.conversation_id), 'duplicate rows')
    page.els.view.fire('click', tap('data-peer', 'pc/@' + U.conversation_id))
    type(page, 'direct')
    await until(() => sends(page).length === 1, 'one send')
    assert.equal(sends(page)[0].to, 'pc/@' + U.conversation_id)
    assert.ok(!page.text().includes('data-pick='))
    assert.equal((await pointers(h, U, 1)).length, 1)
    assert.deepEqual(ptrIds(await poll(h, A)), [])
  } finally { await h.stop() }
})

test('B3 12.5 a send to a name with no conversation says not found instead of failing silently', async () => {
  const { h } = await newHub()
  try {
    await tabA(h)
    const page = openPage({
      url: h.phoneUrl,
      fetchHook: p => p === '/v1/send' ? Promise.resolve(new Response(JSON.stringify({ error: 'not_found', message: 'no conversation' }), { status: 404, headers: { 'content-type': 'application/json' } })) : null,
    })
    await until(() => page.text().includes('data-peer="pc/AgentMesh6"'), 'list')
    page.els.view.fire('click', tap('data-peer', 'pc/AgentMesh6'))
    type(page, 'anyone?')
    await until(() => /not.found/i.test(page.els.toast.textContent + page.text()), 'error shown')
    assert.ok(!page.text().includes('data-pick='))
  } finally { await h.stop() }
})
