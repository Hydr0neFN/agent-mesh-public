// The thread stays where the reader is (docs/MOBILE.md "Chat page"): "Load older" keeps the line, a redraw keeps the
// sideways scroll of a table and a text selection, and a feed at its end stays there when a picture gets its size or
// the keyboard opens. DOM shim with a view that has rows of 100 px, and a scripted fake hub.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { chatAppJs } from '../hub/chat.js'
import { startHub } from './helpers.js'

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
}
// a row is 100 px; `extra` is height that appears later (a picture that got its size)
class View extends El {
  constructor() {
    super('view')
    let html = '', top = 0
    this.extra = 0
    this.wides = []
    this.clientHeight = 500
    Object.defineProperty(this, 'innerHTML', {
      get: () => html,
      set: v => {
        html = v
        this.wides = [...v.matchAll(/<div class="md-tblw">(.*?)<\/table>/g)].map(m => ({ textContent: m[1].replace(/<[^>]*>/g, ''), scrollLeft: 0 }))
        this.scrollTop = top      // the browser clamps the old position to the new height
      },
    })
    Object.defineProperty(this, 'scrollHeight', { get: () => this.extra + 100 * (html.match(/class="(bubble|act)[ "]/g) ?? []).length })
    Object.defineProperty(this, 'scrollTop', { get: () => top, set: v => { top = Math.max(0, Math.min(v, this.scrollHeight - this.clientHeight)) } })
  }
  querySelectorAll(sel) { return sel.includes('md-tblw') ? this.wides : [] }
  querySelector(sel) {
    const at = sel === '.sincemark' ? this.innerHTML.indexOf('class="sincemark"') : -1
    if (at < 0) return null
    const above = (this.innerHTML.slice(0, at).match(/class="(bubble|act)[ "]/g) ?? []).length
    return { getBoundingClientRect: () => ({ top: 100 * above - this.scrollTop }) }
  }
  getBoundingClientRect() { return { top: 0, bottom: this.clientHeight } }
  contains(node) { return node === 'in-view' }
}
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const event = seq => ({ seq, ts: 1790000000000 + seq, k: 'asst', text: `line ${seq}.` })

// hub: `events` are all activity events; the page first gets those from `from` on, older ones by ?before=
function hubOf({ events = [], from = 0, entries = [] } = {}) {
  const s = { events, entries, older: null }
  const routes = {
    '/v1/register': () => json(200, { token: 't', node: 'phone' }),
    '/v1/peers': () => json(200, { you: { node: 'phone' }, peers: [{ node: 'pc', name: 'dev', address: 'pc/dev', peer: 'pc/dev', online: true }] }),
    '/v1/chat/threads': () => json(200, { threads: [] }),
    '/v1/chat/sessions': () => json(200, { sessions: {} }),
    '/v1/chat/thread': () => json(200, { entries: s.entries }),
    '/v1/chat/activity': async q => {
      if (q.get('before')) { await s.older; return json(200, { events: s.events.filter(e => e.seq < Number(q.get('before'))), has_more: false, oldest_seq: 1 }) }
      return json(200, { events: s.events.filter(e => e.seq >= from && e.seq > Number(q.get('since') ?? 0)), oldest_seq: 1 })
    },
  }
  return { s, routes }
}
function openPage(routes, store = new Map()) {
  const els = { view: new View() }
  const el = id => (els[id] ??= new El(id))
  const win = new El('window'), doc = new El('document'), vv = new El('visualViewport')
  win.matchMedia = () => ({ matches: false })
  let selection = null
  win.getSelection = () => selection
  let hash = ''
  const location = {}
  Object.defineProperty(location, 'hash', { get: () => hash, set: v => { hash = v.startsWith('#') || v === '' ? v : '#' + v; win.fire('hashchange') } })
  const timers = []
  Object.assign(doc, { getElementById: el, title: 'Mesh chat', body: { appendChild() {}, removeChild() {} }, createElement: () => ({}) })
  // the large picture: real children of body, and a history with entries that Back removes
  const layers = [], states = []
  doc.body = { appendChild: n => layers.push(n), removeChild: n => layers.splice(layers.indexOf(n), 1) }
  doc.createElement = tag => Object.assign(new El(tag), { children: [], appendChild(n) { this.children.push(n) } })
  const history = { get state() { return states.at(-1) ?? null }, pushState: s => states.push(s), back: () => { states.pop(); win.fire('popstate') } }
  const ctx = vm.createContext({
    document: doc, window: win, visualViewport: vv, history, location, console, innerHeight: 800, crypto: globalThis.crypto,
    localStorage: { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) },
    AbortController, TextDecoder, Blob, Uint8Array,
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
    setInterval: () => 1, setTimeout: f => timers.push(f), clearTimeout: () => {},
    fetch: async p => {
      const [path, qs = ''] = p.split('?')
      return routes[path] ? routes[path](new URLSearchParams(qs)) : json(404, { error: 'not_found' })
    },
  })
  el('composer').hidden = true
  el('agentchips').hidden = true
  vm.runInContext(chatAppJs(), ctx)
  return {
    els, view: els.view, win, doc, vv, timers, layers, history,
    run: code => vm.runInContext(code, ctx),
    select: node => { selection = node ? { isCollapsed: false, anchorNode: node } : null; doc.fire('selectionchange') },
    open: () => { location.hash = '#/peer/pc%2Fdev' },
    text: () => els.view.innerHTML,
  }
}
async function thread(opts) {
  const { s, routes } = hubOf(opts)
  const page = openPage(routes)
  page.open()
  await until(() => (page.run('tick()'), page.text().includes(opts.wait)), 'the thread')
  return { s, page }
}
const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => event(a + i))
// where on the screen a line is, in px from the top of the view
const lineAt = (page, seq) => {
  const rows = page.text().match(/class="(bubble|act)[ "][^<]*(<div class="md-p">line \d+\.)?/g)
  return 100 * rows.findIndex(r => r.endsWith(`line ${seq}.`)) - page.view.scrollTop
}

test('"Load older" keeps the line he reads, also when the hub answers later', async () => {
  const { s, page } = await thread({ events: range(1, 40), from: 21, wait: 'line 40.' })
  let answer
  s.older = new Promise(r => { answer = r })
  page.view.scrollTop = 0
  const before = lineAt(page, 22)
  page.view.fire('click', { target: { closest: sel => (sel === '[data-loadold]' ? {} : null) } })
  answer()
  await until(() => page.text().includes('line 1.'), 'older rows')
  assert.equal(lineAt(page, 22), before)
})

const table = { id: 'm1', dir: 'in', text: '| a | b |\n|---|---|\n| 1 | 2 |', ts: 1790000000000 }
const newEvent = async (page, s, seq) => {
  s.events.push(event(seq))
  page.run('tick()')
}

test('a live event keeps the sideways position of a table', async () => {
  const { s, page } = await thread({ events: range(1, 3), entries: [table], wait: 'line 3.' })
  page.view.wides[0].scrollLeft = 137
  await newEvent(page, s, 4)
  await until(() => (page.run('tick()'), page.text().includes('line 4.')), 'the new row')
  assert.equal(page.view.wides[0].scrollLeft, 137)
})

test('a live event waits while text in the feed is selected, and shows when the selection ends', async () => {
  const { s, page } = await thread({ events: range(1, 3), wait: 'line 3.' })
  page.select('in-view')
  await newEvent(page, s, 4)
  await until(() => (page.run('tick()'), page.run('feedDirty || entries.length < 0 || actSeq === 4')), 'the event arrived')
  assert.ok(!page.text().includes('line 4.'), 'the rows are not rebuilt under the selection')
  page.timers.length = 0
  page.select(null)
  page.timers.forEach(f => f())
  assert.ok(page.text().includes('line 4.'))
})

const atBottom = page => page.view.scrollTop === page.view.scrollHeight - page.view.clientHeight

test('a picture that gets its size after the draw does not push the end of the thread out of sight', async () => {
  const { page } = await thread({ events: range(1, 20), wait: 'line 20.' })
  assert.ok(atBottom(page), 'opened at the end')
  page.view.extra = 184
  page.view.fire('load')
  assert.ok(atBottom(page))
})

test('a picture that loads while he reads higher up does not move him', async () => {
  const { page } = await thread({ events: range(1, 20), wait: 'line 20.' })
  page.view.scrollTop = 300
  page.view.fire('scroll')
  page.view.extra = 184
  page.view.fire('load')
  assert.equal(page.view.scrollTop, 300)
})

for (const [name, target] of [['the window shrinks', 'win'], ['the visual viewport shrinks (iOS keyboard)', 'vv']]) {
  test(`${name}: a thread at its end keeps its end in sight`, async () => {
    const { page } = await thread({ events: range(1, 20), wait: 'line 20.' })
    page.view.clientHeight = 164
    page[target].fire('resize')
    assert.ok(atBottom(page))
  })
}

test('a tap on a picture shows it large; a tap or Back closes it and stays in the thread', async () => {
  const { page } = await thread({ events: range(1, 3), wait: 'line 3.' })
  const thumb = { getAttribute: a => ({ src: 'blob:x', alt: 'chart.png' })[a] }
  const tap = () => page.view.fire('click', { target: { closest: sel => (sel === 'img.thumb' ? thumb : null) } })
  tap()
  assert.equal(page.layers.length, 1)
  assert.equal(page.layers[0].className, 'imgbox')
  assert.equal(page.layers[0].children[0].src, 'blob:x')
  page.layers[0].fire('click')
  assert.equal(page.layers.length, 0, 'closed by a tap')
  assert.equal(page.history.state, null, 'and no history entry is left over')
  tap()
  page.history.back()
  assert.equal(page.layers.length, 0, 'closed by Back')
  assert.match(page.text(), /line 3\./)
  tap()
  page.win.fire('hashchange')
  assert.equal(page.layers.length, 0, 'another screen does not keep it')
})

test('a thread marks what is new since the last visit and opens there when that is more than a screen', async () => {
  const { s, routes } = hubOf({ events: range(1, 40) })
  const store = new Map()
  const visit = async (page, last) => {
    page.open()
    await until(() => (page.run('tick()'), page.text().includes(`line ${last}.`)), `line ${last}`)
  }
  const leave = page => page.run("location.hash = ''")
  const between = (page, a, b) => {
    const at = page.text().indexOf('class="sincemark">new since your last visit<')
    return page.text().indexOf(`line ${a}.`) < at && at < page.text().indexOf(`line ${b}.`)
  }
  let page = openPage(routes, store)
  await visit(page, 40)
  assert.doesNotMatch(page.text(), /sincemark/, 'a first visit has no line')

  leave(page)
  s.events.push(...range(41, 42))
  await visit(page, 42)
  assert.ok(between(page, 40, 41), 'the line is before the first new event')
  assert.ok(atBottom(page), 'two new rows fit the screen: the end as before')
  s.events.push(event(43))
  await until(() => (page.run('tick()'), page.text().includes('line 43.')), 'the live event')
  assert.ok(between(page, 40, 41), 'the line stays put')

  page.doc.hidden = true
  page.doc.fire('visibilitychange')
  s.events.push(...range(44, 63))
  page = openPage(routes, store)      // the page was closed: the mark comes from storage
  await visit(page, 63)
  assert.ok(between(page, 43, 44))
  assert.equal(page.view.scrollTop, 4300, 'more than a screen is new: the line is at the top')

  leave(page)
  await visit(page, 63)
  s.events.push(event(64))
  await until(() => (page.run('tick()'), page.text().includes('line 64.')), 'the next live event')
  assert.doesNotMatch(page.text(), /sincemark/, 'what arrives while he reads is not marked')
})

test('a send while the reader is at the "new since" line shows his message', async () => {
  const { s, routes } = hubOf({ events: range(1, 20) })
  const store = new Map()
  const visit = async last => {
    const page = openPage(routes, store)
    page.open()
    await until(() => (page.run('tick()'), page.text().includes(`line ${last}.`)), `line ${last}`)
    return page
  }
  const first = await visit(20)
  first.doc.hidden = true
  first.doc.fire('visibilitychange')
  s.events.push(...range(21, 60))
  const page = await visit(60)
  assert.equal(page.view.scrollTop, 2000, 'parked at the line')
  page.els.input.value = 'my answer'
  page.els.composer.fire('submit')
  await until(() => page.text().includes('my answer'), 'the own message')
  assert.equal(page.view.scrollTop, page.view.scrollHeight - page.view.clientHeight)
})

// ---- older text in the first load: the gap between it and the newest events is filled by "Load older" ----

const row = (seq, k = 'assistant') => ({ seq, t: 1790000000000 + seq, k, ...(k === 'tool' ? { name: 'Bash', arg: `cmd ${seq}` } : { text: `line ${seq}.` }) })
const rows = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => row(a + i))
// hub with events 1..520; `first` is the first load, `full` its full_from (none: an old hub): the rows of `first` below
// it are the reply's `older`. `asked` = the before= values.
function gapHub({ first, full, entries = [] }) {
  const { s, routes } = hubOf({ entries })
  Object.assign(s, { all: rows(1, 520), first, full, asked: [], reset: false })
  routes['/v1/chat/activity'] = async q => {
    const before = Number(q.get('before'))
    if (before) {
      s.asked.push(before)
      const older = s.all.filter(e => e.seq < before)
      return json(200, { events: older.slice(-200), has_more: older.length > 200, oldest_seq: 1 })
    }
    const since = Number(q.get('since') ?? 0)
    const load = () => ({ oldest_seq: 1, head_seq: s.first.at(-1).seq, ...(s.full ? { events: s.first.filter(e => e.seq >= s.full), older: s.first.filter(e => e.seq < s.full), full_from: s.full } : { events: s.first }) })
    if (s.reset) { s.reset = false; return json(200, { ...load(), reset: true }) }
    if (since) return json(200, { events: s.first.filter(e => e.seq > since), oldest_seq: 1 })
    const reply = load()      // as the hub had it when the request came
    await s.firstLoad
    return json(200, reply)
  }
  return { s, routes }
}
async function gapThread(opts, wait = 'line 520.') {
  const { s, routes } = gapHub(opts)
  const page = openPage(routes)
  page.open()
  await until(() => (page.run('tick()'), page.text().includes(wait)), 'the thread')
  return { s, page }
}
const older = async (page, s) => {
  const n = s.asked.length
  page.view.fire('click', { target: { closest: sel => (sel === '[data-loadold]' ? {} : null) } })
  await until(() => s.asked.length > n && !page.run('olderBusy'), 'the older page')
}
const hasButton = page => page.text().includes('data-loadold')
const firstLoad = [row(10), row(20), ...rows(501, 520)]

test('"Load older" pages from full_from, fills the gap in time order and goes when the oldest is reached', async () => {
  const { s, page } = await gapThread({ first: firstLoad, full: 501 })
  assert.ok(hasButton(page))
  await older(page, s)
  assert.deepEqual(s.asked, [501])
  const at = n => page.text().indexOf(`line ${n}.`)
  assert.ok(at(10) < at(20) && at(20) < at(301) && at(301) < at(500) && at(500) < at(501), 'sorted by time')
  assert.equal(at(300), -1)
  await older(page, s)
  await older(page, s)
  assert.deepEqual(s.asked, [501, 301, 101])
  assert.equal(page.text().match(/line 10\./g).length, 1)
  assert.ok(!hasButton(page))
})

test('the button shows while full_from is above the oldest seq, also when the oldest text is loaded', async () => {
  const { page } = await gapThread({ first: [row(1), ...rows(501, 520)], full: 501 })
  assert.ok(hasButton(page))
})

test('a hub without full_from: "Load older" pages from the oldest loaded event, as before', async () => {
  const { s, page } = await gapThread({ first: rows(501, 520) })
  await older(page, s)
  assert.deepEqual(s.asked, [501])
})

const frame = (page, event, data) => page.run(`handleFrame(${JSON.stringify(`event: ${event}\ndata: ${JSON.stringify(data)}`)})`)
const olderFrame = (events, full_from, peer = 'pc/dev') => ({ peer, events, full_from })
const loaded = page => JSON.parse(page.run('JSON.stringify(activity.map(function (e) { return e.seq; }))'))

test('the "older" frame: rows by seq and a redraw, actSeq stays, another peer is ignored, every reset drops full_from', async () => {
  const { s, page } = await gapThread({ first: [row(1), ...rows(501, 520)] })
  assert.equal(frame(page, 'older', olderFrame([row(3)], 501, 'pc/other')), false)
  assert.equal(page.run('fullFrom'), 0)
  assert.equal(frame(page, 'older', olderFrame([row(1), row(2), { seq: 4, t: 1, k: 'ctx', tokens: 5 }], 501)), true)
  assert.deepEqual(loaded(page), [1, 2, ...rows(501, 520).map(e => e.seq)])
  assert.equal(page.run('actSeq'), 520, 'the resume position is not moved')
  frame(page, 'status', { oldest_seq: 1 })
  frame(page, 'older', olderFrame([], 401))      // a late, wider first load whose newest events are not taken
  assert.equal(page.run('fullFrom'), 501)
  frame(page, 'reset', {})
  assert.equal(page.run('fullFrom'), 0)
  frame(page, 'older', olderFrame([], 501))
  s.first = [row(5), ...rows(31, 40)]
  s.full = 31
  s.reset = true      // the poll: the hub lost the feed
  await until(() => (page.run('tick()'), page.text().includes('line 31.')), 'the reset feed')
  assert.equal(page.run('fullFrom'), 31)
  assert.ok(page.text().includes('line 5.'))
  page.run('location.hash = "#/peer/pc%2Fother"')
  assert.equal(page.run('fullFrom'), 0)
})

test('the "older" frame after "Load older" already ran: the button is back and pages from full_from', async () => {
  const { s, page } = await gapThread({ first: [row(10), ...rows(501, 520)] })      // the events are in, the older frame is not
  await older(page, s)      // before = the oldest loaded event: the hub has no more below it
  assert.ok(!hasButton(page))
  frame(page, 'status', { oldest_seq: 1 })
  assert.equal(frame(page, 'older', olderFrame([], 501)), true)
  await until(() => (page.run('renderPeer()'), hasButton(page)), 'the button')
  await older(page, s)
  assert.deepEqual(s.asked, [10, 501])
})

// the first GET asks with since=0 and its answer comes after the stream has brought a part of the newest events
for (const [what, from, asked] of [['a part of the same events', 511, 501], ['only events newer than the reply', 601, 601]]) {
  test(`a first GET that arrives after ${what}: nothing between full_from and the loaded rows is skipped`, async () => {
    const { s, routes } = gapHub({ first: [row(10), ...rows(501, 520)], full: 501 })
    s.all = rows(1, 620)
    let answer
    s.firstLoad = new Promise(r => { answer = r })
    const page = openPage(routes)
    page.open()
    await until(() => (page.run('tick()'), page.run('!!creds.token && busy')), 'the first poll')
    for (const e of rows(from, from + 9)) frame(page, 'activity', e)
    answer()
    await until(() => page.text().includes('line 10.'), 'the reply')
    assert.equal(page.run('fullFrom'), asked)
    if (from === 511) assert.deepEqual(loaded(page), [10, ...rows(501, 520).map(e => e.seq)])
    for (let i = 0; i < 6 && hasButton(page); i++) await older(page, s)
    assert.deepEqual(loaded(page), rows(1, from + 9).map(e => e.seq))
  })
}

test('the first draw shows the added text also with a full chat thread', async () => {
  const entries = Array.from({ length: 200 }, (_, i) => ({ id: `m${i}`, dir: 'in', text: `msg ${i}`, at: 1790000000300 + i / 1000 }))
  const texts = Array.from({ length: 59 }, (_, i) => row(100 + i))
  const { page } = await gapThread({ entries, first: [...texts, ...rows(321, 520).map(e => ({ ...e, k: 'error', name: 'Bash' }))], full: 321 }, 'msg 199')
  await until(() => (page.run('tick()'), page.run('actSeq') === 520), 'the events')
  assert.ok(page.text().includes('line 100.'), 'the oldest added text')
})

// the real hub and the real page: the stream drops inside the first load while the first GET fails too
// 70 texts with 8 tool calls after each: the newest 100 events hold 11 texts, 49 more come in the "older" frame
const cuts = [['1 activity frame', 1], ['20 activity frames', 20], ['40 activity frames', 40], ['all activity frames, before "older"', 100], ['the "older" frame, before the status', 101]]
for (const [what, frames] of cuts) {
  test(`stream cut after ${what}: reconnect and "Load older" reach every row once`, async () => {
    const h = await startHub({ nodes: { phone: { trust: 'auto' }, pc: { trust: 'ask-human' } }, sseHeartbeatMs: 50 })
    const open = []
    try {
      const reg = async (node, session, extra = {}) => {
        const r = await h.call(node, 'POST', '/v1/register', { session, session_id: `sid-${node}-${session}`, ...extra })
        return { headers: { 'x-mesh-token': r.body.token, 'x-mesh-session-id': r.body.session_id } }
      }
      const dev = await reg('pc', 'dev'), p = await reg('phone', 'mobile', { chat: true, poll_wait_s: 0 })
      const t = Date.now()
      const all = Array.from({ length: 70 }, (_, i) => [{ id: `t${i}`, t, k: 'assistant', text: `text ${i}` }, ...Array.from({ length: 8 }, (_, j) => ({ id: `w${i}.${j}`, t, k: 'tool', name: 'Bash', arg: 'ls' }))]).flat()
      for (let i = 0; i < all.length; i += 90) assert.equal((await h.call('pc', 'POST', '/v1/activity', { session: 'dev', events: all.slice(i, i + 90) }, dev.headers)).status, 200)

      let page, down = true, streams = 0
      const get = path => async q => (down && !q.get('before') ? json(503, {}) : fetch(`${h.phoneUrl}${path}?${q}`, { headers: p.headers }))
      page = openPage({
        '/v1/register': () => json(200, { token: 't', node: 'phone' }),
        '/v1/chat/activity': get('/v1/chat/activity'),
        '/v1/chat/stream': async q => {
          const ac = new AbortController()
          open.push(ac)
          const last = page.run('actSeq')      // the page sends it as Last-Event-ID
          const res = await fetch(`${h.phoneUrl}/v1/chat/stream?${q}`, { headers: { ...p.headers, ...(last ? { 'last-event-id': String(last) } : {}) }, signal: ac.signal })
          if (++streams > 1) return res
          const rd = res.body.getReader(), dec = new TextDecoder()
          let buf = ''
          while (buf.split('\n\n').length < frames + 2) buf += dec.decode((await rd.read()).value, { stream: true })      // + "retry:"
          ac.abort()
          return new Response(buf.split('\n\n').slice(0, frames + 1).join('\n\n') + '\n\n')
        },
      })
      page.open()
      await page.run('register().then(function () { openStream(); busy = false; tick() })')
      await until(() => streams === 1 && !page.run('streamOk') && page.run('actSeq') > 0, 'the cut stream')
      assert.equal(page.run('actSeq'), 530 + Math.min(frames, 100))
      down = false
      page.run('openStream()')      // the reconnect timer
      await until(() => page.run('actSeq') === 630 && page.run('ringOldest') === 1, 'the rest of the load')
      for (let i = 0; i < 9; i++) {
        page.run('renderPeer()')
        if (!page.text().includes('data-loadold')) break
        page.run('loadOlder()')
        await until(() => !page.run('olderBusy'), 'the older page')
      }
      assert.ok(!page.text().includes('data-loadold'), 'the button is gone')
      assert.deepEqual(loaded(page), Array.from({ length: 630 }, (_, i) => i + 1), 'every row, once, in order')
    } finally {
      for (const ac of open) ac.abort()
      await h.stop()
    }
  })
}
