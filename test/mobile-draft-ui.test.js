// The composer's unsent text belongs to one thread and stays on the phone (docs/MOBILE.md "Chat page"): another
// thread starts empty, a reload keeps it, sending or signing out removes it, and it follows a thread whose key flips
// between node/name and node/@conversation. The page runs against a DOM shim and a scripted fake hub.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { chatAppJs } from '../hub/chat.js'

const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until(fn, what = 'condition', ms = 3000) {
  const end = Date.now() + ms
  for (;;) {
    let v
    try { v = fn() } catch { v = false }
    if (v) return v
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`)
    await sleep(10)
  }
}
class El {
  constructor(id) { Object.assign(this, { id, innerHTML: '', textContent: '', className: '', hidden: false, value: '', disabled: false, title: '', style: {}, scrollTop: 0, scrollHeight: 0, clientHeight: 0, listeners: {} }) }
  addEventListener(t, f) { (this.listeners[t] ??= []).push(f) }
  fire(t, ev = {}) { for (const f of this.listeners[t] ?? []) f({ preventDefault() {}, ...ev }); return ev }
  focus() {}
  click() { this.fire('click') }
  requestSubmit() { this.fire('submit') }
}
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const peerOf = (name, conversation_id, peer = `pc/${name}`) => ({ node: 'pc', name, address: `pc/${name}`, peer, conversation_id, online: true })

// `store` is the phone's localStorage: a second openPage on the same object is a reload
function openPage({ store = {}, peers = [peerOf('dev', 'c1'), peerOf('other', 'c9')], down = false } = {}) {
  const els = {}
  const el = id => (els[id] ??= new El(id))
  const win = new El('window'), doc = new El('document')
  win.matchMedia = () => ({ matches: false })
  let hash = ''
  const location = {}
  Object.defineProperty(location, 'hash', { get: () => hash, set: v => { hash = v.startsWith('#') || v === '' ? v : '#' + v; win.fire('hashchange') } })
  const hub = { peers, sent: [], down }      // down: no peer list and no send
  const routes = {
    '/v1/register': () => json(200, { token: 't', node: 'phone' }),
    '/v1/peers': () => hub.down ? json(503, {}) : json(200, { you: { node: 'phone' }, peers: hub.peers }),
    '/v1/chat/threads': () => json(200, { threads: [] }),
    '/v1/chat/sessions': () => json(200, { sessions: {} }),
    '/v1/send': body => { if (hub.down) return json(503, {}); hub.sent.push(body); return json(200, { msg_id: 'm1' }) },
  }
  Object.assign(doc, { getElementById: el, title: 'Mesh chat', body: { appendChild() {}, removeChild() {} }, createElement: () => ({}) })
  const ctx = vm.createContext({
    document: doc, window: win, location, console, innerHeight: 800, crypto: globalThis.crypto, confirm: () => true,
    localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v) }, removeItem: k => { delete store[k] } },
    AbortController, TextDecoder, Blob, Uint8Array,
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
    setInterval: () => 1, setTimeout: () => 0, clearTimeout: () => {},
    fetch: async (p, init = {}) => {
      const path = p.split('?')[0]
      return routes[path] ? routes[path](init.body ? JSON.parse(init.body) : undefined) : json(404, { error: 'not_found' })
    },
  })
  el('composer').hidden = true
  el('agentchips').hidden = true
  vm.runInContext(chatAppJs(), ctx)
  const input = el('input')
  return {
    hub, store, doc, win, input,
    run: code => vm.runInContext(code, ctx),
    open: key => { location.hash = key ? `#/peer/${encodeURIComponent(key)}` : '' },
    type: text => { input.value = text; input.fire('input') },
    send: () => el('composer').fire('submit'),
  }
}
async function ready(opts) {
  const page = openPage(opts)
  // the live list: the one the phone stored says nothing about whose a draft is
  await until(() => page.run('(typeof peersLive === "undefined" || peersLive) && peers.length'), 'the peer list')
  return page
}
const stored = page => JSON.parse(page.store['meshchat.drafts.v1'] ?? '{}')
// the page reads the peer list again on the home screen
async function peersAre(page, peers) {
  page.hub.peers = peers
  page.open(null)
  await until(() => (page.run('tick()'), page.run('JSON.stringify(peers.map(p => p.peer))') === JSON.stringify(peers.map(p => p.peer))), 'new peer list')
}

test('each thread has its own draft', async () => {
  const page = await ready()
  page.open('pc/dev')
  page.type('for dev')
  page.open('pc/other')
  assert.equal(page.input.value, '', 'the text for dev is not offered to another session')
  page.type('for other')
  page.open('pc/dev')
  assert.equal(page.input.value, 'for dev')
  page.open(null)
  page.open('pc/other')
  assert.equal(page.input.value, 'for other')
})

test('a draft survives a reload, also one that was never typed (text put back by the page)', async () => {
  const page = await ready()
  page.open('pc/dev')
  page.type('typed before the reload')
  page.open('pc/other')
  page.input.value = 'put back by the page'
  page.doc.hidden = true
  page.doc.fire('visibilitychange')
  const next = await ready({ store: page.store })
  next.open('pc/dev')
  assert.equal(next.input.value, 'typed before the reload')
  next.open('pc/other')
  assert.equal(next.input.value, 'put back by the page')
})

test('a sent text leaves no draft', async () => {
  const page = await ready()
  page.open('pc/dev')
  page.type('send me')
  page.send()
  await until(() => page.hub.sent.length === 1 && page.input.value === '', 'sent')
  assert.deepEqual(stored(page), {})
  page.open('pc/other')
  page.open('pc/dev')
  assert.equal(page.input.value, '')
})

test('the draft follows a thread whose key flips to node/@conversation and back', async () => {
  const page = await ready()
  page.open('pc/dev')
  page.type('half written')
  await peersAre(page, [peerOf('dev', 'c1', 'pc/@c1'), peerOf('dev', 'c2', 'pc/@c2')])
  page.open('pc/@c2')
  assert.equal(page.input.value, '', 'the second session of that name starts empty')
  page.open('pc/@c1')
  assert.equal(page.input.value, 'half written')
  page.type('half written, then more')
  await peersAre(page, [peerOf('dev', 'c1')])
  page.open('pc/dev')
  assert.equal(page.input.value, 'half written, then more')
  assert.equal(Object.keys(stored(page)).length, 1, 'one entry for one conversation')
})

test('choosing a session for a waiting message takes the composer text along', async () => {
  const page = await ready()
  page.open('pc/dev')
  page.type('the next message')
  page.run(`outbox.push({ id: 'ob-1', to: 'pc/dev', text: 'waiting', created: Date.now(), attempts: 1, state: 'failed', err: '', files: [] })
    pick = { id: 'ob-1', cands: [{ conversation_id: 'c2' }] }
    pickChoose('c2')`)
  assert.equal(page.run('peer'), 'pc/@c2')
  assert.equal(page.input.value, 'the next message')
  assert.deepEqual(Object.keys(stored(page)), ['pc/@c2'])
})

test('at most 20 drafts, none older than 7 days', async () => {
  const day = 86400000, store = {}
  const old = { 'pc/gone': { t: 'eight days old', at: Date.now() - 8 * day, c: '' } }
  for (let i = 0; i < 25; i++) old[`pc/s${i}`] = { t: `d${i}`, at: Date.now() - day - i * 1000, c: '' }
  store['meshchat.drafts.v1'] = JSON.stringify(old)
  const page = await ready({ store })
  const kept = Object.keys(stored(page))
  assert.equal(kept.length, 20)
  assert.ok(kept.includes('pc/s0') && kept.includes('pc/s19') && !kept.includes('pc/s20') && !kept.includes('pc/gone'))
})

test('sign out removes the drafts', async () => {
  const page = await ready()
  page.open('pc/dev')
  page.type('private')
  page.open(null)
  page.run('signOut()')
  assert.deepEqual(stored(page), {})
})

test('a conversation that takes a freed name does not get the draft of the one before', async () => {
  const page = await ready()
  await peersAre(page, [peerOf('web', 'c1')])
  page.open('pc/web')
  page.type('secret for A')
  await peersAre(page, [])
  await peersAre(page, [peerOf('web', 'c2')])
  page.open('pc/web')
  assert.equal(page.input.value, '', 'B starts empty')
  page.type('for B')
  await peersAre(page, [])
  await peersAre(page, [peerOf('web', 'c2'), peerOf('web2', 'c1')])
  page.open('pc/web2')
  assert.equal(page.input.value, 'secret for A', 'typing to B kept the draft of A')
  page.open('pc/web')
  assert.equal(page.input.value, 'for B')
})

test('a thread opened before the peer list is there does not delete a stored draft', async () => {
  const store = { 'meshchat.drafts.v1': JSON.stringify({ 'pc/@c1': { t: 'kept', at: Date.now(), c: 'pc/@c1' } }) }
  const page = openPage({ store, peers: [peerOf('dev', 'c1')] })
  page.open('pc/dev')
  assert.equal(page.input.value, '', 'the list that connects the two keys is not there yet')
  await until(() => page.run('peers.length'), 'the peer list')
  page.win.fire('pagehide')
  page.doc.hidden = true
  page.doc.fire('visibilitychange')
  page.open(null)
  assert.equal(stored(page)['pc/@c1']?.t, 'kept')
  page.open('pc/dev')
  assert.equal(page.input.value, 'kept')
})

test('the text that "Discard" puts back is stored at once', async () => {
  const page = await ready()
  page.open('pc/dev')
  page.run("outbox.push({ id: 'x1', to: 'pc/dev', text: 'given back', state: 'failed', created: 1, attempts: 5 }); outDiscard('x1')")
  assert.equal(page.input.value, 'given back')
  assert.equal(stored(page)['pc/dev']?.t, 'given back')
})

test('two tabs keep each other\'s drafts', async () => {
  const one = await ready()
  const two = await ready({ store: one.store })
  two.open('pc/other')
  two.type('from tab two')
  one.win.fire('storage', { key: 'meshchat.drafts.v1', newValue: one.store['meshchat.drafts.v1'] })
  one.open('pc/dev')
  one.type('from tab one')
  assert.deepEqual(Object.values(stored(one)).map(d => d.t).sort(), ['from tab one', 'from tab two'])
})

// Before the hub's peer list is there, nobody can tell whose draft lies under a name: it waits
const leftByA = () => ({ 'meshchat.drafts.v1': JSON.stringify({ 'pc/web': { t: 'for A', at: Date.now(), c: 'pc/@A' } }) })
const texts = page => Object.values(stored(page)).map(d => d.t).sort()

test('cold start: a thread opened before the peer list never gets the draft of another conversation', async () => {
  const page = openPage({ store: leftByA(), peers: [peerOf('web', 'B')] })
  page.open('pc/web')
  assert.equal(page.input.value, '', 'not shown while nobody can tell whose it is')
  await until(() => page.run('peers.length'), 'the peer list')
  assert.equal(page.input.value, '')
  page.send()
  await sleep(30)
  assert.deepEqual(page.hub.sent, [])
  assert.deepEqual(texts(page), ['for A'])
})

test('cold start: the draft shows when the list says the name is still the same conversation', async () => {
  const page = openPage({ store: leftByA(), peers: [peerOf('web', 'A')] })
  page.open('pc/web')
  assert.equal(page.input.value, '')
  await until(() => page.input.value === 'for A', 'the draft, once the list is there')
})

test('reload: the list the phone stored does not confirm a draft, the hub has another conversation by now', async () => {
  const first = await ready({ peers: [peerOf('web', 'A')] })
  first.open('pc/web')
  first.type('for A')
  first.open(null)
  await until(() => (first.run('tick()'), Object.values(first.store).some(v => v.includes('"sess"'))), 'the list is stored')
  const page = openPage({ store: first.store, peers: [peerOf('web', 'B')] })
  assert.equal(page.run('peers.length'), 1, 'the stored list is there')
  page.open('pc/web')
  assert.equal(page.input.value, '')
  await until(() => page.run('peers[0].conversation_id') === 'B', 'the live list')
  assert.equal(page.input.value, '')
  assert.deepEqual(texts(page), ['for A'])
})

test('text typed before the peer list stays in the composer, and no draft is lost over it', async () => {
  const page = openPage({ store: leftByA(), peers: [peerOf('web', 'A')] })
  page.open('pc/web')
  assert.equal(page.input.value, '')
  page.type('typed now')
  await until(() => page.run('peers.length'), 'the peer list')
  assert.equal(page.input.value, 'typed now', 'the list does not overwrite it')
  assert.deepEqual(texts(page), ['for A', 'typed now'])
  page.type('typed now and more')
  await peersAre(page, [])
  await peersAre(page, [peerOf('web', 'B')])
  page.open('pc/web')
  assert.equal(page.input.value, '')
  page.type('for B')
  assert.deepEqual(texts(page), ['for A\ntyped now and more', 'for B'], 'both texts of A are kept')
})

// Key by key, as a keyboard does it: one input event per character. The phone knows "web" (conversation A) and "dev" from
// its stored list only, until the hub answers again.
async function cached({ drafts = {} } = {}) {
  const first = await ready({ peers: [peerOf('web', 'A'), peerOf('dev', 'c1')] })
  first.open(null)
  await until(() => (first.run('tick()'), Object.values(first.store).some(v => v.includes('"sess"'))), 'the list is stored')
  first.store['meshchat.drafts.v1'] = JSON.stringify(drafts)
  return first.store
}
const keys = (page, text) => { for (const ch of text) page.type(page.input.value + ch) }
const live = async (page, peers) => {
  page.hub.peers = peers
  page.hub.down = false
  await until(() => (page.run('tick()'), page.run('typeof peersLive === "undefined" || peersLive') && page.run('peers[0].conversation_id') === peers[0].conversation_id), 'the live list')
}
const peersAB = c => [peerOf('web', c), peerOf('dev', 'c1')]
const oldA = () => ({ 'pc/web': { t: 'for A', at: Date.now(), c: 'pc/@A' } })

test('typing before the list, two threads: each keeps exactly its own text, also over a reload without the hub', async () => {
  const store = await cached({ drafts: oldA() })
  const page = openPage({ store, down: true })
  page.open('pc/web')
  keys(page, 'hello')
  page.open('pc/dev')
  keys(page, 'world')
  page.open('pc/web')
  assert.equal(page.input.value, 'hello')
  keys(page, ' you')
  page.open('pc/dev')
  assert.equal(page.input.value, 'world')
  assert.deepEqual(texts(page), ['for A', 'hello you', 'world'])
  const again = openPage({ store, down: true })
  again.open('pc/web')
  assert.equal(again.input.value, 'hello you')
  again.open('pc/dev')
  assert.equal(again.input.value, 'world')
  await live(again, peersAB('A'))
  again.open('pc/web')
  assert.equal(again.input.value, 'hello you')
  assert.deepEqual(texts(again), ['for A', 'hello you', 'world'])
})

test('typing before the list: erased text does not come back, a text sent offline is gone', async () => {
  const store = await cached()
  const page = openPage({ store, down: true })
  page.open('pc/web')
  keys(page, 'abc')
  for (const v of ['ab', 'a', '']) page.type(v)
  page.open('pc/dev')
  page.open('pc/web')
  assert.equal(page.input.value, '')
  keys(page, 'go now')
  page.send()
  await until(() => page.input.value === '', 'queued')
  assert.deepEqual(texts(page), [])
  const again = openPage({ store, down: true })
  again.open('pc/web')
  await live(again, peersAB('A'))
  assert.equal(again.input.value, '')
})

test('typing before the list that names another conversation: nothing reaches the old one', async () => {
  const store = await cached({ drafts: oldA() })
  const page = openPage({ store, down: true })
  page.open('pc/web')
  keys(page, 'secret B')
  await live(page, peersAB('B'))
  assert.equal(page.input.value, 'secret B', 'what he typed stays')
  keys(page, '!')
  page.open('pc/dev')
  page.open('pc/web')
  assert.equal(page.input.value, 'secret B!')
  page.open(null)
  await live(page, peersAB('A'))
  page.open('pc/web')
  assert.equal(page.input.value, 'for A', 'the old draft, untouched')
  assert.deepEqual(texts(page), ['for A', 'secret B!'])
})

test('a text typed before the list, reloaded, is not shown to a conversation that took the name', async () => {
  const store = await cached()
  const page = openPage({ store, down: true })
  page.open('pc/web')
  keys(page, 'for A only')
  const again = openPage({ store, down: true })
  again.open('pc/web')
  assert.equal(again.input.value, 'for A only')
  await live(again, peersAB('B'))
  assert.equal(again.input.value, '')
  again.send()
  await sleep(30)
  assert.deepEqual(again.hub.sent, [])
  assert.deepEqual(texts(again), ['for A only'])
})

test('typing after the list arrived, two threads', async () => {
  const page = await ready({ peers: peersAB('A') })
  page.open('pc/web')
  keys(page, 'one')
  page.open('pc/dev')
  keys(page, 'two')
  page.open('pc/web')
  keys(page, ' more')
  assert.equal(page.input.value, 'one more')
  assert.deepEqual(texts(page), ['one more', 'two'])
})
