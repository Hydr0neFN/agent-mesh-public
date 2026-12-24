// The inline reader on its own: a fake hub call, fake attachment saving, no MCP server.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createInlineReader } from '../lib/inline-read.js'

const ID = 'mvin0001'

const makeMessage = (over = {}) => ({
  id: ID, from_node: 'mac', from_session: 'src', trust: 'auto',
  text: 'hello there', created_at: '2026-10-24T00:00:00.000Z', files: [], ...over,
})

// A reader over a small fake hub: peek hands the message out (or not, for an old hub); the commit
// read answers or throws as `onCommitRead` says. Saved paths default to the inbox path of each file.
function makeReader({ message = makeMessage(), peeked = true, savedByIndex = null, onCommitRead, ...maps } = {}) {
  const calls = []
  const call = async (method, p, body) => {
    calls.push({ method, p, body })
    if (p !== '/v1/read') throw new Error(`unexpected call ${method} ${p}`)
    if (body?.peek === true) return { message, ...(peeked ? { peeked: true } : {}) }
    if (onCommitRead) return onCommitRead(body)
    return {}
  }
  const saveAttachments = async (id, files) => {
    if (!Array.isArray(files)) files = []
    const byIndex = savedByIndex ?? files.map((f, i) => `/inbox/${id}/${f.name}`)
    const failed = byIndex
      .map((p, i) => (p ? null : { i, name: files[i]?.name, target: `/inbox/${id}/${files[i]?.name}`, why: 'download failed' }))
      .filter(Boolean)
    return { paths: byIndex.filter(Boolean), byIndex, failed }
  }
  const cache = maps.cache ?? new Map()
  const retryFiles = maps.retryFiles ?? new Map()
  const unannounced = maps.unannounced ?? new Map()
  const buildResult = (m, saved) => ({ msg_id: m.id, text: m.text, files: saved.paths, built: true })
  const reader = createInlineReader({ call, saveAttachments, cache, retryFiles, unannounced, buildResult, max: maps.max })
  return { ...reader, calls, cache, retryFiles, unannounced }
}

const POINTER = { kind: 'message', msg_id: ID, from: 'mac/src', trust: 'auto' }

test('peeked hub: the line carries the body and attachment paths; the cache fills only at commit', async () => {
  const unannounced = new Map([[ID, { kind: 'message', from: 'mac/src' }]])
  const r = makeReader({ message: makeMessage({ files: [{ name: 'shot.png', type: 'image/png' }, { name: 'report.pdf' }] }), unannounced })
  const prep = await r.prepare(POINTER)
  assert.match(prep.line, /hello there/)
  assert.match(prep.line, /\[image1\] \/inbox\/mvin0001\/shot\.png/)
  assert.match(prep.line, /\[file1\] \/inbox\/mvin0001\/report\.pdf/)
  assert.equal(prep.truncated, false)
  assert.equal(r.cache.size, 0, 'nothing cached before the pipe write succeeded')
  assert.ok(unannounced.has(ID))

  await prep.commit()
  assert.equal(r.calls.length, 2)
  assert.deepEqual(r.calls[1], { method: 'POST', p: '/v1/read', body: { msg_id: ID, stream: true } }, 'the commit read has no peek')
  assert.deepEqual(r.cache.get(ID), {
    msg_id: ID, text: 'hello there', built: true,
    files: ['/inbox/mvin0001/shot.png', '/inbox/mvin0001/report.pdf'],
  })
  assert.equal(unannounced.has(ID), false)
  assert.equal(r.retryFiles.size, 0)
})

test('an older hub without peeked: prepare caches and returns null for the pointer form', async () => {
  const unannounced = new Map([[ID, { kind: 'message', from: 'mac/src' }]])
  const r = makeReader({ peeked: false, unannounced })
  assert.equal(await r.prepare(POINTER), null, 'the postman sends the pointer form')
  assert.equal(r.calls.length, 1, 'only the one peek call is made')
  assert.deepEqual(r.calls[0], { method: 'POST', p: '/v1/read', body: { msg_id: ID, stream: true, peek: true } })
  assert.equal(r.cache.size, 1, 'the old hub already marked the message read')
  assert.equal(unannounced.has(ID), false, 'the message is no longer unannounced')
  assert.equal(r.retryFiles.size, 0)
  assert.deepEqual(r.cache.get(ID), { msg_id: ID, text: 'hello there', files: [], built: true })
})

test('a failed download shows in the line and is queued for retry at commit', async () => {
  const r = makeReader({ message: makeMessage({ files: [{ name: 'shot.png', type: 'image/png' }] }), savedByIndex: [undefined] })
  const prep = await r.prepare(POINTER)
  assert.match(prep.line, /\[image1\] \(download failed: shot\.png/)
  assert.equal(r.retryFiles.size, 0)
  await prep.commit()
  assert.equal(r.retryFiles.size, 1)
  const pending = r.retryFiles.get(ID)
  assert.equal(pending.files.length, 1)
  assert.equal(pending.failed[0].i, 0)
})

test('commit treats a 404 as done and rethrows anything else', async () => {
  const gone = Object.assign(new Error('not found'), { status: 404 })
  const okReader = makeReader({ onCommitRead: () => { throw gone } })
  const okPrep = await okReader.prepare(POINTER)
  await assert.doesNotReject(okPrep.commit())
  assert.ok(okReader.cache.has(ID))

  const busy = makeReader({ onCommitRead: () => { throw new Error('transcript busy') } })
  const busyPrep = await busy.prepare(POINTER)
  await assert.rejects(busyPrep.commit(), /transcript busy/)
  assert.equal(busy.cache.has(ID), false, 'a failed commit leaves the message uncached')
})

test('a cached id, another kind or an invalid id prepares nothing; a wrong message id throws', async () => {
  const cache = new Map([[ID, { cached: true }]])
  assert.equal(await makeReader({ cache }).prepare(POINTER), null)
  assert.equal(await makeReader({}).prepare({ kind: 'undelivered', msg_id: ID }), null)
  assert.equal(await makeReader({}).prepare({ kind: 'message', msg_id: 'not a valid id' }), null)

  await assert.rejects(
    makeReader({ message: makeMessage({ id: 'mvin9999' }) }).prepare(POINTER),
    /hub returned a different message/,
  )
})

test('long text is truncated at max', async () => {
  const r = makeReader({ message: makeMessage({ text: 'x'.repeat(2000) }), max: 1000 })
  const prep = await r.prepare(POINTER)
  assert.equal(prep.truncated, true)
  assert.match(prep.line, /truncated/)
})

test('hub client: a fractional timeoutMs does not throw (AbortSignal.timeout needs an integer)', async () => {
  const http = await import('node:http')
  const { createHubClient } = await import('../lib/hubclient.js')
  const srv = http.createServer((q, r) => { r.setHeader('content-type', 'application/json'); r.end('{"ok":true}') })
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  try {
    const hub = createHubClient([`http://127.0.0.1:${srv.address().port}`])
    const out = await hub.call('GET', '/x', undefined, { timeoutMs: 24932.000000000004 })
    assert.equal(out.ok, true)
  } finally { srv.close() }
})
