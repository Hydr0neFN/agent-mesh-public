// Report images in the phone Reports reader: mdHtml turns `![alt](img:name)` into an <img> only for a known name whose
// blob: URL is in hand, the reader fetches the bytes with the phone token, taps open and close a full-screen view, and
// leaving the report revokes the blob URLs. The page script runs against the same DOM shim as mobile-reports-ui.test.js,
// with the image route added and the fake URL/fetch recording what the page asked for.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { chatPage, chatAppJs, chatAppCss, CHAT_PAGE_HEADERS, REMOTE_PAGE_HEADERS, mdHtml } from '../hub/chat.js'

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
const tap = (attr, value = '1') => ({ target: { closest: sel => (sel === `[${attr}]` ? { getAttribute: () => value } : null) } })
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const png = () => new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { status: 200, headers: { 'content-type': 'image/png' } })

// A page wired to a fake hub: `routes(path-without-query, { method, query, body, headers })` -> Response | undefined (404).
// URL.createObjectURL / revokeObjectURL are recorded, and fetch keeps the init so the token header can be read back.
function openPage({ remote = true, hash = '', routes }) {
  const ids = ['view', 'input', 'composer', 'back', 'title', 'conn', 'toast', 'send', 'staged', 'camera', 'attach', 'photo', 'pick', 'bell', 'scope', 'logout', 'ptr', 'filter', 'agentchips']
  const els = Object.fromEntries(ids.map(id => [id, new El(id)]))
  els.composer.hidden = true
  els.agentchips.hidden = true
  const win = new El('window')
  win.matchMedia = () => ({ matches: false })
  const location = {}
  Object.defineProperty(location, 'hash', { get: () => hash, set: v => { hash = v.startsWith('#') || v === '' ? v : '#' + v; win.fire('hashchange') } })
  const calls = []
  const urlCalls = []
  let urlN = 0
  const store = {}
  const ctx = vm.createContext({
    document: { getElementById: id => (els[id] ??= new El(id)), title: 'Mesh chat', body: { appendChild() {}, removeChild() {} }, createElement: () => ({}) },
    window: win, location, console, innerHeight: 800, crypto: globalThis.crypto,
    localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v) } },
    AbortController, TextDecoder, Blob, Uint8Array,
    URL: {
      createObjectURL: b => { const u = 'blob:x' + (++urlN); urlCalls.push({ op: 'create', url: u, blob: b }); return u },
      revokeObjectURL: u => urlCalls.push({ op: 'revoke', url: u }),
    },
    setInterval: () => 1, setTimeout: () => 0, clearTimeout: () => {},
    fetch: async (p, init = {}) => {
      const [pathname, qs = ''] = p.split('?')
      calls.push({ method: init.method ?? 'GET', path: pathname, query: new URLSearchParams(qs), body: init.body ? JSON.parse(init.body) : undefined, headers: init.headers ?? {}, cache: init.cache })
      return (await routes(pathname, calls.at(-1))) ?? json(404, { error: 'not_found' })
    },
  })
  const html = chatPage()
  vm.runInContext(remote ? chatAppJs() : html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>')), ctx)
  return { els, win, calls, urlCalls, run: code => vm.runInContext(code, ctx), go: h => { location.hash = h }, text: () => els.view.innerHTML, hash: () => location.hash }
}

const T0 = 1790000000000
const rep = (n, o = {}) => ({
  report_id: `rep_${n}`, title: `Report ${n}`, from_name: 'builder-1', from_node: 'pc', from_session: 'dev', from_agent: null, project: '/work/a', kind: 'other',
  created_at: T0 - n * 60000, format: 'markdown', source: 'session', via: null, read_at: null, archived_at: null, preview: `preview of ${n}`, size: 100,
  body: `# Heading ${n}\n\nSome **bold** text.`, ...o,
})
const META = ['report_id', 'title', 'from_name', 'from_node', 'from_session', 'from_agent', 'project', 'kind', 'format', 'source', 'via', 'created_at', 'read_at', 'archived_at', 'preview', 'size']
const meta = r => Object.fromEntries(META.map(k => [k, r[k]]))

// the fake hub of the Reports reader, with the image route; `s` is mutable
function hubOf(state = {}) {
  const s = { asks: [], reports: [rep(1)], sse: true, ctrl: null, streams: 0, cap: 200, getStatus: 0, imgStatus: 0, imgType: 'image/png', imgGate: null, ...state }
  const enc = new TextEncoder()
  s.push = (event, data) => s.ctrl.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
  s.rcounts = () => {
    const live = s.reports.filter(r => !r.archived_at)
    return { unread: live.filter(r => !r.read_at).length, total: live.length, archived: s.reports.length - live.length }
  }
  s.counts = () => ({ blocking: 0, open: 0, info: 0, answered: 0, reports: s.rcounts().unread, badge: s.rcounts().unread })
  const byNew = l => [...l].sort((a, b) => b.created_at - a.created_at)
  const find = id => s.reports.find(r => r.report_id === id)
  const routes = (path, c) => {
    switch (path) {
      case '/v1/register': return json(200, { token: 't', node: 'phone' })
      case '/v1/peers': return json(200, { you: { node: 'phone' }, peers: [] })
      case '/v1/chat/threads': return json(200, { threads: [] })
      case '/v1/chat/sessions': return json(200, { sessions: {} })
      case '/v1/agentd/machines': return json(200, { machines: [] })
      case '/v1/agentd/sessions': return json(200, { ok: true, sessions: [] })
      case '/v1/chat/asks': return json(200, { asks: s.asks, counts: s.counts() })
      case '/v1/chat/asks/count': return json(200, s.counts())
      case '/v1/chat/asks/seen': s.asks = []; return json(200, { ok: true, counts: s.counts() })
      case '/v1/chat/asks/stream': {
        if (!s.sse) return json(404, { error: 'not_found' })
        s.streams += 1
        return new Response(new ReadableStream({ start(ctrl) { s.ctrl = ctrl; ctrl.enqueue(enc.encode('retry: 2000\n\n')); s.push('counts', s.counts()) } }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      case '/v1/chat/reports': {
        const want = c.query.get('archived') === '1'
        let l = byNew(s.reports.filter(r => !!r.archived_at === want)).slice(0, s.cap)
        return json(200, { reports: l.map(meta), counts: s.rcounts() })
      }
      case '/v1/chat/reports/get': {
        if (s.getStatus) return json(s.getStatus, { error: 'boom' })
        const r = find(c.query.get('report_id'))
        return r ? json(200, { report: r }) : json(404, { error: 'not_found' })
      }
      case '/v1/chat/reports/image': {
        const answer = () => {
          if (s.imgStatus) return json(s.imgStatus, { error: 'gone' })
          const r = find(c.query.get('report_id')), name = c.query.get('name')
          const imgs = (r && r.images) || []
          if (!r || !imgs.some(x => x.name === name)) return json(404, { error: 'not_found' })
          if (s.imgType !== 'image/png') return new Response('<b>x</b>', { status: 200, headers: { 'content-type': s.imgType } })
          return png()
        }
        return s.imgGate ? s.imgGate.then(answer) : answer()
      }
      case '/v1/chat/reports/read': {
        const ids = c.body.report_ids ?? [c.body.report_id]
        for (const id of ids) { const r = find(id); if (r) r.read_at = c.body.read ? (r.read_at ?? T0 + 1) : null }
        return json(200, { ok: true, reports: ids.map(find).filter(Boolean).map(meta), counts: s.rcounts() })
      }
      default: return undefined
    }
  }
  return { s, routes }
}

const IMAGES = [{ name: 'chart.png', type: 'image/png', size: 4 }]
const imgRep = (n = 1, o = {}) => rep(n, { body: '![Sales](img:chart.png)', images: IMAGES, ...o })
const imgCalls = page => page.calls.filter(c => c.path === '/v1/chat/reports/image')

// ---- mdHtml: the image syntax, with and without opts ----

const OPTS = { images: ['x.png'], src: () => 'blob:http://hub/abc' }

test('mdHtml without opts: `![a](img:x.png)` stays the literal escaped text it always was', () => {
  assert.equal(mdHtml('![a](img:x.png)'), '<div class="md-p">![a](img:x.png)</div>')
  assert.doesNotMatch(mdHtml('![a](img:x.png)'), /<img|data-imgopen/)
})

test('mdHtml with opts: a known name and a blob: URL gives the exact <img>', () => {
  assert.equal(mdHtml('![Sales](img:x.png)', OPTS),
    '<div class="md-p"><img class="md-img" data-imgopen="x.png" alt="Sales" src="blob:http://hub/abc"></div>')
})

test('mdHtml with opts: loading shows the alt with an ellipsis; fail, a non-blob URL, an unknown name and no src show the alt only', () => {
  assert.equal(mdHtml('![Sales](img:x.png)', { images: ['x.png'], src: () => 'loading' }),
    '<div class="md-p"><span class="md-imgalt">Sales&hellip;</span></div>')
  const fail = mdHtml('![Sales](img:x.png)', { images: ['x.png'], src: () => 'fail' })
  assert.equal(fail, '<div class="md-p"><span class="md-imgalt">Sales</span></div>')
  assert.doesNotMatch(fail, /<img/)
  const http = mdHtml('![Sales](img:x.png)', { images: ['x.png'], src: () => 'https://hub/x.png' })
  assert.equal(http, '<div class="md-p"><span class="md-imgalt">Sales</span></div>')
  assert.doesNotMatch(http, /src=|<img/)
  let asked = 0
  const unknown = mdHtml('![Sales](img:gone.png)', { images: ['x.png'], src: () => { asked++; return 'blob:x' } })
  assert.equal(unknown, '<div class="md-p"><span class="md-imgalt">Sales</span></div>')
  assert.equal(asked, 0, 'an unknown name is never looked up')
  assert.equal(mdHtml('![Sales](img:x.png)', { images: ['x.png'] }), '<div class="md-p"><span class="md-imgalt">Sales</span></div>')
})

test('mdHtml with opts: an empty alt shows the image name', () => {
  assert.equal(mdHtml('![](img:x.png)', OPTS), '<div class="md-p"><img class="md-img" data-imgopen="x.png" alt="x.png" src="blob:http://hub/abc"></div>')
  assert.equal(mdHtml('![](img:x.png)', { images: ['x.png'], src: () => 'loading' }), '<div class="md-p"><span class="md-imgalt">x.png&hellip;</span></div>')
})

test('mdHtml with opts: a remote, data, protocol-relative or javascript URL is never an image and never a src', () => {
  for (const u of ['https://e.com/a.png', 'http://e.com/a.png', 'data:image/png;base64,AAAA', '//e.com/a.png', 'javascript:alert(1)']) {
    const out = mdHtml(`![x](${u})`, OPTS)
    assert.doesNotMatch(out, /<img|src=|data-imgopen/, u)
  }
  // the existing link rule may still link the bracket part of an http(s) one, as it always did
  assert.match(mdHtml('![x](https://e.com/a.png)', OPTS), /<a href="https:\/\/e\.com\/a\.png"/)
})

test('mdHtml with opts: the alt is escaped (quote, angle bracket, ampersand), never ending the attribute', () => {
  const out = mdHtml('![a" <b>&c](img:x.png)', OPTS)
  assert.match(out, /alt="a&quot; &lt;b&gt;&amp;c"/)
  assert.doesNotMatch(out, /<b>/)
  assert.equal((out.match(/<img/g) || []).length, 1)
})

test('mdHtml with opts: bold/italic around the image cannot corrupt the tag', () => {
  const b = mdHtml('**![a](img:x.png)**', OPTS)
  assert.equal(b, '<div class="md-p"><b><img class="md-img" data-imgopen="x.png" alt="a" src="blob:http://hub/abc"></b></div>')
  const i = mdHtml('*![a](img:x.png)*', OPTS)
  assert.equal(i, '<div class="md-p"><i><img class="md-img" data-imgopen="x.png" alt="a" src="blob:http://hub/abc"></i></div>')
  for (const out of [b, i]) assert.equal((out.match(/<img/g) || []).length, 1)
})

test('mdHtml with opts: a forged \\u0001 placeholder in the input cannot become HTML', () => {
  const out = mdHtml('\u00010\u0002 <b>x</b>', { images: [], src: () => 'blob:x' })
  assert.doesNotMatch(out, /<b>|<img/)
  assert.match(out, /0 &lt;b&gt;x&lt;\/b&gt;/)
})

test('mdHtml with opts: image syntax inside backticks stays code', () => {
  assert.equal(mdHtml('`![a](img:x.png)`', OPTS), '<div class="md-p"><code>![a](img:x.png)</code></div>')
})

// ---- the reader: fetch, cache, zoom, revoke ----

test('reader: an image shows the loading alt, fetches the route with the phone token, then draws the blob <img>', async () => {
  let release
  const imgGate = new Promise(r => { release = r })
  const { routes } = hubOf({ reports: [imgRep()], imgGate })
  const page = openPage({ routes, hash: '#/reports/rep_1' })
  await until(() => page.text().includes('<span class="md-imgalt">Sales&hellip;</span>'), 'loading alt')
  assert.doesNotMatch(page.text(), /<img/)
  const c = await until(() => imgCalls(page)[0], 'image request')
  assert.equal(c.method, 'GET')
  assert.equal(c.query.get('session'), 'mobile')
  assert.equal(c.query.get('report_id'), 'rep_1')
  assert.equal(c.query.get('name'), 'chart.png')
  assert.equal(c.headers['x-mesh-token'], 't')
  assert.equal(c.cache, 'no-store')
  release()
  await until(() => /<img class="md-img" data-imgopen="chart.png" alt="Sales" src="blob:x\d+">/.test(page.text()), 'blob image')
  assert.equal(imgCalls(page).length, 1, 'one fetch per image')
})

test('reader: tapping the image opens the full-screen overlay and tapping it closes it again', async () => {
  const { routes } = hubOf({ reports: [imgRep()] })
  const page = openPage({ routes, hash: '#/reports/rep_1' })
  await until(() => /<img class="md-img" data-imgopen="chart.png"/.test(page.text()), 'blob image')
  assert.doesNotMatch(page.text(), /imgbox/)
  page.els.view.fire('click', tap('data-imgopen', 'chart.png'))
  assert.match(page.text(), /<div class="imgbox" data-imgclose="1"><img alt="chart.png" src="blob:x\d+"><\/div>/)
  page.els.view.fire('click', tap('data-imgclose'))
  assert.doesNotMatch(page.text(), /imgbox/)
  assert.match(page.text(), /<img class="md-img" data-imgopen="chart.png"/, 'the inline image is back')
})

test('reader: a 404 leaves the alt text only, with no <img>', async () => {
  const { routes } = hubOf({ reports: [imgRep()], imgStatus: 404 })
  const page = openPage({ routes, hash: '#/reports/rep_1' })
  await until(() => imgCalls(page).length === 1, 'image request')
  await until(() => page.text().includes('<span class="md-imgalt">Sales</span>'), 'alt only')
  assert.doesNotMatch(page.text(), /<img|data-imgopen|class="md-img"/)
})

test('reader: a body name that is not in rep.images shows the alt and asks the hub for nothing', async () => {
  const { routes } = hubOf({ reports: [rep(1, { body: '![Ghost](img:ghost.png)', images: IMAGES })] })
  const page = openPage({ routes, hash: '#/reports/rep_1' })
  await until(() => page.text().includes('<span class="md-imgalt">Ghost</span>'), 'alt only')
  assert.doesNotMatch(page.text(), /<img|data-imgopen/)
  assert.equal(imgCalls(page).length, 0)
})

test('reader: an http(s) image reference asks the hub for nothing and draws no <img>', async () => {
  const { routes } = hubOf({ reports: [rep(1, { body: '![x](https://e.com/p.png)', images: IMAGES })] })
  const page = openPage({ routes, hash: '#/reports/rep_1' })
  await until(() => page.text().includes('data-repread="rep_1"') && page.text().includes('<a href="https://e.com/p.png"'), 'link')
  assert.doesNotMatch(page.text(), /<img|data-imgopen/)
  assert.equal(imgCalls(page).length, 0)
})

test('reader: Back leaves the report and revokes every blob URL it made', async () => {
  const { routes } = hubOf({ reports: [imgRep()] })
  const page = openPage({ routes, hash: '#/reports/rep_1' })
  await until(() => /<img class="md-img" data-imgopen="chart.png"[^>]*src="(blob:x\d+)"/.test(page.text()), 'blob image')
  const url = /src="(blob:x\d+)"/.exec(page.text())[1]
  page.els.back.click()
  await until(() => page.urlCalls.some(c => c.op === 'revoke' && c.url === url), 'revoke')
  assert.equal(page.hash(), '#/reports')
})

test('reader: a wrong content type is not shown as an image', async () => {
  const { routes } = hubOf({ reports: [imgRep()], imgType: 'text/html' })
  const page = openPage({ routes, hash: '#/reports/rep_1' })
  await until(() => imgCalls(page).length === 1, 'image request')
  await until(() => page.text().includes('<span class="md-imgalt">Sales</span>'), 'alt only')
  assert.doesNotMatch(page.text(), /<img|data-imgopen|class="md-img"/)
})

test('reader: an html report keeps the sandboxed frame and never requests an image', async () => {
  const body = '![Sales](img:chart.png)'
  const { routes } = hubOf({ reports: [rep(1, { format: 'html', body, images: IMAGES })] })
  const page = openPage({ routes, hash: '#/reports/rep_1' })
  await until(() => page.text().includes('<iframe'), 'frame')
  assert.match(page.text(), /<iframe class="repframe" sandbox="" /)
  assert.doesNotMatch(page.text(), /<img|data-imgopen|class="md-img"/)
  assert.equal(imgCalls(page).length, 0)
})

test('chat and activity text still render `![a](img:x.png)` as literal text (no image, no request)', async () => {
  // the activity renderer calls mdHtml with the text only; the vm run proves the page copy behaves the same way
  assert.match(chatAppJs(), /mdHtml\(ev\.text\)/)
  const page = openPage({ routes: hubOf().routes })
  await until(() => page.text().includes('data-asks="1"'), 'home')
  const out = page.run("mdHtml('![a](img:x.png)')")
  assert.match(out, /!\[a\]\(img:x\.png\)/)
  assert.doesNotMatch(out, /<img|data-imgopen|src=/)
})

// ---- the page CSP: blob: images were already allowed, and no new source sneaked in ----

test('page CSP: img-src is still exactly \'self\' blob: data: on both origins', async () => {
  for (const h of [CHAT_PAGE_HEADERS, REMOTE_PAGE_HEADERS]) {
    const csp = h['content-security-policy']
    const m = /(?:^|;)\s*img-src ([^;]*)/.exec(csp)
    assert.ok(m, 'the page has an img-src directive')
    assert.deepEqual(m[1].trim().split(/\s+/), ["'self'", 'blob:', 'data:'], 'no source gained')
    assert.match(csp, /default-src 'none'/)
  }
  assert.ok(chatAppCss().includes('.md .md-img'))
  assert.ok(chatAppCss().includes('.imgbox'))
})

test('mdHtml with opts: an image placeholder inside an http(s) link URL cannot break out of the href', () => {
  const out = mdHtml('[x](https://e.com/![q](img:x.png))', OPTS)
  assert.doesNotMatch(out, /href="[^"]*<img/)
  assert.doesNotMatch(out, /href="[^"]*\u0001/)
})
