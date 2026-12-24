// Mermaid diagrams without a browser: fence detection, limits, both message source checks, the CSPs and the routes.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import vm from 'node:vm'
import zlib from 'node:zlib'
import { startHub } from './helpers.js'
import { mdHtml, chatAppJs, CHAT_PAGE_HEADERS, REMOTE_PAGE_HEADERS } from '../hub/chat.js'
import * as diagram from '../hub/diagram.js'
const { DIAGRAM_JS, MERMAID_FILE, diagramCsp } = diagram

const fence = (src, lang = 'mermaid') => '```' + lang + '\n' + src + '\n```'
const marked = html => html.includes('md-mmd')

test('only a closed mermaid fence is marked; a streaming block and other languages stay code', () => {
  assert.ok(marked(mdHtml(fence('flowchart TD\n  A --> B'))))
  assert.ok(marked(mdHtml(fence('pie', 'Mermaid'))))
  assert.ok(marked(mdHtml('- item\n\n  ```mermaid\n  pie\n  ```')))
  assert.ok(!marked(mdHtml('```mermaid\nflowchart TD\n  A --> B')), 'no closing fence yet')
  for (const lang of ['', 'js', 'mermaidjs']) assert.ok(!marked(mdHtml(fence('flowchart TD', lang))), lang)
  const html = mdHtml(fence('A["<img src=x onerror=1>"]'))
  assert.ok(!html.includes('<img') && html.includes('&lt;img'), 'the source stays escaped text')
})

test('a source over 20000 characters is not drawn and says so', () => {
  const at = mdHtml(fence('a'.repeat(20000))), over = mdHtml(fence('a'.repeat(20001)))
  assert.ok(marked(at) && !at.includes('mmd-msg'))
  assert.ok(!marked(over) && over.includes('Diagram could not be drawn'))
})

// one top-level function of the page script, by name
const pageFn = name => { const m = new RegExp(`^function ${name}\\(.*?^\\}`, 'ms').exec(chatAppJs()); assert.ok(m, name); return m[0] }

test('at most 30 diagrams per view: the newest in a feed, the first in a report', () => {
  const ctx = { MMD_PER_VIEW: 30, screen: 'feed', view: { querySelectorAll: () => Array.from({ length: 40 }, (_, i) => i) } }
  vm.createContext(ctx)
  vm.runInContext(pageFn('mmdCards'), ctx)
  assert.deepEqual([...ctx.mmdCards()], Array.from({ length: 30 }, (_, i) => i + 10))
  ctx.screen = 'reports'
  assert.deepEqual([...ctx.mmdCards()], Array.from({ length: 30 }, (_, i) => i))
})

test('the page only hears its own frame', () => {
  const done = [], frameWin = {}
  const ctx = { mmd: { frame: { contentWindow: frameWin }, ready: true, job: { id: 7 }, timer: 0 }, mmdDone: h => done.push(h), mmdPost: () => {}, clearTimeout: () => {} }
  vm.createContext(ctx)
  vm.runInContext(pageFn('mmdMessage'), ctx)
  ctx.mmdMessage({ source: {}, data: { id: 7, error: true } })
  ctx.mmdMessage({ source: null, data: { id: 7, error: true } })
  assert.equal(done.length, 0)
  ctx.mmdMessage({ source: frameWin, data: { id: 6, error: true } })
  assert.equal(done.length, 0, 'an answer to an older request')
  ctx.mmdMessage({ source: frameWin, data: { id: 7, error: true } })
  assert.equal(done.length, 1)
})

test('the frame only hears its parent on its own origin, and draws with the strict settings', () => {
  const calls = [], handlers = {}, parent = { postMessage: () => {} }
  const window = { addEventListener: (type, fn) => { handlers[type] = fn }, mermaid: { initialize: c => calls.push(c), render: () => new Promise(() => {}) } }
  vm.runInNewContext(DIAGRAM_JS, { window, parent, location: { origin: 'https://phone.test' }, document: {}, DOMParser: class {}, XMLSerializer: class {} })
  const data = { id: 1, text: 'pie', theme: 'default' }
  handlers.message({ source: {}, origin: 'https://phone.test', data })
  handlers.message({ source: parent, origin: 'https://evil.test', data })
  assert.equal(calls.length, 0)
  handlers.message({ source: parent, origin: 'https://phone.test', data })
  assert.equal(calls.length, 1)
  const c = calls[0]
  assert.equal(c.securityLevel, 'strict')
  assert.equal(c.startOnLoad, false)
  assert.equal(c.htmlLabels, false)
  assert.equal(c.maxTextSize, 20000)
  for (const key of ['secure', 'securityLevel', 'htmlLabels', 'themeCSS', 'maxTextSize']) assert.ok(c.secure.includes(key), `%%{init}%% cannot set ${key}`)
})

test('page CSPs: only the chat page names a frame, and only the one diagram path', () => {
  for (const headers of [CHAT_PAGE_HEADERS, REMOTE_PAGE_HEADERS]) {
    const d = headers['content-security-policy'].split(';').map(s => s.trim())
    assert.equal(d.find(x => x.startsWith('frame-src')), 'frame-src about:')
    assert.ok(d.includes("default-src 'none'"))
    assert.ok(!d.some(x => x.startsWith('script-src') && (x.includes('eval') || x.includes('vendor'))))
  }
  const own = diagram.withDiagramFrame(REMOTE_PAGE_HEADERS, 'https://phone.test')['content-security-policy']
  assert.equal(own, REMOTE_PAGE_HEADERS['content-security-policy'].replace('frame-src about:', 'frame-src about: https://phone.test/chat/diagram'))
  assert.equal(diagramCsp('https://phone.test'),
    `default-src 'none'; script-src https://phone.test/chat/vendor/${MERMAID_FILE} https://phone.test/chat/diagram.js; style-src 'unsafe-inline'; ` +
    "connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts")
})

// the page's own decision, from its own source
const gate = storage => {
  const ctx = { localStorage: storage }
  ctx.mmd = { watch: new Map(), job: null }
  vm.createContext(ctx)
  const vars = chatAppJs().match(/^var MMD_AUTO.*$/gm) ?? []
  vm.runInContext([...vars, ...['mmdHead', 'mmdRefused', 'mmdHash', 'mmdMark', 'mmdAuto'].map(pageFn)].join('\n'), ctx)
  return ctx
}
const memory = () => { const m = new Map(); return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) } }

test('only the listed types draw by themselves, read after front matter, comments and init directives', () => {
  const g = gate(memory())
  for (const src of ['flowchart TD\n a-->b', 'graph LR;a-->b', 'sequenceDiagram\n a->>b: x', 'stateDiagram\n a-->b', 'stateDiagram-v2\n a-->b', 'erDiagram', 'classDiagram', 'gantt', 'pie', 'xychart\n bar [1]', 'xychart-beta\n bar [1]',
    '\n  %% note\n%%{init: {"theme":"dark"}}%%\nflowchart TD', '---\ntitle: t\n---\n%% c\nflowchart TD', '%%{init: {\n "theme": "dark"\n}}%%\npie']) assert.equal(g.mmdAuto(src), true, src)
  for (const src of ['mindmap\n a', 'block-beta\n a', 'block\n a', 'architecture-beta', 'timeline', 'flowchart-elk TD', 'classDiagram-v2', 'sankey-beta', 'nonsense', '', '%% flowchart\nmindmap', '---\ntitle: flowchart\n---\nmindmap',
    '---\ntitle: |\n  ---\n  flowchart\n---\nblock-beta\n a']) assert.equal(g.mmdAuto(src), false, src)
})

test('only a source up to 4000 characters and 150 lines draws by itself', () => {
  const g = gate(memory()), head = 'flowchart TD\n%% '
  assert.equal(g.mmdAuto(head + 'x'.repeat(4000 - head.length)), true)
  assert.equal(g.mmdAuto(head + 'x'.repeat(4001 - head.length)), false)
  assert.equal(g.mmdAuto('flowchart TD' + '\n'.repeat(149)), true)
  assert.equal(g.mmdAuto('flowchart TD' + '\n'.repeat(150)), false)
})

test('a marked source does not draw by itself; the list is capped; without storage nothing does', () => {
  const store = memory(), g = gate(store)
  g.mmdMark('pie\n"a":1', true)
  assert.equal(g.mmdAuto('pie\n"a":1'), false)
  assert.equal(gate(store).mmdAuto('pie\n"a":1'), false, 'the next page load reads it')
  assert.equal(g.mmdAuto('pie\n"a":2'), true)
  g.mmdMark('pie\n"a":1', false)
  assert.equal(g.mmdAuto('pie\n"a":1'), true)
  for (let i = 0; i < 60; i++) g.mmdMark('pie %% ' + i, true)
  assert.equal(JSON.parse(store.getItem('agentMeshMmd.started')).length, 50)
  assert.equal(g.mmdAuto('pie %% 59'), false)
  const full = { getItem: () => null, setItem: () => { throw new Error('QuotaExceededError') } }
  for (const s of [undefined, full]) assert.equal(gate(s).mmdAuto('pie'), false)
  assert.doesNotThrow(() => gate(full).mmdMark('pie', true))
})

test('the type word is read in linear time from blank lines, long lines and unclosed directives', () => {
  const g = gate(memory())
  const head = { '\n\n  flowchart TD': 'flowchart', '\uFEFFpie': 'pie', '%%{init: {}}%% gantt': 'gantt', '%%{init: {\n}}%%\n\n%% c\r\n%%\r  erDiagram': 'erDiagram',
    '---\ntitle: x\n---\nclassDiagram': 'classDiagram', '  ---\n  title: x\n  ---\n pie': 'pie', '---\nnever closed': '---', '%%{ unclosed\nxychart': 'xychart', '%% only': '', '': '' }
  for (const [src, want] of Object.entries(head)) assert.equal(g.mmdHead(src), want, JSON.stringify(src))
  const hard = ['\n'.repeat(32_000), ' \n'.repeat(16_000), ' '.repeat(64_000), '---' + ' '.repeat(64_000) + 'x', '---\n'.padEnd(64_000, '---x\n'), '%%{'.repeat(20_000), '%%{\n'.repeat(8_000), '%%\n'.repeat(20_000), '%%{}%%'.repeat(10_000)]
  const t0 = performance.now()
  for (const src of hard) for (let i = 0; i < 5; i++) { g.mmdHead(src + i); g.mmdRefused(src + i) }
  assert.ok(performance.now() - t0 < 1500, `took ${Math.round(performance.now() - t0)} ms`)
})

test('a block diagram is never drawn, whatever its widths are', () => {
  const g = gate(memory())
  for (const src of ['block-beta\n a b', 'block\n columns 2\n a', 'block-beta\n %%{x}%% columns 1000000000\n a', 'block-beta\n a["x"]:1000000000', '%% c\nblock-beta\n a', '---\ntitle: t\n---\nblock-beta\n a']) {
    assert.equal(g.mmdRefused(src), true, src)
    assert.equal(g.mmdAuto(src), false, src)
  }
  for (const src of ['flowchart TD\n a["block"]', 'sequenceDiagram\n block ->> b: 200 OK']) assert.equal(g.mmdRefused(src), false, src)
})

test('the frame checks the type mermaid itself reads before it draws', () => {
  const drawn = [], sent = [], handlers = {}, parent = { postMessage: m => sent.push(m) }
  let type = ''
  const window = { addEventListener: (t, fn) => { handlers[t] = fn }, mermaid: { initialize: () => {}, detectType: () => type, render: (id, text) => { drawn.push(text); return new Promise(() => {}) } } }
  vm.runInNewContext(DIAGRAM_JS, { window, parent, location: { origin: 'https://phone.test' }, document: {}, DOMParser: class {}, XMLSerializer: class {} })
  const ask = (t, text, auto) => { type = t; handlers.message({ source: parent, origin: 'https://phone.test', data: { id: 1, text, theme: 'default', auto } }) }
  ask('block', 'a space:5', true)
  ask('mindmap', 'm', true)
  ask('block', 'a b', false)
  ask('block', 'columns 2', false)
  assert.deepEqual(drawn, [])
  assert.equal(sent.filter(m => m.error).length, 4)
  ask('flowchart-v2', 'f', true)
  ask('mindmap', 'tapped', false)
  assert.deepEqual(drawn, ['f', 'tapped'])
})

// the page's watch over a shown picture, with its clock, frames and viewport in the test's hands
function watcher() {
  const t = { now: 1000, raf: [], marked: true, look: null }
  const ctx = {
    mmd: { watch: new Map(), vis: 0, hidAt: 0 }, MMD_CALM_MS: 2000, MMD_GAP_MS: 500, MMD_WAIT_MS: 30000, window: { innerHeight: 800 },
    performance: { now: () => t.now }, requestAnimationFrame: fn => t.raf.push(fn), mmdMark: (text, on) => { t.marked = on },
    IntersectionObserver: class { constructor(cb) { t.look = cb } observe() {} unobserve() {} disconnect() {} },
  }
  vm.createContext(ctx)
  vm.runInContext(pageFn('mmdUnwatch') + '\n' + pageFn('mmdWatch') + '\n' + pageFn('mmdProve'), ctx)
  ctx.mmdWatch('x')
  t.img = { isConnected: true }
  ctx.mmdProve(t.img, 'x')
  t.view = (ratio, img = t.img) => t.look([{ target: img, intersectionRatio: ratio, intersectionRect: { height: ratio * 300 } }])
  t.frames = (ms, step = 16) => { for (let at = 0; at < ms && t.raf.length; at += step) { t.now += step; t.raf.shift()() } }
  t.hide = () => { ctx.mmd.vis++; ctx.mmd.hidAt = t.now }
  t.show = () => { ctx.mmd.vis++ }
  t.ctx = ctx
  return t
}

test('a picture not seen whole for 30 s is no longer watched: no more frames, the mark stays', () => {
  const t = watcher()
  t.view(0.3); t.frames(29_000, 100)
  assert.equal(t.raf.length, 1)
  t.frames(2000, 100)
  assert.equal(t.raf.length, 0)
  assert.equal(t.marked, true)
})

test('the mark goes only after the picture was in view and frames kept coming for 2 s', () => {
  let t = watcher()
  t.view(0.3); t.frames(5000)
  assert.equal(t.marked, true, 'mostly out of view: nothing was painted')
  t.view(1); t.frames(1900)
  assert.equal(t.marked, true)
  t.frames(200)
  assert.equal(t.marked, false)

  t = watcher(); t.view(1); t.frames(100)
  t.now += 14000; t.frames(5000)
  assert.equal(t.marked, true, 'a stall that ends is still a stall')

  t = watcher(); t.view(1); t.now += 600; t.frames(5000)
  assert.equal(t.marked, true, 'a stall before the first frame')

  t = watcher(); t.view(1); t.frames(1000); t.view(0); t.frames(5000)
  assert.equal(t.marked, true, 'scrolled away before the time')
  t.view(1); t.frames(2100)
  assert.equal(t.marked, false)
})

test('a hidden page is not a stall: the time starts again when it is shown; a redrawn card carries on', () => {
  let t = watcher(); t.view(1); t.frames(1000)
  t.hide(); t.now += 60000; t.show(); t.frames(1900)
  assert.equal(t.marked, true, 'counts again from the start')
  t.frames(200)
  assert.equal(t.marked, false)

  t = watcher(); t.view(1); t.frames(100)
  t.now += 9000; t.hide(); t.now += 100; t.show(); t.frames(5000)
  assert.equal(t.marked, true, 'frames had stopped before the page was hidden')

  t = watcher(); t.view(1); t.frames(1000)
  const next = { isConnected: true }
  t.img.isConnected = false
  t.ctx.mmdProve(next, 'x'); t.view(1, next); t.frames(1100)
  assert.equal(t.marked, false)
})

test('the frame, its script and the vendored file are served by the passkey listener only, the file compressed and immutable', async () => {
  const h = await startHub({ nodes: { phone: { trust: 'auto' }, pc: { trust: 'auto' } } })
  try {
    const { port } = h.hub.remoteServer.address()
    const get = (p, headers = {}, to = port) => new Promise((resolve, reject) => {      // no cookie: these carry no data
      http.get({ host: '127.0.0.1', port: to, path: p, headers: { host: 'phone.test', ...headers } }, res => {
        const chunks = []
        res.on('data', c => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
      }).on('error', reject)
    })
    const page = await get('/chat/diagram')
    assert.equal(page.status, 200)
    assert.equal(page.headers['content-security-policy'], diagramCsp('https://phone.test'))
    assert.equal(page.headers['x-frame-options'], 'SAMEORIGIN')
    assert.equal(page.headers['x-content-type-options'], 'nosniff')
    assert.deepEqual([...String(page.body).matchAll(/src="([^"]+)"/g)].map(m => m[1]), [`/chat/vendor/${MERMAID_FILE}`, '/chat/diagram.js'])
    assert.equal(String((await get('/chat/diagram.js')).body), DIAGRAM_JS)

    const gz = await get(`/chat/vendor/${MERMAID_FILE}`, { 'accept-encoding': 'br, gzip' })
    assert.equal(gz.headers['content-encoding'], 'gzip')
    assert.equal(gz.headers['cache-control'], 'public, max-age=31536000, immutable')
    assert.equal(gz.headers.vary, 'accept-encoding')
    assert.ok(gz.body.length < 1_200_000, String(gz.body.length))
    const plain = await get(`/chat/vendor/${MERMAID_FILE}`)
    assert.equal(plain.headers['content-encoding'], undefined)
    const sha = b => crypto.createHash('sha256').update(b).digest('hex')
    const noted = fs.readFileSync(new URL(`../hub/vendor/${MERMAID_FILE.replace('.min.js', '.sha256')}`, import.meta.url), 'utf8').split(/\s/)[0]
    assert.equal(sha(plain.body), noted)
    assert.equal(sha(zlib.gunzipSync(gz.body)), noted)

    for (const p of ['/chat/vendor/../meshd.js', '/chat/vendor/mermaid-13.0.0.LICENSE']) assert.notEqual((await get(p)).status, 200, p)
    // the chat page itself (h.phoneUrl adds the passkey cookie): the path is on the hub's configured origin
    for (const p of ['/chat', '/chat/']) {
      const chat = await fetch(h.phoneUrl + p, { redirect: 'manual' })
      assert.equal(chat.status, 200)
      assert.match(chat.headers.get('content-security-policy'), /frame-src about: https:\/\/phone\.test\/chat\/diagram(;|$)/)
    }
    const tailnet = Number(new URL(h.url).port)
    assert.notEqual((await get('/chat/diagram', {}, tailnet)).status, 200)
  } finally { await h.stop() }
})
