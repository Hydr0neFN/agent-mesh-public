// Report images (docs/MOBILE.md "Reports"): the optional `images` of POST /v1/reports, the bytes on disk under
// <data dir>/report-images, the metadata in the list, and GET /v1/chat/reports/image. The phone renderer that shows
// ![alt](img:<name>) is another job; here only the store and the route.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { startHub, tmpDir } from './helpers.js'
import {
  createReportStore, parseReport, ReportError, MAX_IMAGE_BYTES, MAX_IMAGES, MAX_IMAGES_TOTAL, MAX_POST_BYTES,
} from '../hub/reports.js'

const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'read-only' } }
const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })
const code = fn => { try { fn() } catch (e) { return e instanceof ReportError ? `${e.status} ${e.code}` : `other ${e.message}` } return 'no error' }

// tiny buffers with the right magic bytes; the store and the route only ever look at those
const pngOf = n => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(n - 8, 0x41)])
const PNG = pngOf(40)
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('jpeg body')])
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x20, 0, 0, 0]), Buffer.from('WEBP'), Buffer.from('webp body')])
const GIF = Buffer.from('GIF89a................')
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>')
const b64 = b => b.toString('base64')
const img = (name, buf) => ({ name, data: b64(buf) })

const fields = (o = {}) => parseReport({ title: 'Morning report', body: 'All green. ![shot](img:shot.png)', ...o })
const who = { node: 'pc', session: 'dev', label: 'dev' }

function mkStore(o = {}) {
  const dir = tmpDir('mesh-report-images-')
  const imagesDir = path.join(dir, 'images')
  const clock = { t: Date.UTC(2026, 9, 24, 8, 0, 0) }
  return { dir, imagesDir, clock, store: createReportStore({ file: path.join(dir, 'reports.jsonl'), now: () => clock.t, imagesDir, ...o }) }
}

// ---- parseReport ----

test('parseReport: png, jpeg and webp are accepted by their bytes; absent/null/[] are no images', () => {
  assert.deepEqual(fields().images, [])
  assert.deepEqual(fields({ images: null }).images, [])
  assert.deepEqual(fields({ images: [] }).images, [])
  const f = fields({ images: [img('shot.png', PNG), img('photo.jpg', JPEG), img('plot.webp', WEBP)] })
  assert.deepEqual(f.images.map(i => [i.name, i.type, i.size]), [
    ['shot.png', 'image/png', PNG.length], ['photo.jpg', 'image/jpeg', JPEG.length], ['plot.webp', 'image/webp', WEBP.length],
  ])
  assert.deepEqual(f.images[0].buf, PNG)
  // the name and extension mean nothing: the bytes decide the type
  assert.equal(fields({ images: [img('a.jpg', PNG)] }).images[0].type, 'image/png')
  assert.equal(fields({ images: [img('a.png', JPEG)] }).images[0].type, 'image/jpeg')
})

test('parseReport: GIF, SVG (even named .png), plain text and other bytes are bad_images; no SVG ever', () => {
  for (const [name, buf] of [['a.gif', GIF], ['x.png', SVG], ['note.png', Buffer.from('just text')], ['empty.png', Buffer.alloc(0)]]) {
    assert.equal(code(() => fields({ images: [img(name, buf)] })), '400 bad_images', name)
  }
  for (const data of ['not base64!', '', `data:image/png;base64,${b64(PNG)}`]) {
    assert.equal(code(() => fields({ images: [{ name: 'a.png', data }] })), '400 bad_images', data.slice(0, 20))
  }
})

test('parseReport: image names, uniqueness (case-insensitive) and the array shape', () => {
  for (const name of ['../x', 'a b', '', 'x'.repeat(61), '.hidden', '-lead.png']) {
    assert.equal(code(() => fields({ images: [img(name, PNG)] })), '400 bad_images', JSON.stringify(name))
  }
  assert.equal(fields({ images: [img('x'.repeat(60), PNG)] }).images[0].name.length, 60)
  assert.equal(fields({ images: [img('A.png', PNG), img('b.png', PNG)] }).images.length, 2)
  assert.equal(code(() => fields({ images: [img('A.png', PNG), img('a.png', PNG)] })), '400 bad_images', 'duplicate differing only in case')
  for (const images of [{}, 'x', 5, [null], [{}], [{ name: 'a.png' }]]) {
    assert.equal(code(() => fields({ images })), '400 bad_images', JSON.stringify(images))
  }
  assert.equal(code(() => fields({ images: Array.from({ length: MAX_IMAGES + 1 }, (_, i) => img(`a${i}.png`, PNG)) })), '400 bad_images', '11 images')
  assert.equal(fields({ images: Array.from({ length: MAX_IMAGES }, (_, i) => img(`a${i}.png`, PNG)) }).images.length, MAX_IMAGES)
})

test('parseReport: 1.5 MB per image and 6 MB in all, checked from the base64 length', () => {
  assert.equal(MAX_POST_BYTES, 12 * 1024 * 1024)
  assert.equal(fields({ images: [img('big.png', pngOf(MAX_IMAGE_BYTES))] }).images[0].size, MAX_IMAGE_BYTES, 'exactly 1.5 MB is fine')
  assert.equal(code(() => fields({ images: [img('big.png', pngOf(MAX_IMAGE_BYTES + 1))] })), '400 bad_images', '1.5 MB + 1')
  const each = 1_310_720     // 1.25 MB; five of them are over 6 MB but each is under 1.5 MB
  assert.equal(code(() => fields({ images: Array.from({ length: 5 }, (_, i) => img(`a${i}.png`, pngOf(each))) })), '400 bad_images', 'over 6 MB in all')
  assert.equal(fields({ images: Array.from({ length: 4 }, (_, i) => img(`a${i}.png`, pngOf(each))) }).images.length, 4, '5 MB fits')
  assert.equal(MAX_IMAGES_TOTAL, 6291456)
})

// ---- store ----

test('store: the bytes go under imagesDir/<report>/<index>; meta lists images only when present', () => {
  const { store, imagesDir } = mkStore()
  const plain = store.post(who, fields({ title: 'Plain' }))
  assert.equal('images' in store.meta(plain.report), false, 'no images key on a report without images')
  const r = store.post(who, fields({ title: 'With images', images: [img('shot.png', PNG), img('photo.jpg', JPEG)] }))
  const id = r.report.report_id
  assert.deepEqual(fs.readFileSync(path.join(imagesDir, id, '0')), PNG)
  assert.deepEqual(fs.readFileSync(path.join(imagesDir, id, '1')), JPEG)
  assert.deepEqual(store.meta(r.report).images, [
    { name: 'shot.png', type: 'image/png', size: PNG.length }, { name: 'photo.jpg', type: 'image/jpeg', size: JPEG.length },
  ])
  assert.deepEqual(store.get(id).images.map(i => i.name), ['shot.png', 'photo.jpg'], 'the record keeps metadata only')
  assert.deepEqual(store.imageFile(id, 'shot.png'), { file: path.join(imagesDir, id, '0'), type: 'image/png', size: PNG.length, name: 'shot.png' })
  assert.equal(store.imageFile(id, 'SHOT.PNG'), null, 'the name is exact')
  assert.equal(store.imageFile(id, 'nope.png'), null)
  assert.equal(store.imageFile('rep_nope00000000', 'shot.png'), null)
})

test('store: delete removes the report and its directory', () => {
  const { store, imagesDir } = mkStore()
  const id = store.post(who, fields({ images: [img('shot.png', PNG)] })).report.report_id
  assert.equal(fs.existsSync(path.join(imagesDir, id)), true)
  store.delete(id)
  assert.equal(fs.existsSync(path.join(imagesDir, id)), false)
  assert.equal(store.get(id), null)
})

test('store: expiry (sweep with the store clock) removes the directory too', () => {
  const { store, imagesDir, clock } = mkStore({ maxAgeMs: 60_000 })
  const id = store.post(who, fields({ images: [img('shot.png', PNG)] })).report.report_id
  assert.equal(store.sweep(clock.t + 1000), 0)
  clock.t += 61_000
  assert.equal(store.sweep(), 1)
  assert.equal(fs.existsSync(path.join(imagesDir, id)), false)
})

test('store: at start an image directory with no record is removed and the byte total is rebuilt', () => {
  const { store, imagesDir, dir, clock } = mkStore()
  const kept = store.post(who, fields({ images: [img('shot.png', PNG)] })).report.report_id
  const orphan = path.join(imagesDir, 'rep_orphan00000000')
  fs.mkdirSync(orphan, { recursive: true })
  fs.writeFileSync(path.join(orphan, '0'), PNG)
  const again = createReportStore({ file: path.join(dir, 'reports.jsonl'), now: () => clock.t, imagesDir })
  assert.equal(fs.existsSync(orphan), false)
  assert.equal(fs.existsSync(path.join(imagesDir, kept)), true)
  assert.deepEqual(again.imageFile(kept, 'shot.png').size, PNG.length)
})

test('store: an existing dedupe hit stores nothing (the first report keeps its images)', () => {
  const { store, imagesDir } = mkStore()
  const a = store.post(who, fields({ title: 'Same', dedupe_key: 'k', images: [img('a.png', PNG)] }))
  const b = store.post(who, fields({ title: 'Same', dedupe_key: 'k', images: [img('b.png', JPEG)] }))
  assert.deepEqual([b.existing, b.report.report_id], [true, a.report.report_id])
  assert.deepEqual(fs.readdirSync(imagesDir), [a.report.report_id])
  assert.deepEqual(fs.readFileSync(path.join(imagesDir, a.report.report_id, '0')), PNG)
  assert.deepEqual(store.meta(store.get(a.report.report_id)).images.map(i => i.name), ['a.png'])
})

test('store: the 256 MB cap is 413 images_full, writes nothing and does not charge the rate budget', () => {
  const { store, imagesDir } = mkStore({ maxImageStoreBytes: 1 })
  for (let i = 0; i < 30; i++) assert.equal(code(() => store.post(who, fields({ title: `I${i}`, images: [img('a.png', PNG)] }))), '413 images_full', `${i}`)
  assert.equal(fs.existsSync(imagesDir) ? fs.readdirSync(imagesDir).length : 0, 0, 'nothing was written')
  // 30 refusals and a plain report still goes through: only a stored report takes a rate slot
  assert.ok(store.post(who, fields({ title: 'Plain' })).report.report_id)
})

test('store: without an imagesDir a report with images is 400 bad_images', () => {
  const store = createReportStore({ now: () => 1 })
  assert.equal(code(() => store.post(who, fields({ images: [img('a.png', PNG)] }))), '400 bad_images')
})

// ---- the hub ----

async function withHub(fn, opts = {}) {
  const h = await startHub({ nodes: NODES, ...opts })
  try { await fn(h) } finally { await h.stop() }
}
async function reg(h, node, session, extra = {}) {
  const r = await h.call(node, 'POST', '/v1/register', { session, session_id: `sid-${node}-${session}`, ...extra })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return { ...r.body, headers: hdr(r.body) }
}
const imageUrl = (id, name) => `/v1/chat/reports/image?session=mobile&report_id=${id}&name=${encodeURIComponent(name)}`

test('hub: a session posts a PNG, the phone lists it, and the image route serves the exact bytes with safe headers', async () => {
  await withHub(async h => {
    const dev = await reg(h, 'pc', 'dev')
    const p = await reg(h, 'phone', 'mobile', { chat: true, poll_wait_s: 0 })
    const posts = await h.call('pc', 'POST', '/v1/reports', {
      session: 'dev', title: 'Nightly', body: '![shot](img:shot.png)', images: [img('shot.png', PNG)],
    }, dev.headers)
    assert.equal(posts.status, 200, JSON.stringify(posts.body))
    const id = posts.body.report_id

    const meta = (await h.call('phone', 'GET', '/v1/chat/reports/get?session=mobile&report_id=' + id, undefined, p.headers)).body.report
    assert.deepEqual(meta.images, [{ name: 'shot.png', type: 'image/png', size: PNG.length }])
    assert.equal(meta.body, '![shot](img:shot.png)')
    assert.deepEqual((await h.call('phone', 'GET', '/v1/chat/reports?session=mobile', undefined, p.headers)).body.reports[0].images, meta.images)

    const res = await fetch(`${h.phoneUrl}${imageUrl(id, 'shot.png')}`, { headers: p.headers })
    assert.equal(res.status, 200)
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), PNG)
    assert.equal(res.headers.get('content-type'), 'image/png')
    assert.equal(res.headers.get('content-length'), String(PNG.length))
    assert.equal(res.headers.get('content-disposition'), 'inline; filename="shot.png"')
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(res.headers.get('cache-control'), 'private, no-store')
    assert.equal(res.headers.get('content-security-policy'), "default-src 'none'; sandbox")

    assert.equal((await h.call('phone', 'GET', imageUrl(id, 'shot.png'))).status, 401, 'no token')
    assert.equal((await h.call('phone', 'GET', imageUrl(id, 'shot.png'), undefined, { 'x-mesh-token': 'nope', 'x-mesh-session-id': p.session_id })).status, 401, 'wrong token')
    assert.equal((await h.call('phone', 'GET', imageUrl(id, 'nope.png'), undefined, p.headers)).status, 404, 'unknown name')
    assert.equal((await h.call('phone', 'GET', imageUrl(id, '../shot.png'), undefined, p.headers)).status, 400, 'bad name')
    assert.equal((await h.call('phone', 'GET', imageUrl('rep_nope00000000', 'shot.png'), undefined, p.headers)).status, 404, 'unknown report')

    assert.equal((await h.call('phone', 'POST', '/v1/chat/reports/delete', { session: 'mobile', report_id: id }, p.headers)).status, 200)
    assert.equal((await h.call('phone', 'GET', imageUrl(id, 'shot.png'), undefined, p.headers)).status, 404, 'the report is gone')
    assert.equal(fs.existsSync(path.join(h.dataDir, 'report-images', id)), false, 'the bytes are gone from disk')
  })
})

test('hub: SVG, GIF, oversize and too many images are 400; a body over 12 MB is 413', async () => {
  await withHub(async h => {
    const dev = await reg(h, 'pc', 'dev')
    const bad = [
      ['svg', [{ name: 'x.png', data: b64(SVG) }]],
      ['gif', [{ name: 'x.gif', data: b64(GIF) }]],
      ['oversize', [{ name: 'big.png', data: b64(pngOf(MAX_IMAGE_BYTES + 1)) }]],
      ['11 images', Array.from({ length: MAX_IMAGES + 1 }, (_, i) => img(`a${i}.png`, PNG))],
    ]
    for (const [label, images] of bad) {
      const r = await h.call('pc', 'POST', '/v1/reports', { session: 'dev', title: label, body: 'x', images }, dev.headers)
      assert.deepEqual([r.status, r.body.error], [400, 'bad_images'], label)
    }
    // the hub answers 413 from the declared length and hangs up before reading it all; the client may see the reset instead
    let big
    try { big = await h.call('pc', 'POST', '/v1/reports', { session: 'dev', title: 'Big', body: 'x'.repeat(12 * 1024 * 1024) }, dev.headers) } catch { big = { status: 'reset', body: null } }
    assert.ok(big.status === 413 || big.status === 'reset', `got ${big.status}`)
    if (big.status === 413) assert.equal(big.body.error, 'too_large')
    assert.equal((await h.call('phone', 'GET', '/v1/chat/reports?session=mobile', undefined, (await reg(h, 'phone', 'mobile', { chat: true, poll_wait_s: 0 })).headers)).body.reports.length, 0)
  })
})

test('parseReport: unpadded base64 cannot slip 1-2 bytes over the per-image limit', () => {
  // 1572866 decoded bytes = 4k+3 base64 characters without padding, which b64DecodedLength under-counts by 2
  const buf = pngOf(MAX_IMAGE_BYTES + 2)
  const data = b64(buf).replace(/=+$/, '')
  assert.equal(code(() => fields({ images: [{ name: 'a.png', data }] })), '400 bad_images')
  assert.equal(fields({ images: [img('a.png', pngOf(MAX_IMAGE_BYTES))] }).images.length, 1)
})
