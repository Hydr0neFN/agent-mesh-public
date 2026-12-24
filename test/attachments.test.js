// Attachments on disk: raw upload, claim by a message, download, caps, quota, expiry, ownership, CSRF.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { startHub, tmpDir } from './helpers.js'

const MiB = 1024 * 1024
const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'read-only' } }
const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(100, 7)])

async function reg(h, node, session, extra = {}) {
  const r = await h.call(node, 'POST', '/v1/register', { session, session_id: `sid-${node}-${session}`, ...extra })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return { ...r.body, headers: hdr(r.body) }
}
const bytes = (n, fill = 0x61) => Buffer.alloc(n, fill)

// POST /v1/upload as `node`/`s`
async function upload(h, node, s, session, data, name = 'file.bin', headers = {}) {
  let res
  try {
    res = await fetch(`${h.url}/v1/upload?session=${session}&name=${encodeURIComponent(name)}`, {
      method: 'POST', headers: { 'x-test-node': node, 'content-type': 'application/octet-stream', ...s.headers, ...headers }, body: data,
    })
  } catch (e) { return { status: 'reset', body: null } }       // the hub answered 413 and hung up before reading it all
  return { status: res.status, body: await res.json().catch(() => null) }
}
const send = (h, node, s, session, to, files, text = 'see file') => h.call(node, 'POST', '/v1/send', { to, text, files, from_session: session }, s.headers)
const read = (h, node, s, session, id, body = {}) => h.call(node, 'POST', '/v1/read', { session, msg_id: id, ...body }, s.headers)
const blob = async (h, node, s, session, id, n = 0) => {
  const res = await fetch(`${h.url}/v1/blob?session=${session}&msg_id=${id}&n=${n}`, { headers: { 'x-test-node': node, ...s.headers } })
  return { status: res.status, headers: res.headers, buf: Buffer.from(await res.arrayBuffer()) }
}
const blobFiles = h => fs.readdirSync(path.join(h.dataDir, 'blobs'))

async function withHub(fn, opts = {}, cfg = null) {
  const h = await startHub({ nodes: NODES, ...opts })
  if (cfg) h.setConfig({ nodes: NODES, ...cfg })
  try { await fn(h) } finally { await h.stop() }
}

test('upload -> send -> read (streamed refs) -> download: bytes identical, safe headers, attachment for non-images, inline for images', async () => {
  await withHub(async h => {
    const a = await reg(h, 'pc', 'a'), b = await reg(h, 'mac', 'b')
    const doc = Buffer.from('%PDF-1.4 fake document <script>alert(1)</script>')
    const up1 = await upload(h, 'pc', a, 'a', doc, 'report.pdf')
    const up2 = await upload(h, 'pc', a, 'a', PNG, 'shot.png')
    assert.equal(up1.status, 200)
    assert.match(up1.body.blob, /^[a-f0-9]{32}$/)
    assert.equal(up1.body.size, doc.length)
    assert.equal(up1.body.type, undefined)
    assert.equal(up2.body.type, 'image/png', 'type comes from the bytes')

    const sent = await send(h, 'pc', a, 'a', 'mac/b', [{ name: 'report.pdf', blob: up1.body.blob }, { name: 'shot.png', blob: up2.body.blob }])
    assert.equal(sent.status, 200, JSON.stringify(sent.body))
    const m = (await read(h, 'mac', b, 'b', sent.body.msg_id, { stream: true })).body.message
    assert.deepEqual(m.files, [{ name: 'report.pdf', size: doc.length }, { name: 'shot.png', size: PNG.length, type: 'image/png' }], 'refs only, no bytes')

    const d0 = await blob(h, 'mac', b, 'b', sent.body.msg_id, 0)
    assert.equal(d0.status, 200)
    assert.ok(d0.buf.equals(doc))
    assert.equal(d0.headers.get('content-type'), 'application/octet-stream')
    assert.match(d0.headers.get('content-disposition'), /^attachment; filename="report.pdf"/)
    assert.equal(d0.headers.get('x-content-type-options'), 'nosniff')
    assert.match(d0.headers.get('content-security-policy'), /sandbox/)
    const d1 = await blob(h, 'mac', b, 'b', sent.body.msg_id, 1)
    assert.equal(d1.headers.get('content-type'), 'image/png')
    assert.match(d1.headers.get('content-disposition'), /^inline/)
    assert.ok(d1.buf.equals(PNG))
    // the message was read (final) but its files are still there, and the sender may fetch them too
    assert.equal((await blob(h, 'pc', a, 'a', sent.body.msg_id, 0)).status, 200)
  })
})

test('a file named like an image but not an image is a plain download; hostile names are sanitized', async () => {
  await withHub(async h => {
    const a = await reg(h, 'pc', 'a'), b = await reg(h, 'mac', 'b')
    const up = await upload(h, 'pc', a, 'a', Buffer.from('<html><script>alert(1)</script></html>'), '..\\..\\x"; evil.png')
    const sent = await send(h, 'pc', a, 'a', 'mac/b', [{ name: '..\\..\\x"; evil.png', blob: up.body.blob }])
    const d = await blob(h, 'mac', b, 'b', sent.body.msg_id, 0)
    assert.equal(d.headers.get('content-type'), 'application/octet-stream')
    assert.match(d.headers.get('content-disposition'), /^attachment; filename="[A-Za-z0-9._-]+"; filename\*=UTF-8''/)
    assert.ok(!/\.\.|\\/.test(d.headers.get('content-disposition')))
  })
})

test('caps: 25 MiB per message by default, boundary exact; text stays at 1 MiB', async () => {
  await withHub(async h => {
    const a = await reg(h, 'pc', 'a'), b = await reg(h, 'mac', 'b')
    const exact = await upload(h, 'pc', a, 'a', bytes(25 * MiB), 'big.bin')
    assert.equal(exact.status, 200)
    const over = await upload(h, 'pc', a, 'a', bytes(25 * MiB + 1), 'bigger.bin')
    assert.ok(over.status === 413 || over.status === 'reset', `got ${over.status}`)
    assert.equal((await send(h, 'pc', a, 'a', 'mac/b', [{ name: 'big.bin', blob: exact.body.blob }])).status, 200)
    // the state files stay small: the 25 MiB are not in the JSON
    assert.ok(fs.statSync(path.join(h.dataDir, 'messages.jsonl')).size < 5000)
    // text is still limited to 1 MiB
    assert.equal((await h.call('pc', 'POST', '/v1/send', { to: 'mac/b', text: 'x'.repeat(MiB + 1) })).status, 413)
    assert.equal((await h.call('pc', 'POST', '/v1/send', { to: 'mac/b', text: 'x'.repeat(MiB) })).status, 200)
    void b
  })
})

test('caps are configurable (max_attachment_mib): one file, several files in total, inline files', async () => {
  await withHub(async h => {
    const a = await reg(h, 'pc', 'a'), b = await reg(h, 'mac', 'b')
    void b
    assert.equal((await upload(h, 'pc', a, 'a', bytes(MiB), 'ok.bin')).status, 200, 'exactly at the cap')
    const over = await upload(h, 'pc', a, 'a', bytes(MiB + 1), 'over.bin')
    assert.ok(over.status === 413 || over.status === 'reset')
    const u1 = await upload(h, 'pc', a, 'a', bytes(600 * 1024), 'one.bin')
    const u2 = await upload(h, 'pc', a, 'a', bytes(600 * 1024), 'two.bin')
    const both = await send(h, 'pc', a, 'a', 'mac/b', [{ name: 'one.bin', blob: u1.body.blob }, { name: 'two.bin', blob: u2.body.blob }])
    assert.equal(both.status, 413, 'the files of one message share the cap')
    assert.equal((await send(h, 'pc', a, 'a', 'mac/b', [{ name: 'one.bin', blob: u1.body.blob }])).status, 200, 'a refused send does not burn the upload')
    // inline base64 keeps the old limit: text + inline files <= 1 MiB (larger files are uploaded)
    const half = bytes(MiB / 2).toString('base64')
    assert.equal((await h.call('pc', 'POST', '/v1/send', { to: 'mac/b', text: 'x', files: [{ name: 'a', b64: half }, { name: 'b', b64: half }] })).status, 413)
    assert.equal((await h.call('pc', 'POST', '/v1/send', { to: 'mac/b', files: [{ name: 'a', b64: half }, { name: 'b', b64: half }] })).status, 200)
  }, {}, { max_attachment_mib: 1 })
})

test('upload needs a length, a JSON-free content type is only allowed here, the token, and no foreign origin', async () => {
  await withHub(async h => {
    const a = await reg(h, 'pc', 'a')
    assert.equal((await upload(h, 'pc', { headers: {} }, 'a', bytes(10))).status, 401, 'no token')
    assert.equal((await upload(h, 'mac', a, 'a', bytes(10))).status, 404, 'another node: it has no session of that name')
    assert.equal((await upload(h, 'pc', a, 'a', Buffer.alloc(0))).status, 400, 'empty')
    assert.equal((await upload(h, 'pc', a, 'a', bytes(10), 'x', { 'content-type': 'text/plain' })).status, 415)
    assert.equal((await upload(h, 'pc', a, 'a', bytes(10), 'x', { 'content-type': 'multipart/form-data; boundary=x' })).status, 415)
    assert.equal((await upload(h, 'pc', a, 'a', bytes(10), 'x', { origin: 'http://evil.example' })).status, 403)
    assert.equal((await upload(h, 'pc', a, 'a', bytes(10), 'x', { 'sec-fetch-site': 'cross-site' })).status, 403)
    assert.equal((await upload(h, 'pc', a, 'a', bytes(10), 'x', { 'sec-fetch-site': 'same-origin' })).status, 200)
    // octet-stream is not accepted for anything else
    const r = await fetch(h.url + '/v1/send', { method: 'POST', headers: { 'x-test-node': 'pc', 'content-type': 'application/octet-stream', ...a.headers }, body: '{}' })
    assert.equal(r.status, 415)
    // chunked bodies (no Content-Length) are refused: the size must be known before anything is written
    const status = await new Promise((resolve, reject) => {
      const u = new URL(h.url)
      const req = http.request({ host: u.hostname, port: u.port, method: 'POST', path: '/v1/upload?session=a&name=c', headers: { 'x-test-node': 'pc', 'content-type': 'application/octet-stream', ...a.headers, 'transfer-encoding': 'chunked' } }, res => { res.resume(); resolve(res.statusCode) })
      req.on('error', reject)
      req.write('abc'); req.end()
    })
    assert.equal(status, 411)
    assert.deepEqual(blobFiles(h).filter(f => f.startsWith('tmp-')), [], 'no temp files left behind')
  })
})

test('ownership: an upload can only be attached by the session that made it, once; downloads only by sender and recipient', async () => {
  await withHub(async h => {
    const a = await reg(h, 'pc', 'a'), a2 = await reg(h, 'pc', 'a2'), b = await reg(h, 'mac', 'b'), c = await reg(h, 'mac', 'c')
    const up = await upload(h, 'pc', a, 'a', bytes(100), 'f.bin')
    const files = [{ name: 'f.bin', blob: up.body.blob }]
    assert.equal((await send(h, 'pc', a2, 'a2', 'mac/b', files)).status, 400, 'another session of the same node')
    assert.equal((await h.call('pc', 'POST', '/v1/send', { to: 'mac/b', text: 'x', files })).status, 400, 'no session token at all')
    assert.equal((await send(h, 'mac', b, 'b', 'pc/a', files)).status, 400, 'another node')
    assert.equal((await send(h, 'pc', a, 'a', 'mac/b', [{ name: 'x', blob: 'f'.repeat(32) }])).status, 400, 'unknown id')
    assert.equal((await send(h, 'pc', a, 'a', 'mac/b', [{ name: 'x', blob: '../../etc/passwd' }])).status, 400)
    assert.equal((await send(h, 'pc', a, 'a', 'mac/b', [{ name: 'x', blob: up.body.blob }, { name: 'y', blob: up.body.blob }])).status, 400, 'twice in one message')
    const ok = await send(h, 'pc', a, 'a', 'mac/b', files)
    assert.equal(ok.status, 200)
    assert.equal((await send(h, 'pc', a, 'a', 'mac/b', files)).status, 400, 'a claimed upload is gone')

    for (const [node, s, session] of [['mac', c, 'c'], ['pc', a2, 'a2']]) assert.equal((await blob(h, node, s, session, ok.body.msg_id)).status, 404, `${session} is not a party`)
    assert.equal((await blob(h, 'mac', b, 'b', ok.body.msg_id, 7)).status, 404)
    assert.equal((await blob(h, 'mac', b, 'b', ok.body.msg_id, '../x')).status, 404)
    assert.equal((await blob(h, 'mac', b, 'b', 'nonexistent')).status, 404)
    assert.equal((await blob(h, 'mac', { headers: {} }, 'b', ok.body.msg_id)).status, 401)
    assert.equal((await blob(h, 'mac', b, 'b', ok.body.msg_id)).status, 200)
    // a reply carries blobs of the replying session
    const upb = await upload(h, 'mac', b, 'b', bytes(50), 'r.bin')
    const rep = await h.call('mac', 'POST', '/v1/reply', { session: 'b', msg_id: ok.body.msg_id, text: 'reply', files: [{ name: 'r.bin', blob: upb.body.blob }] }, b.headers)
    assert.equal(rep.status, 200, JSON.stringify(rep.body))
  })
})

test('expiry: files are deleted from disk with their message; unclaimed uploads and stray files after an hour', async () => {
  let t = 1_800_000_000_000
  await withHub(async h => {
    const a = await reg(h, 'pc', 'a'), b = await reg(h, 'mac', 'b')
    const up = await upload(h, 'pc', a, 'a', bytes(2000), 'f.bin')
    const lost = await upload(h, 'pc', a, 'a', bytes(3000), 'unclaimed.bin')
    const sent = await send(h, 'pc', a, 'a', 'mac/b', [{ name: 'f.bin', blob: up.body.blob }])
    fs.writeFileSync(path.join(h.dataDir, 'blobs', 'a'.repeat(32)), 'stray')
    h.hub.sweep()
    assert.deepEqual(blobFiles(h).sort(), [lost.body.blob, up.body.blob].sort(), 'stray file removed, the rest is wanted')

    t += 2 * 3600_000
    h.hub.sweep()
    assert.deepEqual(blobFiles(h), [up.body.blob], 'the unclaimed upload is dropped after an hour')
    assert.equal((await send(h, 'pc', a, 'a', 'mac/b', [{ name: 'u', blob: lost.body.blob }])).status, 400)

    // read it: the body is dropped (final) but the file stays until the message expires
    assert.equal((await read(h, 'mac', b, 'b', sent.body.msg_id, { stream: true })).status, 200)
    assert.equal((await blob(h, 'mac', b, 'b', sent.body.msg_id)).status, 200)
    assert.equal(blobFiles(h).length, 1)
    t += 8 * 86400_000          // beyond the 7 day TTL
    h.hub.sweep()
    assert.deepEqual(blobFiles(h), [])
    assert.equal((await blob(h, 'mac', b, 'b', sent.body.msg_id)).status, 404)
  }, { now: () => t })
})

test('expiry of a message nobody read also frees its files', async () => {
  let t = 1_800_000_000_000
  await withHub(async h => {
    const a = await reg(h, 'pc', 'a')
    await reg(h, 'mac', 'b')
    const up = await upload(h, 'pc', a, 'a', bytes(2000), 'f.bin')
    await send(h, 'pc', a, 'a', 'mac/b', [{ name: 'f.bin', blob: up.body.blob }])
    t += 8 * 86400_000
    h.hub.sweep()
    assert.deepEqual(blobFiles(h), [])
  }, { now: () => t })
})

test('quota: pending messages keep their files; read ones are evicted oldest first; a full disk answers 507', async () => {
  await withHub(async h => {
    // quota 1 MiB (blob_quota_mib)
    const a = await reg(h, 'pc', 'a'), b = await reg(h, 'mac', 'b')
    const mk = async (name, n) => {
      const up = await upload(h, 'pc', a, 'a', bytes(n), name)
      if (up.status !== 200) return up
      return send(h, 'pc', a, 'a', 'mac/b', [{ name, blob: up.body.blob }])
    }
    const m1 = await mk('one.bin', 400 * 1024)
    const m2 = await mk('two.bin', 400 * 1024)
    assert.equal(m1.status, 200); assert.equal(m2.status, 200)
    const full = await upload(h, 'pc', a, 'a', bytes(400 * 1024), 'three.bin')
    assert.equal(full.status, 507, 'both are still unread: nothing may be evicted')
    assert.equal(full.body.error, 'quota_exceeded')
    assert.deepEqual(blobFiles(h).length, 2)

    // m1 is read first, then m2: m1 is the older final message
    await read(h, 'mac', b, 'b', m1.body.msg_id, { stream: true })
    await new Promise(r => setTimeout(r, 5))
    await read(h, 'mac', b, 'b', m2.body.msg_id, { stream: true })
    const ok = await upload(h, 'pc', a, 'a', bytes(400 * 1024), 'three.bin')
    assert.equal(ok.status, 200, JSON.stringify(ok.body))
    assert.equal((await blob(h, 'mac', b, 'b', m1.body.msg_id)).status, 404, 'the oldest read message lost its file')
    assert.equal((await blob(h, 'mac', b, 'b', m2.body.msg_id)).status, 200, 'the newer one kept it')
    assert.equal(blobFiles(h).length, 2)
    // the message record says so
    const again = await h.call('mac', 'GET', `/v1/status?session=b&msg_id=${m1.body.msg_id}`, undefined, b.headers)
    assert.equal(again.status, 200)
  }, {}, { blob_quota_mib: 1 })
})

test('quota: reservations count while uploading, a failed upload gives them back', async () => {
  await withHub(async h => {
    const a = await reg(h, 'pc', 'a')
    assert.equal((await upload(h, 'pc', a, 'a', bytes(MiB), 'fill.bin')).status, 200)
    assert.equal((await upload(h, 'pc', a, 'a', bytes(10), 'more.bin')).status, 507, 'the unclaimed upload is not evictable')
    h.hub.sweep()
    assert.equal(blobFiles(h).length, 1)
  }, {}, { blob_quota_mib: 1, max_attachment_mib: 1 })
})

test('inline base64 files (older clients) are moved to disk; read without stream still gets base64 up to 1 MiB, then refs marked omitted', async () => {
  await withHub(async h => {
    const a = await reg(h, 'pc', 'a'), b = await reg(h, 'mac', 'b')
    const small = Buffer.from('hello inline')
    const s1 = await h.call('pc', 'POST', '/v1/send', { to: 'mac/b', text: 't', files: [{ name: 'hi.txt', b64: small.toString('base64') }], from_session: 'a' }, a.headers)
    assert.equal(s1.status, 200)
    assert.equal(blobFiles(h).length, 1, 'stored on disk')
    assert.ok(!fs.readFileSync(path.join(h.dataDir, 'messages.jsonl'), 'utf8').includes(small.toString('base64')), 'not in the JSON state')
    const m1 = (await read(h, 'mac', b, 'b', s1.body.msg_id)).body.message
    assert.deepEqual(m1.files, [{ name: 'hi.txt', b64: small.toString('base64') }])

    const up = await upload(h, 'pc', a, 'a', bytes(2 * MiB), 'big.bin')
    const s2 = await send(h, 'pc', a, 'a', 'mac/b', [{ name: 'small.bin', blob: (await upload(h, 'pc', a, 'a', bytes(10), 'small.bin')).body.blob }, { name: 'big.bin', blob: up.body.blob }])
    const m2 = (await read(h, 'mac', b, 'b', s2.body.msg_id)).body.message
    assert.equal(m2.files[0].b64, bytes(10).toString('base64'))
    assert.deepEqual(m2.files[1], { name: 'big.bin', size: 2 * MiB, omitted: true })
  })
})

test('legacy channel inbox: files over the inline budget are references, small ones arrive as base64', async () => {
  await withHub(async h => {
    const a = await reg(h, 'pc', 'a')
    await h.call('mac', 'POST', '/v1/register', { session: 'old' })     // a channel session (no token)
    const up = await upload(h, 'pc', a, 'a', bytes(2 * MiB), 'big.bin')
    await send(h, 'pc', a, 'a', 'mac/old', [{ name: 'big.bin', blob: up.body.blob }], 'hello')
    const inbox = await h.call('mac', 'GET', '/v1/inbox?session=old&wait=0')
    assert.equal(inbox.body.messages[0].text, 'hello')
    assert.deepEqual(inbox.body.messages[0].files, [{ name: 'big.bin', size: 2 * MiB, omitted: true }])
  })
})

test('files survive a hub restart; an old messages.jsonl with inline base64 is migrated to disk', async () => {
  const dataDir = tmpDir()
  let h = await startHub({ nodes: NODES, dataDir })
  const a = await reg(h, 'pc', 'a'), b = await reg(h, 'mac', 'b')
  const data = Buffer.from('persist me')
  const up = await upload(h, 'pc', a, 'a', data, 'p.txt')
  const sent = await send(h, 'pc', a, 'a', 'mac/b', [{ name: 'p.txt', blob: up.body.blob }])
  await h.stop()
  h = await startHub({ nodes: NODES, dataDir })
  try {
    assert.ok((await blob(h, 'mac', b, 'b', sent.body.msg_id)).buf.equals(data))
  } finally { await h.stop() }

  // an older hub kept files inline in messages.jsonl
  const dir2 = tmpDir()
  const t = Date.now()
  const msg = { id: 'old1', from_node: 'pc', from_user: 'u', from_session: '', to_node: 'mac', to_session: 'b', trust: 'auto', text: 'legacy', files: [{ name: 'legacy.txt', b64: Buffer.from('legacy bytes').toString('base64') }], reply_to: '', size: 20, created_at: t, expires_at: t + 86400_000, state: 'queued', notify_count: 0 }
  fs.writeFileSync(path.join(dir2, 'messages.jsonl'), JSON.stringify({ op: 'msg', msg }) + '\n')
  fs.writeFileSync(path.join(dir2, 'sessions.json'), JSON.stringify({ 'mac/b': { node: 'mac', session: 'b', last_seen: t, registered_at: t } }))
  const h2 = await startHub({ nodes: NODES, dataDir: dir2 })
  try {
    const inbox = await fetch(`${h2.url}/v1/inbox?session=b&wait=0`, { headers: { 'x-test-node': 'mac' } })
    const body = await inbox.json()
    assert.equal(Buffer.from(body.messages[0].files[0].b64, 'base64').toString(), 'legacy bytes')
    // the key and the bytes, not the bare letters: a blob id is random hex and may contain "b64"
    const log = fs.readFileSync(path.join(dir2, 'messages.jsonl'), 'utf8')
    assert.ok(!log.includes('"b64"') && !log.includes(msg.files[0].b64), 'compacted without inline bytes')
    assert.equal(fs.readdirSync(path.join(dir2, 'blobs')).length, 1)
  } finally { await h2.stop() }
})

test('phone: attachments show up in the chat history and are fetched with the phone token', async () => {
  await withHub(async h => {
    const a = await reg(h, 'pc', 'a')
    const p = await reg(h, 'phone', 'mobile', { chat: true, poll_wait_s: 0 })
    const up = await upload(h, 'pc', a, 'a', PNG, 'p.png')
    const doc = await upload(h, 'pc', a, 'a', Buffer.from('doc'), 'd.docx')
    const sent = await send(h, 'pc', a, 'a', 'phone/mobile', [{ name: 'p.png', blob: up.body.blob }, { name: 'd.docx', blob: doc.body.blob }], 'look')
    assert.equal(sent.status, 200)
    const th = (await h.call('phone', 'GET', '/v1/chat/thread?session=mobile&peer=pc%2Fa', undefined, p.headers)).body.entries
    assert.deepEqual(th[0].atts, [{ n: 0, name: 'p.png', size: PNG.length, type: 'image/png' }, { n: 1, name: 'd.docx', size: 3 }])
    assert.ok((await blob(h, 'phone', p, 'mobile', sent.body.msg_id, 0)).buf.equals(PNG))

    // the phone sends a photo
    const photo = await upload(h, 'phone', p, 'mobile', PNG, 'photo.jpg')
    const out = await send(h, 'phone', p, 'mobile', 'pc/a', [{ name: 'photo.jpg', blob: photo.body.blob }], '')
    assert.equal(out.status, 200, JSON.stringify(out.body))
    const th2 = (await h.call('phone', 'GET', '/v1/chat/thread?session=mobile&peer=pc%2Fa', undefined, p.headers)).body.entries
    assert.equal(th2.at(-1).atts[0].type, 'image/png')
    assert.equal((await blob(h, 'phone', p, 'mobile', out.body.msg_id, 0)).status, 200)
  })
})

test('config: max_attachment_mib / blob_quota_mib from hub.json, then the environment, then 25 MiB / 2 GiB', async () => {
  const { normalizeConfig } = await import('../hub/meshd.js')
  const d = normalizeConfig({}, {})
  assert.equal(d.max_attachment_bytes, 25 * MiB)
  assert.equal(d.blob_quota_bytes, 2048 * MiB)
  const e = normalizeConfig({}, { MESH_MAX_ATTACHMENT_MIB: '10', MESH_BLOB_QUOTA_MIB: '100' })
  assert.deepEqual([e.max_attachment_bytes, e.blob_quota_bytes], [10 * MiB, 100 * MiB])
  assert.equal(normalizeConfig({ max_attachment_mib: 3 }, { MESH_MAX_ATTACHMENT_MIB: '10' }).max_attachment_bytes, 3 * MiB)
  assert.throws(() => normalizeConfig({ blob_quota_mib: -1 }, {}), /blob_quota_mib/)
})

test('read with peek: true hands the body out without marking it read; a normal read marks it (inline delivery)', async () => {
  await withHub(async h => {
    const a = await reg(h, 'pc', 'a'), b = await reg(h, 'mac', 'b')
    const sent = await send(h, 'pc', a, 'a', 'mac/b', [], 'hello inline')
    assert.equal(sent.status, 200, JSON.stringify(sent.body))
    const id = sent.body.msg_id
    const status = () => h.call('pc', 'GET', `/v1/status?session=a&msg_id=${id}`, undefined, a.headers)
    const p1 = await read(h, 'mac', b, 'b', id, { stream: true, peek: true })
    assert.equal(p1.status, 200)
    assert.equal(p1.body.peeked, true)
    assert.equal(p1.body.message.text, 'hello inline')
    await new Promise(r => setTimeout(r, 100))
    assert.notEqual((await status()).body.state, 'read', 'a peek does not mark read')
    const p2 = await read(h, 'mac', b, 'b', id, { stream: true, peek: true })
    assert.equal(p2.status, 200, 'still readable after a peek')
    const r = await read(h, 'mac', b, 'b', id, { stream: true })
    assert.equal(r.status, 200)
    assert.ok(!('peeked' in r.body))
    await new Promise(r => setTimeout(r, 100))
    assert.equal((await status()).body.state, 'read')
  })
})
