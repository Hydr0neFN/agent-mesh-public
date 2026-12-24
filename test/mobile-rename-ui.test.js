// A renamed session (docs/MOBILE.md "Chat page"): the open thread, an old link, drafts and pins follow to the new name
// with no reload and no lost text. Same DOM shim as mobile-draft-ui.test.js.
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
  location.replace = v => { location.hash = v }
  const hub = { peers, sent: [], down }      // down: no peer list and no send
  const routes = {
    '/v1/register': () => json(200, { token: 't', node: 'phone' }),
    '/v1/peers': () => hub.down ? json(503, {}) : json(200, { you: { node: 'phone' }, peers: hub.peers }),
    '/v1/chat/threads': () => json(200, { threads: [], ...(hub.moved ? { moved: hub.moved } : {}) }),
    '/v1/chat/thread': () => json(200, { entries: [], ...(hub.movedTo ? { moved_to: hub.movedTo } : {}) }),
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
const tickUntil = (page, fn, what) => until(() => (page.run('tick()'), fn()), what)
const moveTo = [peerOf('new', 'c1'), peerOf('other', 'c9')]

test('the open thread follows the rename and keeps the unsent text', async () => {
  const page = await ready()
  page.open('pc/dev')
  page.type('half a sentence')
  page.hub.peers = moveTo
  page.hub.movedTo = 'pc/new'
  await tickUntil(page, () => page.run('peer') === 'pc/new', 'the new thread')
  page.hub.movedTo = null
  assert.equal(page.input.value, 'half a sentence')
  assert.deepEqual(Object.keys(stored(page)), ['pc/new'])
})

test('a draft and a pin kept under the old name follow from the home screen; an old link lands on the new thread', async () => {
  const page = await ready()
  page.open('pc/dev')
  page.type('later')
  page.open(null)
  page.run('togglePin("pc/dev")')
  page.hub.peers = moveTo
  page.hub.moved = [{ from: 'pc/dev', to: 'pc/new' }, { from: 'pc/@c1', to: 'pc/new' }]
  await tickUntil(page, () => Object.keys(stored(page)).join() === 'pc/new', 'the draft under the new name')
  assert.equal(page.run('isPinned(peerRec("pc/new") || { peer: "pc/new", node: "pc" }, pinList())'), true)
  page.hub.movedTo = 'pc/new'
  page.open('pc/dev')
  await tickUntil(page, () => page.run('peer') === 'pc/new', 'the old link to follow')
  assert.equal(page.input.value, 'later')
})

test('F3: a moved draft keeps its conversation as owner: another one that takes the name does not get the text', async () => {
  const page = await ready()
  page.open('pc/dev')
  page.type('secret for c1')
  page.open(null)
  page.hub.peers = moveTo
  page.hub.moved = [{ from: 'pc/dev', to: 'pc/new' }]
  await tickUntil(page, () => Object.keys(stored(page)).join() === 'pc/new', 'the draft under the new name')
  assert.equal(stored(page)['pc/new'].c, 'pc/@c1')
  page.hub.peers = [peerOf('new', 'c7'), peerOf('other', 'c9')]
  page.hub.moved = []
  await tickUntil(page, () => page.run('(peerRec("pc/new") || {}).conversation_id') === 'c7', 'the new owner of the name')
  page.open('pc/new')
  await sleep(100)
  assert.equal(page.input.value, '')
})

test('F3: a draft another conversation left under the new name is not merged into the moved one', async () => {
  const page = await ready()
  page.run('drafts["pc/new"] = { t: "text of c7", at: Date.now(), c: "pc/@c7" }')
  page.open('pc/dev')
  page.type('text of c1')
  page.open(null)
  page.hub.peers = moveTo
  page.hub.moved = [{ from: 'pc/dev', to: 'pc/new' }]
  await tickUntil(page, () => !stored(page)['pc/dev'], 'the draft under the new name')
  assert.equal(stored(page)['pc/new'].t, 'text of c1')
  assert.equal(stored(page)['pc/@c7'].t, 'text of c7')
})
