// Report images on the client side: loadReportImages (lib/client.js), `mesh report --image` and the MCP tool report_post.
// The hub side is test/report-images.test.js; the processes are driven as in test/reports-cli.test.js.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startMesh, startSession, run, tmpDir, MESH_CLI, fs, path } from './acceptance/helpers.js'
import { loadReportImages, MAX_REPORT_IMAGES, MAX_REPORT_IMAGE_BYTES, MAX_REPORT_IMAGES_TOTAL } from '../lib/client.js'

// tiny buffers with the right magic bytes; only those are ever looked at
const pngOf = n => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(Math.max(0, n - 8), 0x41)])
const PNG = pngOf(40)
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('jpeg body')])
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x20, 0, 0, 0]), Buffer.from('WEBP'), Buffer.from('webp body')])
const GIF = Buffer.from('GIF89a................')
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>')

// write `buf` as <dir>/<name>; -> the path
const file = (dir, name, buf) => { const p = path.join(dir, name); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, buf); return p }
const err = fn => { try { fn() } catch (e) { return e.message } return null }
const stored = m => {
  const f = path.join(m.dataDir, 'reports.jsonl')
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(o => o.op === 'report').map(o => o.report) : []
}
const cli = (m, args, o = {}) => run([MESH_CLI, 'report', ...args], { env: { MESH_HUB_URL: m.nodeUrl('mac') }, ...o })

// ---- loadReportImages ----

test('loadReportImages: PNG, JPEG and WebP pass, named from the file; data is the file in base64', () => {
  const dir = tmpDir('mesh-report-images-unit-')
  const png = file(dir, 'chart.png', PNG), jpg = file(dir, 'photo.jpg', JPEG), webp = file(dir, 'plot.webp', WEBP)
  const out = loadReportImages([{ path: png }, { path: jpg }, { path: webp }])
  assert.deepEqual(out.map(i => i.name), ['chart.png', 'photo.jpg', 'plot.webp'])
  assert.deepEqual(Buffer.from(out[0].data, 'base64'), PNG)
  assert.deepEqual(Buffer.from(out[1].data, 'base64'), JPEG)
  assert.deepEqual(Buffer.from(out[2].data, 'base64'), WEBP)
  assert.deepEqual(loadReportImages([]), [])
  assert.equal(out[0].data, PNG.toString('base64'), 'plain base64, no data: prefix')
})

test('loadReportImages: derived names are sanitized and made unique case-insensitively', () => {
  const dir = tmpDir('mesh-report-images-unit-')
  const odd = file(dir, 'my chart (1).png', PNG)
  assert.equal(loadReportImages([{ path: odd }])[0].name, 'my_chart__1_.png')
  const a = file(path.join(dir, 'a'), 'x.png', PNG), b = file(path.join(dir, 'b'), 'X.png', PNG)
  assert.deepEqual(loadReportImages([{ path: a }, { path: b }]).map(i => i.name), ['x.png', 'X-2.png'])
  const c = file(path.join(dir, 'c'), 'x.png', PNG)
  assert.deepEqual(loadReportImages([{ path: a }, { path: b }, { path: c }]).map(i => i.name), ['x.png', 'X-2.png', 'x-3.png'])
  const weird = file(dir, '!!!', PNG)
  assert.equal(loadReportImages([{ path: weird }])[0].name, 'image', 'nothing valid left')
  const long = loadReportImages([{ path: odd, name: 'n' }])[0].name
  assert.equal(long, 'n', 'an explicit name wins')
})

test('loadReportImages: an explicit name must be a valid image name', () => {
  const dir = tmpDir('mesh-report-images-unit-')
  const png = file(dir, 'chart.png', PNG)
  assert.equal(loadReportImages([{ path: png, name: 'shot.png' }])[0].name, 'shot.png')
  for (const name of ['../x', 'a b', '', 'x'.repeat(61), '.hidden', '-lead.png']) {
    assert.match(err(() => loadReportImages([{ path: png, name }])), /image name/, JSON.stringify(name))
  }
  assert.equal(loadReportImages([{ path: png, name: 'x'.repeat(60) }])[0].name, 'x'.repeat(60))
})

test('loadReportImages: GIF, SVG, text and an empty file are refused, whatever the extension', () => {
  const dir = tmpDir('mesh-report-images-unit-')
  const cases = [['a.png', GIF], ['b.png', SVG], ['c.png', Buffer.from('just text')], ['d.png', Buffer.alloc(0)]]
  for (const [name, buf] of cases) {
    const p = file(dir, name, buf)
    assert.equal(err(() => loadReportImages([{ path: p }])), `${p}: not a PNG, JPEG or WebP image`, name)
  }
})

test('loadReportImages: a missing file, a directory and a file over 1.5 MB are refused with the path in the message', () => {
  const dir = tmpDir('mesh-report-images-unit-')
  const missing = path.join(dir, 'nope.png')
  assert.match(err(() => loadReportImages([{ path: missing }])), /no such file/)
  assert.ok(err(() => loadReportImages([{ path: missing }])).includes(missing))
  assert.match(err(() => loadReportImages([{ path: dir }])), /not a regular file/)
  const big = file(dir, 'big.png', pngOf(MAX_REPORT_IMAGE_BYTES + 1))
  assert.equal(err(() => loadReportImages([{ path: big }])), `${big}: larger than ${MAX_REPORT_IMAGE_BYTES} bytes`)
  assert.equal(loadReportImages([{ path: file(dir, 'exact.png', pngOf(MAX_REPORT_IMAGE_BYTES)) }]).length, 1, 'exactly 1.5 MB is fine')
})

test('loadReportImages: at most 10 images and 6 MB in all', () => {
  assert.equal(MAX_REPORT_IMAGES, 10)
  assert.equal(MAX_REPORT_IMAGES_TOTAL, 6291456)
  const dir = tmpDir('mesh-report-images-unit-')
  const paths = Array.from({ length: MAX_REPORT_IMAGES + 1 }, (_, i) => file(dir, `i${i}.png`, PNG))
  assert.match(err(() => loadReportImages(paths.map(p => ({ path: p })))), /at most 10 images/)
  assert.equal(loadReportImages(paths.slice(0, MAX_REPORT_IMAGES).map(p => ({ path: p }))).length, MAX_REPORT_IMAGES)
  // 1.25 MB each: five are over 6 MB together but each is under 1.5 MB
  const each = 1_310_720
  const many = Array.from({ length: 5 }, (_, i) => file(dir, `t${i}.png`, pngOf(each)))
  assert.match(err(() => loadReportImages(many.map(p => ({ path: p })))), /limit is 6291456/)
  assert.equal(loadReportImages(many.slice(0, 4).map(p => ({ path: p }))).length, 4, '5 MB fits')
})

// ---- CLI ----

test('CLI: --image attaches a PNG; the report lists it and the bytes are on disk', async () => {
  const m = await startMesh({ pages: false })
  try {
    const dir = tmpDir('mesh-report-images-cli-')
    const png = file(dir, 'chart.png', PNG)
    const r = await cli(m, ['--title', 'With chart', '--body', '![c](img:chart.png)', '--image', png])
    assert.equal(r.code, 0, r.stderr)
    const [rec] = stored(m)
    assert.match(r.stdout, new RegExp(`report ${rec.report_id}`))
    assert.deepEqual(rec.images, [{ name: 'chart.png', type: 'image/png', size: PNG.length }])
    assert.equal(rec.body, '![c](img:chart.png)')
    assert.deepEqual(fs.readFileSync(path.join(m.dataDir, 'report-images', rec.report_id, '0')), PNG)
  } finally { await m.stop() }
})

test('CLI: two --image flags and the --image=<file> form', async () => {
  const m = await startMesh({ pages: false })
  try {
    const dir = tmpDir('mesh-report-images-cli-')
    const jpg = file(dir, 'photo.jpg', JPEG), webp = file(dir, 'plot.webp', WEBP), png = file(dir, 'chart.png', PNG)
    const two = await cli(m, ['--title', 'Two', '--body', 'x', '--image', jpg, '--image', webp])
    assert.equal(two.code, 0, two.stderr)
    const eq = await cli(m, ['--title', 'Equals', '--body', 'x', `--image=${png}`])
    assert.equal(eq.code, 0, eq.stderr)
    const by = Object.fromEntries(stored(m).map(r => [r.title, r]))
    assert.deepEqual(by.Two.images, [
      { name: 'photo.jpg', type: 'image/jpeg', size: JPEG.length },
      { name: 'plot.webp', type: 'image/webp', size: WEBP.length },
    ])
    assert.deepEqual(by.Equals.images, [{ name: 'chart.png', type: 'image/png', size: PNG.length }])
    assert.deepEqual(fs.readFileSync(path.join(m.dataDir, 'report-images', by.Two.report_id, '1')), WEBP)
  } finally { await m.stop() }
})

test('CLI: a GIF is exit 1 with the message and nothing posted; --image without a value is a usage error', async () => {
  const m = await startMesh({ pages: false })
  try {
    const dir = tmpDir('mesh-report-images-cli-')
    const gif = file(dir, 'anim.gif', GIF)
    const bad = await cli(m, ['--title', 'Gif', '--body', 'x', '--image', gif])
    assert.equal(bad.code, 1)
    assert.match(bad.stderr, /anim\.gif: not a PNG, JPEG or WebP image/)
    for (const args of [['--title', 'T', '--body', 'x', '--image'], ['--title', 'T', '--body', 'x', '--image', '--kind', 'final'], ['--title', 'T', '--body', 'x', '--image=']]) {
      const r = await cli(m, args)
      assert.equal(r.code, 2, `${args.join(' ')}: ${r.stderr}`)
      assert.match(r.stderr, /--image needs a file/)
      assert.match(r.stderr, /usage:/)
    }
    assert.equal(stored(m).length, 0)
  } finally { await m.stop() }
})

// ---- MCP ----

test('MCP: report_post takes images [{path}], stores the bytes and lists the image', async () => {
  const m = await startMesh({ pages: false })
  const s = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'dev' })
  try {
    const { tools } = await s.client.listTools()
    const t = tools.find(x => x.name === 'report_post')
    assert.ok(t.inputSchema.properties.images, 'images is in the schema')
    assert.equal(t.inputSchema.properties.images.type, 'array')
    assert.match(t.inputSchema.properties.images.description, /img:/)
    assert.match(t.description, /img:name/)
    assert.match(t.description, /html only when the owner asks for a visual layout/i, 'the existing wording stays')

    const dir = tmpDir('mesh-report-images-mcp-')
    const png = file(dir, 'chart.png', PNG)
    const j = await s.ok('report_post', { title: 'With chart', body: '![c](img:chart.png)', images: [{ path: png }] })
    assert.match(j.report_id, /^rep_[a-z0-9]+$/)
    const rec = stored(m).find(r => r.report_id === j.report_id)
    assert.deepEqual(rec.images, [{ name: 'chart.png', type: 'image/png', size: PNG.length }])
    assert.deepEqual(fs.readFileSync(path.join(m.dataDir, 'report-images', j.report_id, '0')), PNG)

    const gif = file(dir, 'anim.gif', GIF)
    const bad = await s.call('report_post', { title: 'Bad', body: 'x', images: [{ path: gif }] })
    assert.equal(bad.isError, true)
    assert.match(bad.text, /not a PNG, JPEG or WebP image/)
    assert.equal(stored(m).length, 1, 'no report from the bad image')
    const shape = await s.call('report_post', { title: 'Bad', body: 'x', images: ['chart.png'] })
    assert.equal(shape.isError, true)
  } finally { await s.close(); await m.stop() }
})

test('loadReportImages: a non-ASCII file name keeps its extension; an explicit duplicate name is an error, not a rename', () => {
  const dir = tmpDir('mesh-report-images-unit-')
  const a = file(dir, 'a/图表.png', PNG), b = file(dir, 'b/图片.png', PNG)
  assert.deepEqual(loadReportImages([{ path: a }, { path: b }]).map(i => i.name), ['image.png', 'image-2.png'])
  assert.match(err(() => loadReportImages([{ path: a, name: 'z.png' }, { path: b, name: 'Z.png' }])), /duplicate image name/)
})
