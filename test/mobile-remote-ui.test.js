// The phone page as a remote control: home list with status -> session feed (terminal activity interleaved
// with mesh messages, live over SSE, fallback polling) -> send a photo / a file -> thumbnails and downloads.
// The page's inline script runs against a small DOM shim and a real hub (no browser here).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { startHub } from './helpers.js'
import { chatPage } from '../hub/chat.js'

const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' } }
const MiB = 1024 * 1024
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
  constructor(id) { Object.assign(this, { id, innerHTML: '', textContent: '', className: '', hidden: false, value: '', disabled: false, style: {}, scrollTop: 0, scrollHeight: 0, clientHeight: 0, listeners: {} }) }
  addEventListener(t, f) { (this.listeners[t] ??= []).push(f) }
  fire(t, ev = {}) { for (const f of this.listeners[t] ?? []) f({ preventDefault() { ev.prevented = true }, ...ev }); return ev }
  focus() {}
  click() { this.fire('click') }
  requestSubmit() { this.fire('submit') }
}

function openPage({ url, node = 'phone', fetchHook }) {
  const ids = ['view', 'input', 'composer', 'back', 'title', 'conn', 'toast', 'send', 'staged', 'camera', 'attach', 'photo', 'pick']
  const els = Object.fromEntries(ids.map(id => [id, new El(id)]))
  els.composer.hidden = true
  const win = new El('window')
  const location = {}
  let hash = ''
  Object.defineProperty(location, 'hash', { get: () => hash, set: v => { hash = v.startsWith('#') || v === '' ? v : '#' + v; win.fire('hashchange') } })
  const calls = []
  const canvases = []
  const anchors = []
  const store = {}
  let blobN = 0
  const ctx = vm.createContext({
    document: {
      getElementById: id => els[id], title: 'Mesh chat', body: { appendChild() {}, removeChild() {} },
      createElement: tag => {
        if (tag === 'a') { const a = { tag, clicked: 0, click() { this.clicked++ } }; anchors.push(a); return a }
        const c = { tag, width: 0, height: 0, qualityAsked: null, typeAsked: null, getContext: () => ({ fillRect() {}, drawImage() {}, set fillStyle(v) {} }),
          toBlob(cb, type, q) { c.typeAsked = type; c.qualityAsked = q; cb(new Blob([Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...Buffer.alloc(300, 1)])], { type })) } }
        canvases.push(c)
        return c
      },
    },
    window: win, location, console, innerHeight: 800, crypto: globalThis.crypto,
    localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v) } },
    AbortController, TextDecoder, Blob,
    URL: { createObjectURL: () => `blob:test/${++blobN}`, revokeObjectURL() {} },
    createImageBitmap: async () => ({ width: 4032, height: 3024, close() {} }),
    setInterval: () => 1, setTimeout: () => 0, clearTimeout: () => {},
    fetch: async (p, init = {}) => {
      calls.push({ method: init.method ?? 'GET', path: p, headers: init.headers ?? {} })
      const hooked = fetchHook?.(p, init)
      if (hooked) return hooked
      return fetch(url + p, { ...init, headers: { ...init.headers, 'x-test-node': node } })
    },
  })
  const html = chatPage()
  vm.runInContext(html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>')), ctx)
  return {
    els, ctx, calls, canvases, anchors,
    run: code => vm.runInContext(code, ctx),
    tick: () => vm.runInContext('tick()', ctx),
    go: h => { location.hash = h },
    text: () => els.view.innerHTML,
  }
}

const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })
async function session(h, node, name) {
  const r = await h.call(node, 'POST', '/v1/register', { session: name, session_id: `sid-${node}-${name}` })
  return { ...r.body, headers: hdr(r.body) }
}
const push = (h, s, name, events, extra = {}) => h.call('pc', 'POST', '/v1/activity', { session: name, events, ...extra }, s.headers)
const ev = (k, text, extra = {}) => ({ id: `${k}-${text}`.slice(0, 60), t: Date.now(), k, text, ...extra })
const idx = (s, needle) => { const i = s.indexOf(needle); assert.ok(i >= 0, `${needle} not in view`); return i }

test('home: sessions with online dot, busy/idle chip, last activity and unread, most recent first', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const dev = await session(h, 'pc', 'dev')
    await session(h, 'pc', 'idle-one')
    const hidden = await session(h, 'pc', 'older')
    await push(h, hidden, 'older', [{ ...ev('assistant', 'old news'), t: Date.now() - 3600_000 }], { status: 'idle' })
    await push(h, dev, 'dev', [ev('assistant', 'refactoring the parser <b>now</b>')], { status: 'busy' })
    const page = openPage({ url: h.phoneUrl })
    await until(() => page.text().includes('data-peer="pc/dev"'), 'list')
    const v = page.text()
    assert.match(v, /data-peer="pc\/dev"[^>]*>.*?class="chip busy">busy</s)
    assert.match(v, /refactoring the parser &lt;b&gt;now&lt;\/b&gt;/)
    assert.doesNotMatch(v, /<b>now/)
    assert.match(v, /class="chip">idle</)
    assert.match(v, /just now/)
    assert.ok(idx(v, 'pc/dev') < idx(v, 'pc/older'), 'recent activity first')
    assert.match(v, /Online \(3\)/)
  } finally { await h.stop() }
})

test('session feed: activity interleaved with messages, live over SSE, working indicator, resume, polling fallback', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const dev = await session(h, 'pc', 'dev')
    const t0 = Date.now()
    await push(h, dev, 'dev', [
      { id: 'a', t: t0 - 5000, k: 'user', text: 'run the tests please' },
      { id: 'b', t: t0 - 4000, k: 'tool', name: 'Bash', arg: 'npm test' },
    ], { status: 'busy' })
    const page = openPage({ url: h.phoneUrl })
    await until(() => page.text().includes('data-peer="pc/dev"'), 'list')
    await h.call('pc', 'POST', '/v1/send', { to: 'phone/mobile', text: 'MESH-MESSAGE-MARKER', from_session: 'dev' }, dev.headers)
    await sleep(20)
    await push(h, dev, 'dev', [{ id: 'c', t: Date.now(), k: 'assistant', text: 'All 12 tests pass.' }])

    page.go('#/peer/pc%2Fdev')
    await until(() => page.text().includes('All 12 tests pass.') && page.text().includes('MESH-MESSAGE-MARKER'), 'feed')
    const v = page.text()
    assert.ok(idx(v, 'run the tests please') < idx(v, 'npm test'))
    assert.ok(idx(v, 'npm test') < idx(v, 'MESH-MESSAGE-MARKER'), 'older terminal activity before the message')
    assert.ok(idx(v, 'MESH-MESSAGE-MARKER') < idx(v, 'All 12 tests pass.'), 'newer activity after it')
    assert.match(v, /class="act tool"><b>Bash<\/b> npm test/)
    assert.match(v, /class="act user">run the tests please/)
    assert.match(v, /class="act asst md"><div class="md-p">All 12 tests pass\./)
    assert.match(v, /class="working">/, 'busy: working indicator')
    assert.match(page.els.title.innerHTML, /dev<small>pc &middot; online &middot; busy/)
    assert.equal(page.els.composer.hidden, false)

    // live: no tick, no polling timer (the shim never fires intervals), the event arrives over the stream
    await until(() => page.run('streamOk'), 'stream open')
    await push(h, dev, 'dev', [{ ...ev('assistant', 'LIVE-<script>alert(1)</script>-LINE') }, ev('tool', '', { name: 'Edit', arg: 'src/parser.js' })])
    await until(() => page.text().includes('LIVE-'), 'live event')
    assert.doesNotMatch(page.text(), /<script>alert/)
    assert.match(page.text(), /LIVE-&lt;script&gt;/)
    assert.match(page.text(), /<b>Edit<\/b> src\/parser\.js/)
    await push(h, dev, 'dev', [ev('error', 'String not found in file', { name: 'Edit' })], { status: 'idle' })
    await until(() => !/class="working"/.test(page.text()) && page.text().includes('Edit failed: String not found'), 'idle + error')
    assert.match(page.els.title.innerHTML, /idle/)

    // resume: drop the stream, miss events, reconnect with Last-Event-ID = the last seq seen
    const seen = page.run('actSeq')
    page.run('closeStream()')
    await push(h, dev, 'dev', [ev('assistant', 'MISSED-WHILE-OFFLINE')])
    assert.ok(!page.text().includes('MISSED-WHILE-OFFLINE'))
    page.run('openStream()')
    await until(() => page.text().includes('MISSED-WHILE-OFFLINE'), 'resumed')
    const reopen = page.calls.filter(c => c.path.startsWith('/v1/chat/stream')).at(-1)
    assert.equal(reopen.headers['last-event-id'], String(seen), 'resumes after the last seen event')
    assert.equal((page.text().match(/LIVE-/g) ?? []).length, 1, 'nothing shown twice')

    // fallback: without a stream the poll fetches the activity since the last seq
    page.run('closeStream()')
    await push(h, dev, 'dev', [ev('assistant', 'FOUND-BY-POLLING')], { status: 'busy' })
    await page.tick()
    await until(() => page.text().includes('FOUND-BY-POLLING') && /class="working"/.test(page.text()), 'polled')
    assert.ok(page.calls.some(c => c.path.startsWith('/v1/chat/activity') && /since=\d+/.test(c.path)))
  } finally { await h.stop() }
})

test('send a photo: shrunk to 2048 px JPEG q0.85, uploaded raw, sent as an attachment, thumbnail in the thread; remove before sending', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const dev = await session(h, 'pc', 'dev')
    const page = openPage({ url: h.phoneUrl })
    await until(() => page.text().includes('data-peer="pc/dev"'), 'list')
    page.go('#/peer/pc%2Fdev')
    await until(() => page.run('streamOk'), 'stream')

    const photo = { type: 'image/heic', name: 'IMG_0001.HEIC', size: 6 * MiB }
    page.els.photo.fire('change', { target: { files: [photo], value: 'C:\\fakepath\\IMG_0001.HEIC' } })
    await until(() => /photo-\d{8}-\d{6}\.jpg/.test(page.els.staged.innerHTML) && !page.els.send.disabled, 'photo staged')
    const c = page.canvases.at(-1)
    assert.deepEqual([c.width, c.height, c.typeAsked, c.qualityAsked], [2048, 1536, 'image/jpeg', 0.85])
    const up = page.calls.find(c2 => c2.method === 'POST' && c2.path.startsWith('/v1/upload'))
    assert.match(up.path, /name=photo-\d{8}-\d{6}\.jpg/)
    assert.equal(up.headers['content-type'], 'application/octet-stream')
    assert.ok(up.headers['x-mesh-token'])

    // remove it again
    page.els.staged.fire('click', { target: { id: 'unstage' } })
    assert.equal(page.els.staged.hidden, true)
    page.els.pick.fire('change', { target: { files: [], value: '' } })

    // stage again and send, with a caption
    page.els.photo.fire('change', { target: { files: [photo], value: '' } })
    await until(() => /photo-/.test(page.els.staged.innerHTML) && !page.els.send.disabled, 'staged again')
    page.els.input.value = 'what is this error?'
    page.els.input.fire('keydown', { key: 'Enter' })
    await until(() => page.els.input.value === '' && page.els.staged.hidden, 'sent')
    const send = page.calls.filter(c2 => c2.method === 'POST' && c2.path === '/v1/send').at(-1)
    assert.ok(send)

    // the session reads it: text + one image attachment (a JPEG by its bytes)
    const ptr = (await h.call('pc', 'GET', '/v1/pointers?session=dev', undefined, dev.headers)).body.pointers
    const msg = (await h.call('pc', 'POST', '/v1/read', { session: 'dev', msg_id: ptr[0].msg_id, stream: true }, dev.headers)).body.message
    assert.equal(msg.text, 'what is this error?')
    assert.equal(msg.files.length, 1)
    assert.equal(msg.files[0].type, 'image/jpeg')
    assert.match(msg.files[0].name, /^photo-.*\.jpg$/)
    assert.ok(msg.files[0].size < 900 * 1024)

    // thumbnail in the thread, served to the phone only (fetched with its token, shown from a blob: URL)
    await until(() => /<img class="thumb" alt="photo-[^"]*" src="blob:test\/\d+">/.test(page.text()), 'thumbnail')
    assert.ok(page.calls.some(c2 => c2.path.startsWith('/v1/blob?') && c2.headers['x-mesh-token']))
    assert.match(page.text(), /what is this error\?/)
  } finally { await h.stop() }
})

test('send any file, receive a file as a download button, refuse a file over 25 MB before uploading', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const dev = await session(h, 'pc', 'dev')
    const page = openPage({ url: h.phoneUrl })
    await until(() => page.text().includes('data-peer="pc/dev"'), 'list')
    page.go('#/peer/pc%2Fdev')
    await until(() => page.run('streamOk'), 'stream')

    page.els.pick.fire('change', { target: { files: [{ type: '', name: 'huge.zip', size: 26 * MiB }], value: '' } })
    await until(() => /Attachment: too large/.test(page.els.toast.textContent), 'refusal')
    assert.ok(!page.calls.some(c => c.path.startsWith('/v1/upload')), 'nothing was uploaded')
    assert.equal(page.els.send.disabled, false)

    const pdf = new File(['%PDF-1.4 body'], 'Quarterly <report>.pdf', { type: 'application/pdf' })
    page.els.pick.fire('change', { target: { files: [pdf], value: '' } })
    await until(() => page.els.staged.innerHTML.includes('Quarterly &lt;report&gt;.pdf'), 'pdf staged')
    page.els.composer.fire('submit')
    await until(() => page.els.staged.hidden, 'sent')
    const ptr = (await h.call('pc', 'GET', '/v1/pointers?session=dev', undefined, dev.headers)).body.pointers
    const m = (await h.call('pc', 'POST', '/v1/read', { session: 'dev', msg_id: ptr[0].msg_id, stream: true }, dev.headers)).body.message
    assert.equal(m.files[0].size, 13)
    assert.equal(m.files[0].type, undefined)

    // the session sends a document back
    const doc = Buffer.from('PK-office-document-bytes')
    const up = await fetch(`${h.url}/v1/upload?session=dev&name=${encodeURIComponent('Budget "final".xlsx')}`, { method: 'POST', headers: { 'x-test-node': 'pc', 'content-type': 'application/octet-stream', ...dev.headers }, body: doc })
    const blob = (await up.json()).blob
    const sent = await h.call('pc', 'POST', '/v1/send', { to: 'phone/mobile', text: 'the numbers', files: [{ name: 'Budget "final".xlsx', blob }], from_session: 'dev' }, dev.headers)
    assert.equal(sent.status, 200)
    await page.tick()
    await until(() => /class="filebtn"[^>]*>[^<]*Budget/.test(page.text()), 'download button')   // the pdf he sent has a button too
    const btn = [...page.text().matchAll(/<button class="filebtn" type="button" data-dl="([^"]*)">([^<]*)</g)].at(-1)
    assert.match(btn[2], /Budget &quot;final&quot;\.xlsx \(\d+ B\)|Budget/)
    assert.doesNotMatch(page.text(), /<img/)
    const dl = btn[1].replace(/&quot;/g, '"')
    assert.ok(dl.startsWith(sent.body.msg_id + '|0|'))

    page.els.view.fire('click', { target: { closest: sel => (sel === '[data-dl]' ? { getAttribute: () => dl } : null) } })
    await until(() => page.anchors.length && page.anchors[0].clicked === 1, 'download triggered')
    assert.match(page.anchors[0].download, /^Budget .final..xlsx$/)
    assert.match(page.anchors[0].href, /^blob:test\//)
    assert.ok(page.calls.some(c => c.path.startsWith('/v1/blob?') && c.path.includes(sent.body.msg_id)))
  } finally { await h.stop() }
})

test('the page works without streaming support (older browsers): polling only', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const dev = await session(h, 'pc', 'dev')
    await push(h, dev, 'dev', [ev('assistant', 'polled text')])
    const page = openPage({ url: h.phoneUrl })
    page.ctx.TextDecoder = undefined
    await until(() => page.text().includes('data-peer="pc/dev"'), 'list')
    page.go('#/peer/pc%2Fdev')
    await until(() => page.text().includes('polled text'), 'feed by polling')
    assert.ok(!page.calls.some(c => c.path.startsWith('/v1/chat/stream')))
  } finally { await h.stop() }
})
