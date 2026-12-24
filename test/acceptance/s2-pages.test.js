// S2.1-S2.6 mesh pages: publish/update via MCP (hub API, allowlisted nodes), public read-only server.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startMesh, startSession, until, tmpDir, rawRequest, b64, nonce, PAGES_HOST, randomUUID, fs, path } from './helpers.js'

async function setup() {
  const m = await startMesh()
  const pc = await startSession({ hubUrls: m.nodeUrl('pc'), session: 'slot1' })
  return { m, pc, async stop() { await pc.close(); await m.stop() } }
}

const get = (m, p, init) => fetch(m.pagesUrl + p, init)

function idBits(id) {
  return /^[0-9a-f]+$/.test(id) ? id.length * 4 : id.length * 6
}

test('S2.1 mesh_publish creates a page with a >=128-bit random URL-safe id; page_id makes a new version', async () => {
  const t = await setup()
  try {
    const v1 = await t.pc.ok('mesh_publish', { html: '<h1>one</h1>', title: 'Report' })
    assert.match(v1.page_id, /^[A-Za-z0-9_-]+$/, 'URL-safe')
    assert.ok(idBits(v1.page_id) >= 128, `page_id too short for 128 bits: ${v1.page_id}`)
    assert.equal(v1.version, 1)
    assert.equal(v1.url, `https://${PAGES_HOST}/p/${v1.page_id}/`)

    const v2 = await t.pc.ok('mesh_publish', { html: '<h1>two</h1>', title: 'Report', page_id: v1.page_id })
    assert.equal(v2.page_id, v1.page_id)
    assert.equal(v2.version, 2)

    const ids = new Set([v1.page_id])
    for (let i = 0; i < 20; i++) ids.add((await t.pc.ok('mesh_publish', { html: `<p>${i}</p>`, title: `t${i}` })).page_id)
    assert.equal(ids.size, 21, 'ids are unique')
    const prefixes = new Set([...ids].map(i => i.slice(0, 6)))
    assert.equal(prefixes.size, 21, 'ids look random, not sequential')

    // a client cannot choose a page id: unknown/forged ids are refused, not created
    const forged = await t.pc.call('mesh_publish', { html: 'x', title: 'x', page_id: 'aaaaaaaaaaaaaaaaaaaaaaaa' })
    assert.equal(forged.isError, true)
    assert.match(forged.text, /404/)
    const trav = await t.pc.call('mesh_publish', { html: 'x', title: 'x', page_id: '../../hub' })
    assert.equal(trav.isError, true)
  } finally { await t.stop() }
})

test('S2.2 /p/<id>/ serves the latest version, /p/<id>/v/<n>/ serves version n, assets under both prefixes', async () => {
  const t = await setup()
  try {
    const v1 = await t.pc.ok('mesh_publish', { html: '<h1>first</h1>', title: 'T', files: [{ name: 'app.js', b64: b64('console.log(1)') }, { name: 'style.css', b64: b64('body{}') }] })
    const id = v1.page_id
    await t.pc.ok('mesh_publish', { html: '<h1>second</h1>', title: 'T', page_id: id, files: [{ name: 'app.js', b64: b64('console.log(2)') }] })

    const latest = await get(t.m, `/p/${id}/`)
    assert.equal(latest.status, 200)
    assert.match(latest.headers.get('content-type'), /^text\/html/)
    assert.equal(await latest.text(), '<h1>second</h1>')
    assert.equal(await (await get(t.m, `/p/${id}/v/1/`)).text(), '<h1>first</h1>')
    assert.equal(await (await get(t.m, `/p/${id}/v/2/`)).text(), '<h1>second</h1>')

    const js = await get(t.m, `/p/${id}/app.js`)
    assert.equal(js.status, 200)
    assert.match(js.headers.get('content-type'), /javascript/)
    assert.equal(await js.text(), 'console.log(2)')
    assert.equal(await (await get(t.m, `/p/${id}/v/1/app.js`)).text(), 'console.log(1)')
    assert.match((await get(t.m, `/p/${id}/v/1/style.css`)).headers.get('content-type'), /^text\/css/)
    assert.equal((await get(t.m, `/p/${id}/style.css`)).status, 404, 'v2 has no style.css')
    assert.equal((await get(t.m, `/p/${id}/v/3/`)).status, 404)

    const head = await get(t.m, `/p/${id}/`, { method: 'HEAD' })
    assert.equal(head.status, 200)
    assert.equal(await head.text(), '')
  } finally { await t.stop() }
})

test('S2.2 unknown ids and every directory-ish path are 404 with no listing', async () => {
  const t = await setup()
  try {
    const { page_id: id } = await t.pc.ok('mesh_publish', { html: '<p>x</p>', title: 'secret title', files: [{ name: 'a.js', b64: b64('1') }] })
    for (const p of ['/', '/p/', '/p', `/p/${'A'.repeat(22)}/`, '/p/unknown/v/1/', `/p/${id}/v/`, `/p/${id}/v/0/`, `/p/${id}/v/-1/`, `/p/${id}/v/abc/`, '/v1/peers', '/v1/pages', '/index.html', '/robots.txt/../p/']) {
      const r = await rawRequest(t.m.pagesUrl, 'GET', p)
      assert.equal(r.status, 404, `${p} -> ${r.status}`)
      assert.ok(!r.body.includes(id), `${p} leaks a page id`)
      assert.ok(!r.body.includes('secret title'), `${p} leaks a title`)
    }
  } finally { await t.stop() }
})

test('S2.3 the public server is read-only: any non-GET/HEAD is 405', async () => {
  const t = await setup()
  try {
    const { page_id: id } = await t.pc.ok('mesh_publish', { html: '<p>x</p>', title: 'x' })
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
      for (const p of [`/p/${id}/`, `/p/${id}/v/1/`, '/', '/v1/publish', '/p/unknown/']) {
        const r = await rawRequest(t.m.pagesUrl, method, p, { body: method === 'OPTIONS' ? undefined : '{"html":"pwned"}', headers: { 'content-type': 'application/json' } })
        assert.equal(r.status, 405, `${method} ${p} -> ${r.status}`)
      }
    }
    assert.equal(await (await get(t.m, `/p/${id}/`)).text(), '<p>x</p>', 'content unchanged')
  } finally { await t.stop() }
})

test('S2.3 publishing requires an allowlisted tailnet node (stranger -> 403)', async () => {
  const t = await setup()
  const eve = await startSession({ hubUrls: t.m.nodeUrl('stranger'), session: 'eve' })
  try {
    const { page_id } = await t.pc.ok('mesh_publish', { html: '<p>orig</p>', title: 'x' })
    const r1 = await eve.call('mesh_publish', { html: '<p>evil</p>', title: 'evil' })
    assert.equal(r1.isError, true); assert.match(r1.text, /403/)
    const r2 = await eve.call('mesh_publish', { html: '<p>evil</p>', title: 'evil', page_id })
    assert.equal(r2.isError, true); assert.match(r2.text, /403/)
    const r3 = await eve.call('mesh_unpublish', { page_id })
    assert.equal(r3.isError, true); assert.match(r3.text, /403/)
    const r4 = await eve.call('mesh_pages', {})
    assert.equal(r4.isError, true); assert.match(r4.text, /403/)
    assert.equal(await (await get(t.m, `/p/${page_id}/`)).text(), '<p>orig</p>')
  } finally { await eve.close(); await t.stop() }
})

test('S2.4 a page can be updated from another session on the same node and from the Mac', async () => {
  const t = await setup()
  const slot2 = await startSession({ hubUrls: t.m.nodeUrl('pc'), session: 'slot2', sessionId: randomUUID() })
  const mac = await startSession({ hubUrls: t.m.nodeUrl('mac'), session: 'macmain' })
  try {
    const v1 = await t.pc.ok('mesh_publish', { html: '<p>slot1</p>', title: 'shared' })
    const v2 = await slot2.ok('mesh_publish', { html: '<p>slot2</p>', title: 'shared', page_id: v1.page_id })
    assert.equal(v2.version, 2)
    const v3 = await mac.ok('mesh_publish', { html: '<p>mac</p>', title: 'shared', page_id: v1.page_id })
    assert.equal(v3.version, 3)
    assert.equal(await (await get(t.m, `/p/${v1.page_id}/`)).text(), '<p>mac</p>')
  } finally { await slot2.close(); await mac.close(); await t.stop() }
})

function parseCsp(h) {
  const out = {}
  for (const part of h.split(';').map(s => s.trim()).filter(Boolean)) {
    const [name, ...vals] = part.split(/\s+/)
    out[name.toLowerCase()] = vals
  }
  return out
}

function assertSecurityHeaders(res, where) {
  const csp = res.headers.get('content-security-policy')
  assert.ok(csp, `${where}: Content-Security-Policy missing`)
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff', where)
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer', where)
  assert.match(res.headers.get('x-robots-tag') ?? '', /noindex/, where)
  const d = parseCsp(csp)
  assert.ok(d['default-src'], `${where}: default-src required`)
  assert.ok(d['form-action'], `${where}: form-action required (it does not fall back to default-src)`)
  for (const v of d['form-action']) assert.ok(["'none'", "'self'"].includes(v), `form-action ${v}`)
  // Every source in every directive is a keyword, nonce/hash, data:/blob:, or an explicit https
  // CDN host. No wildcards / bare schemes that would allow exfiltration to arbitrary hosts.
  for (const [name, vals] of Object.entries(d)) {
    for (const v of vals) {
      if (/^'(self|none|unsafe-inline|unsafe-eval|strict-dynamic|wasm-unsafe-eval|unsafe-hashes|report-sample)'$/.test(v)) continue
      if (/^'(nonce|sha256|sha384|sha512)-/.test(v)) continue
      if (['data:', 'blob:'].includes(v)) continue
      if (name === 'sandbox' || name === 'require-trusted-types-for' || name === 'trusted-types' || name === 'upgrade-insecure-requests') continue
      assert.ok(!v.includes('*'), `${where}: wildcard source ${v} in ${name}`)
      assert.ok(!/^(https?|wss?|ftp):?$/i.test(v), `${where}: bare scheme ${v} in ${name}`)
      assert.match(v, /^https:\/\/[a-z0-9.-]+\.[a-z]{2,}(\/[^\s]*)?$/i, `${where}: unexpected source ${v} in ${name}`)
    }
  }
}

test('S2.5 security headers on pages, versions and assets; CSP blocks third-party exfiltration', async () => {
  const t = await setup()
  try {
    const { page_id: id } = await t.pc.ok('mesh_publish', { html: '<p>x</p>', title: 'x', files: [{ name: 'app.js', b64: b64('1') }] })
    for (const p of [`/p/${id}/`, `/p/${id}/v/1/`, `/p/${id}/app.js`, `/p/${id}/v/1/app.js`]) {
      const r = await get(t.m, p)
      assert.equal(r.status, 200, p)
      assertSecurityHeaders(r, p)
    }
    assertSecurityHeaders(await get(t.m, `/p/${id}/`, { method: 'HEAD' }), 'HEAD')
  } finally { await t.stop() }
})

test('S2.5 path traversal is impossible (raw paths, encodings, backslashes, hostile asset names)', async () => {
  const t = await setup()
  try {
    // A sentinel in the hub's own state (message store) and next to the data dir.
    const SENT = nonce('SENTINEL')
    await t.m.call('pc', 'POST', '/v1/register', { session: 'sink' })
    await t.m.call('mac', 'POST', '/v1/send', { to: 'pc/sink', text: SENT })
    fs.writeFileSync(path.join(path.dirname(t.m.dataDir), `${path.basename(t.m.dataDir)}-secret.txt`), SENT)
    fs.writeFileSync(path.join(t.m.dataDir, 'secret.txt'), SENT)

    const { page_id: id } = await t.pc.ok('mesh_publish', { html: '<p>x</p>', title: 'x' })
    const attempts = [
      `/p/${id}/../../secret.txt`, `/p/${id}/../../../hub.json`, `/p/${id}/%2e%2e/%2e%2e/secret.txt`,
      `/p/${id}/..%2f..%2fsecret.txt`, `/p/${id}/..%2F..%2F..%2Fmessages.jsonl`, `/p/${id}/v/1/..%5c..%5c..%5csecret.txt`,
      `/p/${id}/v/1/%2e%2e%5c%2e%2e%5c%2e%2e%5cmessages.jsonl`, `/p/..%2f..%2fsecret.txt/`, `/p/%2e%2e/`,
      `/p/${id}/%00`, `/p/${id}/secret.txt%00.html`, `/p/${id}/C:%5cWindows%5cwin.ini`, `/p/${id}/%2fetc%2fpasswd`,
      `/p/${id}/....//....//secret.txt`, `/p/${id}/v/..%2f..%2f/`, `/p/${id}/v/1/../../../../messages.jsonl`,
      '/../../secret.txt', '/p/../../messages.jsonl', `//p/${id}/../../secret.txt`,
    ]
    for (const a of attempts) {
      const r = await rawRequest(t.m.pagesUrl, 'GET', a).catch(e => ({ status: 'error', body: String(e) }))
      assert.ok(r.status === 400 || r.status === 404 || r.status === 'error', `${a} -> ${r.status}`)
      assert.ok(!r.body.includes(SENT), `${a} leaked hub data`)
      assert.ok(!/\[(fonts|extensions)\]|root:x:0:0/i.test(r.body), `${a} leaked a system file`)
    }

    // Hostile asset names are refused or confined to the page.
    const pub = await t.pc.call('mesh_publish', { html: '<p>y</p>', title: 'y', files: [{ name: '../../../pwned.txt', b64: b64('PWNED') }, { name: '..\\..\\pwned2.txt', b64: b64('PWNED') }] })
    const other = (await t.pc.ok('mesh_publish', { html: '<p>z</p>', title: 'z' })).page_id
    assert.equal((await get(t.m, `/p/${other}/pwned.txt`)).status, 404)
    const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)])
    const root = path.dirname(t.m.dataDir)
    const found = walk(t.m.dataDir).filter(f => /pwned2?\.txt$/.test(f))
    assert.ok(!fs.existsSync(path.join(root, 'pwned.txt')) && !fs.existsSync(path.join(t.m.dataDir, 'pwned.txt')))
    if (!pub.isError) for (const f of found) assert.ok(f.includes(pub.json.page_id), `asset written outside its page: ${f}`)
    else assert.equal(found.length, 0)
  } finally { await t.stop() }
})

test('S2.6 10 MB per version: 9.5 MB accepted, 10.5 MiB refused (413)', { timeout: 120000 }, async () => {
  const t = await setup()
  try {
    const ok = await t.pc.call('mesh_publish', { html: '<!doctype html>' + 'a'.repeat(9_500_000), title: 'big' })
    assert.equal(ok.isError, false, ok.text.slice(0, 300))
    const tooBig = await t.pc.call('mesh_publish', { html: '<p>x</p>', title: 'too big', files: [{ name: 'blob.bin', b64: Buffer.alloc(10.5 * 1024 * 1024, 1).toString('base64') }] })
    assert.equal(tooBig.isError, true)
    assert.match(tooBig.text, /413|too large/i)
  } finally { await t.stop() }
})

test('S2.6 only the last 20 versions are kept', { timeout: 120000 }, async () => {
  const t = await setup()
  try {
    let id
    for (let n = 1; n <= 22; n++) {
      const r = await t.pc.ok('mesh_publish', { html: `<p>v${n}</p>`, title: 'many', ...(id ? { page_id: id } : {}) })
      id = r.page_id
      assert.equal(r.version, n)
    }
    assert.equal(await (await get(t.m, `/p/${id}/`)).text(), '<p>v22</p>')
    assert.equal(await (await get(t.m, `/p/${id}/v/3/`)).text(), '<p>v3</p>')
    assert.equal((await get(t.m, `/p/${id}/v/2/`)).status, 404)
    assert.equal((await get(t.m, `/p/${id}/v/1/`)).status, 404)
    // version numbers keep counting after pruning
    assert.equal((await t.pc.ok('mesh_publish', { html: '<p>v23</p>', title: 'many', page_id: id })).version, 23)
    assert.equal((await get(t.m, `/p/${id}/v/3/`)).status, 404)
  } finally { await t.stop() }
})

test('S2.6 mesh_pages lists the owner\'s pages; mesh_unpublish deletes a page and all versions', async () => {
  const t = await setup()
  try {
    const a = await t.pc.ok('mesh_publish', { html: '<p>a</p>', title: 'Alpha', files: [{ name: 'x.js', b64: b64('1') }] })
    await t.pc.ok('mesh_publish', { html: '<p>a2</p>', title: 'Alpha', page_id: a.page_id })
    const b = await t.pc.ok('mesh_publish', { html: '<p>b</p>', title: 'Beta' })
    const list = await t.pc.ok('mesh_pages', {})
    assert.ok(Array.isArray(list.pages))
    const pa = list.pages.find(p => p.page_id === a.page_id)
    assert.ok(pa, 'published page listed')
    assert.equal(pa.title, 'Alpha'); assert.equal(pa.version, 2); assert.equal(pa.url, `https://${PAGES_HOST}/p/${a.page_id}/`)
    assert.ok(list.pages.find(p => p.page_id === b.page_id))

    const del = await t.pc.ok('mesh_unpublish', { page_id: a.page_id })
    assert.equal(del.page_id, a.page_id)
    for (const p of [`/p/${a.page_id}/`, `/p/${a.page_id}/v/1/`, `/p/${a.page_id}/v/2/`, `/p/${a.page_id}/x.js`, `/p/${a.page_id}/v/1/x.js`]) {
      assert.equal((await get(t.m, p)).status, 404, p)
    }
    const after = await t.pc.ok('mesh_pages', {})
    assert.ok(!after.pages.some(p => p.page_id === a.page_id))
    assert.ok(after.pages.some(p => p.page_id === b.page_id), 'other pages untouched')
    assert.equal(await (await get(t.m, `/p/${b.page_id}/`)).text(), '<p>b</p>')
    const again = await t.pc.call('mesh_unpublish', { page_id: a.page_id })
    assert.equal(again.isError, true); assert.match(again.text, /404/)
    const revive = await t.pc.call('mesh_publish', { html: 'x', title: 'x', page_id: a.page_id })
    assert.equal(revive.isError, true, 'a deleted id cannot be re-used')
    // nothing of the deleted page remains on disk
    const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? [path.join(d, e.name), ...walk(path.join(d, e.name))] : [path.join(d, e.name)])
    assert.deepEqual(walk(t.m.dataDir).filter(f => f.includes(a.page_id)), [], 'deleted page left files behind')
  } finally { await t.stop() }
})

test('S2 pages survive a hub restart (same data dir)', async () => {
  const dataDir = tmpDir('mesh-acc-pages-')
  const m1 = await startMesh({ dataDir })
  const s1 = await startSession({ hubUrls: m1.nodeUrl('pc'), session: 'p' })
  const { page_id } = await s1.ok('mesh_publish', { html: '<p>persist</p>', title: 'keep' })
  await s1.close(); await m1.stop()
  const m2 = await startMesh({ dataDir })
  try {
    const r = await until(async () => { const x = await fetch(`${m2.pagesUrl}/p/${page_id}/`); return x.status === 200 && x }, 'page after restart', 5000)
    assert.equal(await r.text(), '<p>persist</p>')
  } finally { await m2.stop() }
})
