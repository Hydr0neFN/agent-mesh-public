// The phone's outbox: a message is stored before any network call and leaves the outbox only when the hub has it
// (docs/MOBILE.md). The page's script against a DOM shim, a fake IndexedDB and a real hub.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { startHub } from './helpers.js'
import { chatPage } from '../hub/chat.js'

const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' } }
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
  constructor(id) { Object.assign(this, { id, innerHTML: '', textContent: '', className: '', hidden: false, value: '', disabled: false, style: {}, scrollTop: 0, scrollHeight: 0, clientHeight: 0, listeners: {} }) }
  addEventListener(t, f) { (this.listeners[t] ??= []).push(f) }
  fire(t, ev = {}) { for (const f of this.listeners[t] ?? []) f({ preventDefault() { ev.prevented = true }, ...ev }); return ev }
  focus() {}
  click() { this.fire('click') }
  requestSubmit() { this.fire('submit') }
}

// A minimal IndexedDB: one store, put / delete / getAll, answers on a later tick, rows copied on write.
function fakeIdb(seed = [], putDelay = 0) {
  const rows = new Map(seed.map(r => [r.id, r]))
  const copy = v => ({ ...v, files: v.files.map(f => ({ ...f })) })
  const later = (tx, fn, wait = 0) => { const rq = {}; setTimeout(() => { try { rq.result = fn() } catch (e) { tx.error = e; tx.onerror?.(); return } tx.oncomplete?.() }, wait); return rq }
  const db = {
    createObjectStore() {},
    transaction() {
      const tx = {}
      const st = { put: v => later(tx, () => { rows.set(v.id, copy(v)) }, putDelay), delete: id => later(tx, () => { rows.delete(id) }), getAll: () => later(tx, () => [...rows.values()].map(copy)) }
      tx.objectStore = () => st
      return tx
    },
  }
  return { rows, open() { const rq = {}; setTimeout(() => { rq.result = db; rq.onupgradeneeded?.(); rq.onsuccess?.() }, 0); return rq } }
}

function openPage({ url, idb, ls = {}, fetchHook, lsBroken = false }) {
  const ids = ['view', 'input', 'composer', 'back', 'title', 'conn', 'toast', 'send', 'staged', 'camera', 'attach', 'photo', 'pick']
  const els = Object.fromEntries(ids.map(id => [id, new El(id)]))
  els.composer.hidden = true
  const win = new El('window')
  const doc = { hidden: false, listeners: {}, getElementById: id => els[id], title: 'Mesh chat', body: { appendChild() {}, removeChild() {} }, createElement: () => ({}), addEventListener(t, f) { (this.listeners[t] ??= []).push(f) } }
  const location = {}
  let hash = ''
  Object.defineProperty(location, 'hash', { get: () => hash, set: v => { hash = v.startsWith('#') || v === '' ? v : '#' + v; win.fire('hashchange') } })
  const calls = [], timers = []
  const store = { ...ls }
  const localStorage = lsBroken ? { getItem: () => { throw new Error('denied') }, setItem: () => { throw new Error('denied') } }
    : { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v) } }
  const ctx = vm.createContext({
    document: doc, window: win, location, console, innerHeight: 800, crypto: globalThis.crypto, localStorage, AbortController, TextDecoder, Blob,
    ...(idb ? { indexedDB: { open: () => idb.open() } } : {}),
    setInterval: () => 1, setTimeout: f => { timers.push(f); return timers.length }, clearTimeout: () => {},
    fetch: async (p, init = {}) => {
      calls.push({ method: init.method ?? 'GET', path: p, init, body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined })
      const hooked = fetchHook?.(p, init, calls)
      if (hooked) return hooked
      return fetch(url + p, { ...init, headers: { ...init.headers, 'x-test-node': 'phone' } })
    },
  })
  const html = chatPage()
  vm.runInContext(html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>')), ctx)
  return {
    els, calls, store, timers, doc, win,
    run: code => vm.runInContext(code, ctx),
    go: h => { location.hash = h },
    text: () => els.view.innerHTML,
    sends: () => calls.filter(c => c.method === 'POST' && c.path === '/v1/send'),
    uploads: () => calls.filter(c => c.method === 'POST' && c.path.startsWith('/v1/upload')),
  }
}
const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })
async function setup(opts = {}) {
  const h = await startHub({ nodes: NODES })
  const r = await h.call('pc', 'POST', '/v1/register', { session: 'dev', session_id: 'sid-pc-dev' })
  const dev = hdr(r.body)
  const page = openPage({ url: h.phoneUrl, ...opts.page?.(h) })
  await until(() => page.text().includes('data-peer="pc/dev"'), 'list')
  page.go('#/peer/pc%2Fdev')
  await until(() => page.run('peer') === 'pc/dev' && page.els.composer.hidden === false, 'thread')
  return { h, dev, page }
}
const inbox = async (h, dev) => {
  const ptr = (await h.call('pc', 'GET', '/v1/pointers?session=dev', undefined, dev)).body.pointers
  const out = []
  for (const p of ptr) out.push((await h.call('pc', 'POST', '/v1/read', { session: 'dev', msg_id: p.msg_id, stream: true }, dev)).body.message)
  return out
}
const down = () => { throw new Error('offline') }
const submit = (page, text) => { page.els.input.value = text; page.els.composer.fire('submit') }
const attemptsIs = (page, n) => page.run('outbox.length > 0 && outbox[0].attempts') === n

test('outbox: the entry is in IndexedDB before the first fetch of the send, and the composer is cleared once it is stored', async () => {
  const idb = fakeIdb()
  let atSend = null
  const { h, dev, page } = await setup({ page: () => ({ idb, fetchHook: p => { if (p === '/v1/send') atSend = [...idb.rows.values()].map(r => ({ ...r })); return null } }) })
  try {
    submit(page, 'ship it')
    await until(() => page.els.input.value === '', 'composer cleared')
    await until(() => atSend, 'send request')
    assert.equal(atSend.length, 1, 'stored when the request left')
    assert.equal(atSend[0].text, 'ship it')
    assert.equal(atSend[0].to, 'pc/dev')
    assert.match(atSend[0].id, /^ob-[0-9a-f]{32}$/)
    assert.equal(page.sends()[0].body.idempotency_key, atSend[0].id, 'the entry id is the idempotency key')
    await until(() => idb.rows.size === 0, 'removed after the 200')
    assert.equal((await inbox(h, dev)).length, 1)
  } finally { await h.stop() }
})

test('outbox: nothing leaves and the composer keeps the text until the storage write has completed', async () => {
  const idb = fakeIdb([], 250)
  const { h, dev, page } = await setup({ page: () => ({ idb }) })
  try {
    submit(page, 'slow disk')
    await sleep(100)
    assert.equal(page.els.input.value, 'slow disk', 'not cleared before the write is durable')
    assert.equal(page.sends().length, 0, 'no network call before the write is durable')
    await until(() => page.els.input.value === '', 'composer cleared after the write')
    await until(() => idb.rows.size === 0 && page.sends().length === 1, 'sent once')
    assert.equal((await inbox(h, dev)).length, 1)
  } finally { await h.stop() }
})

test('outbox: a failed send keeps the text (not lost from the composer), shows a sending bubble; visibilitychange retries and removes it on 200, no duplicate bubble', async () => {
  const idb = fakeIdb()
  let offline = true
  const { h, dev, page } = await setup({ page: () => ({ idb, fetchHook: p => (offline && p === '/v1/send' ? down() : null) }) })
  try {
    submit(page, 'lost in the tunnel')
    await until(() => attemptsIs(page, 1), 'first attempt failed')
    assert.equal(page.els.input.value, '', 'the composer is free: the text is in the outbox')
    assert.equal([...idb.rows.values()][0].text, 'lost in the tunnel', 'and in storage')
    assert.match(page.text(), /class="bubble out pend"[^>]*>lost in the tunnel/)
    assert.match(page.text(), /sending&hellip;/)
    assert.equal((await inbox(h, dev)).length, 0)
    offline = false
    page.doc.listeners.visibilitychange.forEach(f => f())
    await until(() => idb.rows.size === 0, 'retried on visibilitychange')
    assert.equal(page.run('outbox.length'), 0)
    assert.deepEqual((await inbox(h, dev)).map(m => m.text), ['lost in the tunnel'])
    // tick() is the poll: here the timer is stubbed, and the thread read of the resume can be older than the send
    await until(() => (page.run('tick()'), !/class="bubble out pend"/.test(page.text()) && /lost in the tunnel/.test(page.text())), 'thread shows the hub copy, no pending bubble')
    assert.equal((page.text().match(/lost in the tunnel/g) ?? []).length, 1)
  } finally { await h.stop() }
})

test('outbox: online and pageshow also retry', async () => {
  const idb = fakeIdb()
  let offline = true
  const { h, dev, page } = await setup({ page: () => ({ idb, fetchHook: p => (offline && p === '/v1/send' ? down() : null) }) })
  try {
    submit(page, 'one')
    await until(() => attemptsIs(page, 1), 'failed once')
    offline = false
    page.win.fire('online')
    await until(() => idb.rows.size === 0, 'online retried')
    offline = true
    submit(page, 'two')
    await until(() => attemptsIs(page, 1), 'failed again')
    offline = false
    page.win.fire('pageshow')
    await until(() => idb.rows.size === 0, 'pageshow retried')
    assert.deepEqual((await inbox(h, dev)).map(m => m.text), ['one', 'two'])
  } finally { await h.stop() }
})

test('outbox: five failed attempts make it failed (text kept), a tap retries, discard puts the text back', async () => {
  const idb = fakeIdb()
  let offline = true
  const { h, dev, page } = await setup({ page: () => ({ idb, fetchHook: p => (offline && p === '/v1/send' ? down() : null) }) })
  try {
    submit(page, 'stubborn')
    for (let n = 1; n <= 5; n++) {
      await until(() => attemptsIs(page, n), `attempt ${n}`)
      assert.equal(page.run('outbox[0].state'), n < 5 ? 'sending' : 'failed')
      if (n < 5) page.win.fire('online')
    }
    await until(() => [...idb.rows.values()][0]?.state === 'failed', 'persisted as failed')
    assert.match(page.text(), /failed &mdash; tap to retry/)
    const sendsBefore = page.sends().length
    page.win.fire('online'); await sleep(50)
    assert.equal(page.sends().length, sendsBefore, 'a failed entry is not retried by itself')
    offline = false
    page.els.view.fire('click', { target: { closest: sel => (sel === '[data-outretry]' ? { getAttribute: () => page.run('outbox[0].id') } : null) } })
    await until(() => idb.rows.size === 0 && page.run('outbox.length') === 0, 'tap retried and sent')
    assert.deepEqual((await inbox(h, dev)).map(m => m.text), ['stubborn'])
    offline = true
    submit(page, 'second try')
    for (let n = 1; n <= 5; n++) { await until(() => attemptsIs(page, n), `attempt ${n}`); if (n < 5) page.win.fire('online') }
    page.els.view.fire('click', { target: { closest: sel => (sel === '[data-outdiscard]' ? { getAttribute: () => page.run('outbox[0].id') } : null) } })
    await until(() => idb.rows.size === 0 && page.run('outbox.length') === 0, 'discarded')
    assert.equal(page.els.input.value, 'second try', 'the discarded text is back in the empty composer')
  } finally { await h.stop() }
})

test('outbox: a non-retryable 4xx marks it failed with the hub message at once', async () => {
  const idb = fakeIdb()
  const bad = () => new Response(JSON.stringify({ error: 'unknown_recipient', message: 'no session pc/dev registered' }), { status: 404, headers: { 'content-type': 'application/json' } })
  const { h, page } = await setup({ page: () => ({ idb, fetchHook: p => (p === '/v1/send' ? bad() : null) }) })
  try {
    submit(page, 'to nobody')
    await until(() => page.run('outbox[0].state') === 'failed', 'failed')
    assert.equal(page.run('outbox[0].attempts'), 0, 'not retried')
    assert.match(page.text(), /no session pc\/dev registered/)
    assert.equal(idb.rows.size, 1, 'kept for the owner to retry or discard')
  } finally { await h.stop() }
})

test('outbox: a retry after the first request did reach the hub does not double (same key, one message)', async () => {
  const idb = fakeIdb()
  let first = true
  const { h, dev, page } = await setup({ page: hub => ({ idb, fetchHook: (p, init) => {
    if (p === '/v1/send' && first) { first = false; return fetch(hub.phoneUrl + p, { ...init, headers: { ...init.headers, 'x-test-node': 'phone' } }).then(() => { throw new Error('app suspended: the answer never came') }) }
    if (p.startsWith('/v1/chat/thread')) return new Response('{}', { status: 500 })      // the thread cannot tell the page that the hub has it: only the retry can
    return null
  } }) })
  try {
    submit(page, 'once only')
    await until(() => attemptsIs(page, 1), 'answer lost')
    assert.equal((await inbox(h, dev)).length, 1, 'the hub has it')
    page.win.fire('online')
    await until(() => page.run('outbox.length') === 0 && idb.rows.size === 0, 'retry answered')
    assert.equal(page.sends().length, 2)
    assert.equal(page.sends()[0].body.idempotency_key, page.sends()[1].body.idempotency_key, 'the key is reused')
    assert.equal((await inbox(h, dev)).length, 0, 'no second message (the first one was read above)')
  } finally { await h.stop() }
})

test('outbox: entries from an earlier run are sent at start, in order, uploads re-sent from the stored bytes', async () => {
  const idb = fakeIdb([
    { id: 'ob-restored-0000000001', to: 'pc/dev', text: 'older', from_session: 'mobile', created: 1000, attempts: 2, state: 'sending', err: '', files: [] },
    { id: 'ob-restored-0000000002', to: 'pc/dev', text: 'with file', from_session: 'mobile', created: 2000, attempts: 0, state: 'sending', err: '', files: [{ name: 'a.pdf', size: 9, blob: '', data: new Blob(['%PDF-1.4 x'], { type: 'application/pdf' }) }] },
  ])
  const { h, dev, page } = await setup({ page: () => ({ idb }) })
  try {
    await until(() => idb.rows.size === 0, 'both sent')
    assert.equal(page.uploads().length, 1, 'the file was uploaded again from the stored bytes')
    const got = await inbox(h, dev)
    assert.deepEqual(got.map(m => m.text), ['older', 'with file'])
    assert.deepEqual(got[1].files.map(f => f.name), ['a.pdf'])
    assert.deepEqual(page.sends().map(c => c.body.idempotency_key), ['ob-restored-0000000001', 'ob-restored-0000000002'])
  } finally { await h.stop() }
})

test('outbox: an uploaded id the hub no longer has is uploaded again from the kept bytes; without the bytes the entry fails with a clear message', async () => {
  const idb = fakeIdb([
    { id: 'ob-restored-0000000003', to: 'pc/dev', text: 'stale id', from_session: 'mobile', created: 1000, attempts: 0, state: 'sending', err: '', files: [{ name: 'b.pdf', size: 9, blob: 'deadbeefdeadbeefdeadbeefdeadbeef', data: new Blob(['%PDF-1.4 y']) }] },
    { id: 'ob-restored-0000000004', to: 'pc/dev', text: 'no bytes', from_session: 'mobile', created: 2000, attempts: 0, state: 'sending', err: '', files: [{ name: 'c.pdf', size: 9, blob: 'deadbeefdeadbeefdeadbeefdeadbee1', data: null }] },
  ])
  const { h, dev, page } = await setup({ page: () => ({ idb }) })
  try {
    await until(() => page.run("outbox.length === 1 && outbox[0].state === 'failed'"), 'second one failed')
    assert.match(page.run('outbox[0].err'), /attach it again/)
    assert.equal(page.uploads().length, 1)
    const got = await inbox(h, dev)
    assert.deepEqual(got.map(m => [m.text, m.files.map(f => f.name)]), [['stale id', ['b.pdf']]])
  } finally { await h.stop() }
})

test('outbox: without IndexedDB a text entry goes to localStorage; with neither it stays in memory and says so', async () => {
  {
    const { h, page } = await setup({ page: () => ({ fetchHook: p => (p === '/v1/send' ? down() : null) }) })
    try {
      submit(page, 'ls text')
      await until(() => attemptsIs(page, 1), 'failed')
      assert.equal(JSON.parse(page.store['agentMeshOutbox.v1'])[0].text, 'ls text')
      assert.doesNotMatch(page.els.toast.textContent, /memory only/)
    } finally { await h.stop() }
  }
  {
    const { h, page } = await setup({ page: () => ({ lsBroken: true, fetchHook: p => (p === '/v1/send' ? down() : null) }) })
    try {
      submit(page, 'mem text')
      await until(() => attemptsIs(page, 1), 'failed')
      assert.match(page.els.toast.textContent, /memory only/)
      assert.equal(page.els.input.value, '', 'still cleared: it is in the in-memory outbox and is retried')
      assert.match(page.text(), /mem text/)
    } finally { await h.stop() }
  }
})

test('outbox: an entry from an earlier run in localStorage is sent at start and cleaned up', async () => {
  const entry = { id: 'ob-restored-0000000005', to: 'pc/dev', text: 'from ls', from_session: 'mobile', created: 5, attempts: 0, state: 'sending', err: '', files: [] }
  const { h, dev, page } = await setup({ page: () => ({ ls: { 'agentMeshOutbox.v1': JSON.stringify([entry]) } }) })
  try {
    await until(() => page.run('outbox.length') === 0 && page.sends().length >= 1, 'sent')
    assert.deepEqual((await inbox(h, dev)).map(m => m.text), ['from ls'])
    assert.deepEqual(JSON.parse(page.store['agentMeshOutbox.v1']), [], 'removed from localStorage')
  } finally { await h.stop() }
})

test('outbox: the timer retries while entries wait, and a hung request of a suspended page does not block the retry on resume', async () => {
  const idb = fakeIdb()
  let mode = 'hang'
  const { h, dev, page } = await setup({ page: () => ({ idb, fetchHook: p => (p === '/v1/send' && mode === 'hang' ? new Promise(() => {}) : p === '/v1/send' && mode === 'down' ? down() : null) }) })
  try {
    submit(page, 'suspended')
    await until(() => page.sends().length === 1, 'first request hangs (never answers)')
    mode = 'ok'
    page.win.fire('online')                       // a resume: a new pass, the hung one is dropped
    await until(() => idb.rows.size === 0, 'sent by the resumed pass')
    assert.equal(page.sends().length, 2)
    assert.deepEqual((await inbox(h, dev)).map(m => m.text), ['suspended'])
    mode = 'down'
    submit(page, 'timer')
    await until(() => attemptsIs(page, 1) && page.run('outFlushing === null'), 'failed, pass over')
    assert.ok(page.timers.length > 0, 'a retry timer was set')
    mode = 'ok'
    page.timers.slice().forEach(f => f())
    await until(() => idb.rows.size === 0, 'the timer sent it')
  } finally { await h.stop() }
})
