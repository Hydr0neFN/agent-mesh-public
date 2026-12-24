// Phone composer: several files / photos per message. Hub side (several blobs per message, 25 MiB total,
// 10 files, old single-file shape, unique names down to ~/.agent-mesh/inbox/<msg_id>/) and the page's script
// (multi-pick input, chips, per-file state, retry / remove, Send disabled while uploading, client-side caps)
// against a DOM shim and a real hub, like test/mobile-remote-ui.test.js.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import fs from 'node:fs'
import path from 'node:path'
import { startHub } from './helpers.js'
import { chatPage, chatAppJs } from '../hub/chat.js'
import { sanitizeFilenames } from '../lib/util.js'
import { startMesh, startSession, until as untilSlow, tmpDir } from './acceptance/helpers.js'

const MiB = 1024 * 1024
const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'auto' } }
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

// ---------------------------------------------------------------- hub side

const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })
async function reg(h, node, session, extra = {}) {
  const r = await h.call(node, 'POST', '/v1/register', { session, session_id: `sid-${node}-${session}`, ...extra })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return { ...r.body, headers: hdr(r.body) }
}
async function upload(h, node, s, session, data, name) {
  const res = await fetch(`${h.url}/v1/upload?session=${session}&name=${encodeURIComponent(name)}`, {
    method: 'POST', headers: { 'x-test-node': node, 'content-type': 'application/octet-stream', ...s.headers }, body: data,
  })
  return { status: res.status, body: await res.json().catch(() => null) }
}
const send = (h, node, s, session, to, files, text = 'files') => h.call(node, 'POST', '/v1/send', { to, text, files, from_session: session }, s.headers)
const read = (h, node, s, session, id) => h.call(node, 'POST', '/v1/read', { session, msg_id: id, stream: true }, s.headers)
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(100, 7)])
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...Buffer.alloc(100, 3)])

async function withHub(fn) {
  const h = await startHub({ nodes: NODES })
  try { await fn(h) } finally { await h.stop() }
}

test('hub: several uploaded files in one message are accepted, in order, with their types', async () => {
  await withHub(async h => {
    const a = await reg(h, 'pc', 'a'), b = await reg(h, 'mac', 'b')
    const ups = []
    for (const [data, name] of [[PNG, 'one.png'], [JPG, 'two.jpg'], [Buffer.from('%PDF-1.4 x'), 'three.pdf']]) ups.push(await upload(h, 'pc', a, 'a', data, name))
    assert.deepEqual(ups.map(u => u.status), [200, 200, 200])
    const sent = await send(h, 'pc', a, 'a', 'mac/b', [['one.png', 0], ['two.jpg', 1], ['three.pdf', 2]].map(([name, i]) => ({ name, blob: ups[i].body.blob })))
    assert.equal(sent.status, 200, JSON.stringify(sent.body))
    const m = (await read(h, 'mac', b, 'b', sent.body.msg_id)).body.message
    assert.deepEqual(m.files, [{ name: 'one.png', size: PNG.length, type: 'image/png' }, { name: 'two.jpg', size: JPG.length, type: 'image/jpeg' }, { name: 'three.pdf', size: 10 }])
  })
})

test('hub: attachments over 25 MiB in total are refused with a clear 413 even when each file is under it; the uploads stay claimable', async () => {
  await withHub(async h => {
    const a = await reg(h, 'pc', 'a'), b = await reg(h, 'mac', 'b')
    const ups = []
    for (let i = 0; i < 3; i++) ups.push(await upload(h, 'pc', a, 'a', Buffer.alloc(9 * MiB, 0x61 + i), `big${i}.bin`))
    assert.deepEqual(ups.map(u => u.status), [200, 200, 200], 'each 9 MiB file alone is fine')
    const files = ups.map((u, i) => ({ name: `big${i}.bin`, blob: u.body.blob }))
    const over = await send(h, 'pc', a, 'a', 'mac/b', files)
    assert.equal(over.status, 413)
    assert.equal(over.body.error, 'too_large')
    assert.match(over.body.message, /25 MiB/)
    assert.match(over.body.message, /3 files/)
    // nothing was claimed: the same uploads still go out in two smaller messages (18 MiB, then 9 MiB)
    const ok = await send(h, 'pc', a, 'a', 'mac/b', files.slice(0, 2))
    assert.equal(ok.status, 200, JSON.stringify(ok.body))
    assert.equal((await send(h, 'pc', a, 'a', 'mac/b', files.slice(2))).status, 200)
    const m = (await read(h, 'mac', b, 'b', ok.body.msg_id)).body.message
    assert.deepEqual(m.files.map(f => f.size), [9 * MiB, 9 * MiB])
  })
})

test('hub: at most 10 files per message', async () => {
  await withHub(async h => {
    const a = await reg(h, 'pc', 'a'); await reg(h, 'mac', 'b')
    const files = Array.from({ length: 11 }, (_, i) => ({ name: `f${i}.txt`, b64: Buffer.from('x').toString('base64') }))
    const r = await send(h, 'pc', a, 'a', 'mac/b', files)
    assert.equal(r.status, 400)
    assert.equal(r.body.error, 'bad_files')
    assert.equal((await send(h, 'pc', a, 'a', 'mac/b', files.slice(0, 10))).status, 200)
  })
})

test('hub: the old single-file shapes (inline b64, one blob) still work and store the same files shape as several files', async () => {
  await withHub(async h => {
    const a = await reg(h, 'pc', 'a'), b = await reg(h, 'mac', 'b')
    const inline = await send(h, 'pc', a, 'a', 'mac/b', [{ name: 'old.txt', b64: Buffer.from('hello').toString('base64') }])
    const up = await upload(h, 'pc', a, 'a', PNG, 'shot.png')
    const one = await send(h, 'pc', a, 'a', 'mac/b', [{ name: 'shot.png', blob: up.body.blob }])
    assert.equal(inline.status, 200)
    assert.equal(one.status, 200)
    assert.deepEqual((await read(h, 'mac', b, 'b', inline.body.msg_id)).body.message.files, [{ name: 'old.txt', size: 5 }])
    assert.deepEqual((await read(h, 'mac', b, 'b', one.body.msg_id)).body.message.files, [{ name: 'shot.png', size: PNG.length, type: 'image/png' }])
    // the stored records hold { name, size, type?, blob } for one file and for several alike
    const stored = fs.readFileSync(path.join(h.dataDir, 'messages.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
    const recs = stored.map(r => r.msg ?? {}).filter(r => Array.isArray(r.files) && r.files.length)
    assert.ok(recs.length >= 2)
    for (const r of recs) for (const f of r.files) assert.deepEqual(Object.keys(f).sort(), ['blob', ...(f.type ? ['name', 'size', 'type'] : ['name', 'size'])].sort())
  })
})

test('hub: same-named files in one message get distinct names (image.jpg, image-1.jpg, image-2.jpg)', async () => {
  assert.deepEqual(sanitizeFilenames(['image.jpg', 'image.jpg', 'IMAGE.JPG']), ['image.jpg', 'image-1.jpg', 'IMAGE-2.JPG'])
  await withHub(async h => {
    const a = await reg(h, 'pc', 'a'), b = await reg(h, 'mac', 'b')
    const files = []
    for (let i = 0; i < 3; i++) files.push({ name: 'image.jpg', blob: (await upload(h, 'pc', a, 'a', Buffer.concat([JPG, Buffer.from([i])]), 'image.jpg')).body.blob })
    const sent = await send(h, 'pc', a, 'a', 'mac/b', files)
    assert.equal(sent.status, 200, JSON.stringify(sent.body))
    assert.deepEqual((await read(h, 'mac', b, 'b', sent.body.msg_id)).body.message.files.map(f => f.name), ['image.jpg', 'image-1.jpg', 'image-2.jpg'])
  })
})

// ---------------------------------------------------------------- delivery into the inbox (real MCP server)

test('inbox: mesh_read saves several files, same-named ones under distinct names, in ~/.agent-mesh/inbox/<msg_id>/', async () => {
  const mesh = await startMesh({ pages: false })
  const alice = await startSession({ hubUrls: mesh.nodeUrl('mac'), session: 'alice' })
  const bob = await startSession({ hubUrls: mesh.nodeUrl('pc'), session: 'bob' })
  try {
    await untilSlow(async () => (await alice.ok('mesh_peers', { verbose: true })).peers?.some?.(p => p.address === 'pc/bob' && p.online), 'bob online', 20000)
    // three different folders, all holding an "image.jpg"
    const src = tmpDir('phone-upload-src-')
    const paths = [1, 2, 3].map(i => {
      fs.mkdirSync(path.join(src, `d${i}`))
      const p = path.join(src, `d${i}`, 'image.jpg')
      fs.writeFileSync(p, Buffer.concat([JPG, Buffer.from(`#${i}`)]))
      return p
    })
    const { msg_id } = await alice.ok('mesh_send', { to: 'pc/bob', text: 'three photos', files: paths })
    const r = await bob.ok('mesh_read', { msg_id })
    assert.equal(r.files.length, 3)
    const inbox = path.resolve(bob.home, 'inbox', msg_id)
    assert.deepEqual(r.files.map(f => path.basename(f)), ['image.jpg', 'image-1.jpg', 'image-2.jpg'])
    for (const [i, f] of r.files.entries()) {
      assert.equal(path.dirname(path.resolve(f)), inbox)
      assert.ok(fs.readFileSync(f).toString('latin1').endsWith(`#${i + 1}`), 'each name holds its own file')
    }
  } finally { await alice.close(); await bob.close(); await mesh.stop() }
})

// ---------------------------------------------------------------- the page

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
  const store = {}
  let blobN = 0
  const ctx = vm.createContext({
    document: {
      getElementById: id => els[id], title: 'Mesh chat', body: { appendChild() {}, removeChild() {} },
      createElement: tag => {
        if (tag === 'a') return { tag, click() {} }
        const c = { tag, width: 0, height: 0, getContext: () => ({ fillRect() {}, drawImage() {}, set fillStyle(v) {} }),
          toBlob(cb, type) { cb(new Blob([Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...Buffer.alloc(300, 1)])], { type })) } }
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
    els, ctx, calls,
    run: code => vm.runInContext(code, ctx),
    go: h => { location.hash = h },
    text: () => els.view.innerHTML,
    staged: () => els.staged.innerHTML,
    uploads: () => calls.filter(c => c.method === 'POST' && c.path.startsWith('/v1/upload')),
    sends: () => calls.filter(c => c.method === 'POST' && c.path === '/v1/send'),
  }
}

async function session(h, node, name) {
  const r = await h.call(node, 'POST', '/v1/register', { session: name, session_id: `sid-${node}-${name}` })
  return { ...r.body, headers: hdr(r.body) }
}
async function openThread(h, opts = {}) {
  const dev = await session(h, 'pc', 'dev')
  const page = openPage({ url: h.phoneUrl, ...opts })
  await until(() => page.text().includes('data-peer="pc/dev"'), 'list')
  page.go('#/peer/pc%2Fdev')
  await until(() => page.run('streamOk'), 'stream')
  return { dev, page }
}
const readOne = async (h, dev) => {
  const ptr = (await h.call('pc', 'GET', '/v1/pointers?session=dev', undefined, dev.headers)).body.pointers
  return (await h.call('pc', 'POST', '/v1/read', { session: 'dev', msg_id: ptr[0].msg_id, stream: true }, dev.headers)).body.message
}
const photo = (name = 'IMG_0001.HEIC') => ({ type: 'image/heic', name, size: 6 * MiB })
const pdf = (name = 'a.pdf', body = '%PDF-1.4 body') => new File([body], name, { type: 'application/pdf' })
const jsonRes = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

test('page: the attach input takes several files (multiple), the camera input one; the chip logic is in the script', () => {
  const html = chatPage()
  assert.match(html, /<input id="pick" type="file" multiple hidden>/)
  assert.match(html, /<input id="photo" type="file" accept="image\/\*" capture="environment" hidden>/)
  const js = chatAppJs()
  for (const needle of ['data-rm=', 'data-retry=', 'class="chip ', 'Preparing&hellip;', 'Uploading&hellip;', 'MAX_FILES', 'MAX_UPLOAD']) assert.ok(js.includes(needle) || html.includes(needle), `${needle} in the page script`)
})

test('page: several photos and a file in one pick become chips, are shrunk / uploaded one by one, and go out as one message', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const { dev, page } = await openThread(h)
    page.els.pick.fire('change', { target: { files: [photo('a.HEIC'), photo('b.HEIC'), pdf('Quarterly <report>.pdf')], value: 'x' } })
    assert.equal(page.els.staged.hidden, false)
    assert.match(page.staged(), /Preparing&hellip;/, 'chips appear at once, before the uploads finish')
    await until(() => (page.staged().match(/class="chip ok"/g) ?? []).length === 3 && !page.els.send.disabled, 'three chips ready')
    const v = page.staged()
    assert.equal((v.match(/data-rm="/g) ?? []).length, 3, 'a remove button on every chip')
    assert.match(v, /photo-\d{8}-\d{6}\.jpg/)
    assert.match(v, /photo-\d{8}-\d{6}-2\.jpg/, 'same-second photos get distinct names')
    assert.match(v, /Quarterly &lt;report&gt;\.pdf/)
    assert.match(v, /3 files/)
    assert.equal(page.uploads().length, 3, 'one upload per file')

    page.els.input.value = 'three things'
    page.els.composer.fire('submit')
    await until(() => page.els.staged.hidden && page.els.input.value === '', 'sent')
    assert.equal(page.sends().length, 1, 'one message')
    const m = await readOne(h, dev)
    assert.equal(m.text, 'three things')
    assert.equal(m.files.length, 3)
    assert.deepEqual(m.files.map(f => f.type), ['image/jpeg', 'image/jpeg', undefined])
    assert.equal(new Set(m.files.map(f => f.name)).size, 3)
    assert.match(m.files[2].name, /^Quarterly.*\.pdf$/)
  } finally { await h.stop() }
})

test('page: Send is disabled while any file is preparing or uploading; Enter meanwhile sends once they are done', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    let release
    const gate = new Promise(r => { release = r })
    const { dev, page } = await openThread(h, { fetchHook: (p, init) => (p.startsWith('/v1/upload') ? gate.then(() => fetch(h.phoneUrl + p, { ...init, headers: { ...init.headers, 'x-test-node': 'phone' } })) : null) })
    page.els.pick.fire('change', { target: { files: [pdf('one.pdf'), pdf('two.pdf', '%PDF two')], value: '' } })
    await until(() => /Uploading&hellip;/.test(page.staged()), 'uploading state')
    assert.equal(page.els.send.disabled, true)
    page.els.input.value = 'when ready'
    page.els.input.fire('keydown', { key: 'Enter' })
    assert.equal(page.sends().length, 0, 'nothing is sent while uploads run')
    assert.match(page.els.toast.textContent, /Sending when the uploads are done/)
    release()
    await until(() => page.els.staged.hidden && page.els.input.value === '', 'sent after the uploads')
    assert.equal(page.sends().length, 1)
    assert.equal((await readOne(h, dev)).files.length, 2)
  } finally { await h.stop() }
})

test('page: one failed upload shows its error on its chip; retry or remove it without losing the others; Send waits for that', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    let failBad = true
    const { dev, page } = await openThread(h, { fetchHook: p => (failBad && p.startsWith('/v1/upload') && p.includes('name=bad.txt') ? jsonRes(500, { error: 'boom', message: 'disk on fire' }) : null) })
    page.els.pick.fire('change', { target: { files: [pdf('good1.pdf'), new File(['x'], 'bad.txt', { type: 'text/plain' }), pdf('good2.pdf', '%PDF 2')], value: '' } })
    await until(() => /class="chip err"/.test(page.staged()) && !page.els.send.disabled, 'failure shown')
    const v = page.staged()
    assert.equal((v.match(/class="chip ok"/g) ?? []).length, 2, 'the others are still ready')
    assert.match(v, /class="chip err"[^]*bad\.txt[^]*disk on fire/)
    assert.match(v, /data-retry="\d+"/)

    // Send refuses while a chip is failed, and keeps everything staged
    page.els.input.value = 'try'
    page.els.composer.fire('submit')
    assert.equal(page.sends().length, 0)
    assert.match(page.els.toast.textContent, /Remove or retry/)

    // retry: the hub is fine now
    failBad = false
    const id = /data-retry="(\d+)"/.exec(v)[1]
    page.els.staged.fire('click', { target: { dataset: { retry: id } } })
    await until(() => (page.staged().match(/class="chip ok"/g) ?? []).length === 3, 'retry worked')
    assert.equal(page.uploads().filter(c => c.path.includes('name=good')).length, 2, 'the good ones were not uploaded again')

    // remove one, send the rest
    const firstRm = /data-rm="(\d+)"/.exec(page.staged())[1]
    page.els.staged.fire('click', { target: { dataset: { rm: firstRm } } })
    assert.equal((page.staged().match(/data-rm="/g) ?? []).length, 2)
    page.els.composer.fire('submit')
    await until(() => page.els.staged.hidden, 'sent')
    assert.equal((await readOne(h, dev)).files.length, 2)
  } finally { await h.stop() }
})

test('page: a chip that stays failed can be removed, the rest is sent', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const { dev, page } = await openThread(h, { fetchHook: p => (p.startsWith('/v1/upload') && p.includes('name=bad.txt') ? jsonRes(413, { error: 'too_large', message: 'file is too big' }) : null) })
    page.els.pick.fire('change', { target: { files: [new File(['x'], 'bad.txt'), pdf('ok.pdf')], value: '' } })
    await until(() => /class="chip err"/.test(page.staged()) && /class="chip ok"/.test(page.staged()), 'one failed, one ok')
    const id = /class="chip err"[^]*?data-rm="(\d+)"/.exec(page.staged())[1]
    page.els.staged.fire('click', { target: { dataset: { rm: id } } })
    assert.doesNotMatch(page.staged(), /bad\.txt/)
    page.els.composer.fire('submit')
    await until(() => page.els.staged.hidden, 'sent')
    assert.deepEqual((await readOne(h, dev)).files.map(f => f.name), ['ok.pdf'])
  } finally { await h.stop() }
})

test('page: 25 MB total and 10 files are enforced before uploading, with a clear message; the file that fits stays', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const { page } = await openThread(h)
    const big = new File([Buffer.alloc(20 * MiB, 1)], 'big.bin')
    page.els.pick.fire('change', { target: { files: [big], value: '' } })
    await until(() => /class="chip ok"/.test(page.staged()), 'big staged', 15000)
    page.els.pick.fire('change', { target: { files: [{ type: '', name: 'six.zip', size: 6 * MiB }], value: '' } })
    assert.match(page.els.toast.textContent, /Attachment: too large, six\.zip/)
    assert.match(page.els.toast.textContent, /25 MB/)
    assert.doesNotMatch(page.staged(), /six\.zip/, 'not added')
    assert.equal(page.uploads().length, 1, 'only the first was uploaded')
    assert.equal(page.els.send.disabled, false)
    // a photo that is small once shrunk still fits next to it
    page.els.photo.fire('change', { target: { files: [photo()], value: '' } })
    await until(() => (page.staged().match(/class="chip ok"/g) ?? []).length === 2, 'photo fits')

    // the file count
    const many = Array.from({ length: 12 }, (_, i) => new File(['x'], `f${i}.txt`))
    page.els.pick.fire('change', { target: { files: many, value: '' } })
    assert.match(page.els.toast.textContent, /at most 10 files/)
    assert.equal((page.staged().match(/data-rm="/g) ?? []).length, 10)
    await until(() => (page.staged().match(/class="chip ok"/g) ?? []).length === 10, 'ten ready')
  } finally { await h.stop() }
})

test('page: a message with several images shows every thumbnail', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const { dev, page } = await openThread(h)
    const ups = []
    for (const n of ['image.png', 'image.png', 'image.png']) ups.push((await upload(h, 'pc', dev, 'dev', PNG, n)).body.blob)
    const sent = await h.call('pc', 'POST', '/v1/send', { to: 'phone/mobile', text: 'three shots', files: ups.map(blob => ({ name: 'image.png', blob })), from_session: 'dev' }, dev.headers)
    assert.equal(sent.status, 200)
    await page.run('tick()')
    await until(() => (page.text().match(/<img class="thumb" alt="image(-\d)?\.png"/g) ?? []).length === 3, 'three thumbnails')
    assert.ok(page.text().includes('alt="image-1.png"') && page.text().includes('alt="image-2.png"'))
  } finally { await h.stop() }
})

test('page: a message is in the outbox once Send is tapped: its chips go away at once, a file added meanwhile is the next message, sent after the first (one request at a time)', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    let release
    const gate = new Promise(r => { release = r })
    const { dev, page } = await openThread(h, { fetchHook: (p, init) => (p === '/v1/send' ? gate.then(() => fetch(h.phoneUrl + p, { ...init, headers: { ...init.headers, 'x-test-node': 'phone' } })) : null) })
    page.els.pick.fire('change', { target: { files: [pdf('first.pdf')], value: '' } })
    await until(() => (page.staged().match(/class="chip ok"/g) ?? []).length === 1 && !page.els.send.disabled, 'first chip ready')
    page.els.input.value = 'one'
    page.els.composer.fire('submit')
    await until(() => page.sends().length === 1, 'send in flight')
    assert.equal(page.els.staged.hidden, true, 'the chip left the composer as soon as the message was stored in the outbox')
    assert.equal(page.els.input.value, '')
    // a second file is added and uploaded while the first send waits: it belongs to the next message
    page.els.pick.fire('change', { target: { files: [pdf('second.pdf', '%PDF second')], value: '' } })
    await until(() => (page.staged().match(/class="chip ok"/g) ?? []).length === 1 && page.uploads().length === 2 && !page.els.send.disabled, 'second chip ready')
    assert.doesNotMatch(page.staged(), /first\.pdf/)
    page.els.input.value = 'two'
    page.els.composer.fire('submit')
    await until(() => page.els.staged.hidden && page.run('outbox.length') === 2, 'second message in the outbox')
    await sleep(60)
    assert.equal(page.sends().length, 1, 'one request at a time: the second message waits for the first')
    release()
    await until(() => page.sends().length === 2 && page.run('outbox.length') === 0, 'both sent')
    const ptr = (await h.call('pc', 'GET', '/v1/pointers?session=dev', undefined, dev.headers)).body.pointers
    assert.equal(ptr.length, 2)
    const names = []
    for (const p of ptr) names.push((await h.call('pc', 'POST', '/v1/read', { session: 'dev', msg_id: p.msg_id, stream: true }, dev.headers)).body.message)
    assert.deepEqual(names.map(m => [m.text, m.files.map(f => f.name)]), [['one', ['first.pdf']], ['two', ['second.pdf']]], 'in order, each with its own file')
  } finally { await h.stop() }
})
