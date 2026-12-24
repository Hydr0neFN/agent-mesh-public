// The local ask cache <MESH_HOME>/asks/<session_id>.json (for hooks and status lines): the unit writer, and the MCP
// tools that keep it current (ask_post adds, ask_withdraw / ask_consume and a non-open ask_get remove, ask_list replaces).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { startHub } from './helpers.js'
import { startSession } from './acceptance/helpers.js'
import { writeAskCache, pruneAskCache, askCachePath } from '../lib/askcache.js'

const read = (home, sid) => JSON.parse(fs.readFileSync(askCachePath(home, sid), 'utf8'))
const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })

test('writeAskCache: atomic file, item fields only, anon ids and bad lists skipped, an empty list is written, never throws', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'askcache-'))
  const items = [
    { ask_id: 'ask_1', question: 'Which\n  branch?  ' + 'x'.repeat(300), status: 'open', from_agent: 'rev', blocking: true, expires_at: 1234, secret: 'x' },
    { ask_id: 'ask_done', question: 'gone', status: 'answered' },
  ]
  assert.equal(writeAskCache(home, 'sid-1', items), true)
  const rec = read(home, 'sid-1')
  assert.equal(rec.session_id, 'sid-1')
  assert.ok(rec.at)
  assert.equal(rec.items.length, 1, 'a non-open ask is not cached')
  assert.deepEqual(Object.keys(rec.items[0]).sort(), ['ask_id', 'blocking', 'expires_at', 'from_agent', 'question', 'status'])
  assert.equal(rec.items[0].status, 'open', 'every cached item is open')
  assert.ok(!rec.items[0].question.includes('\n'), 'one line')
  assert.equal(rec.items[0].question.length, 200, 'the first 200 characters')
  assert.equal(rec.items[0].from_agent, 'rev')
  assert.equal(rec.items[0].blocking, true)
  assert.equal(rec.items[0].expires_at, 1234)
  assert.deepEqual(fs.readdirSync(path.join(home, 'asks')), ['sid-1.json'], 'no tmp left')
  // a bare item fills the defaults
  writeAskCache(home, 'sid-1b', [{ ask_id: 'ask_2' }])
  assert.deepEqual(read(home, 'sid-1b').items, [{ ask_id: 'ask_2', question: '', status: 'open', from_agent: null, blocking: false, expires_at: null }])
  assert.equal(writeAskCache(home, 'sid-2', []), true)
  assert.deepEqual(read(home, 'sid-2').items, [], 'an empty list still writes the file')
  assert.equal(writeAskCache(home, 'anon-xyz', items), false)
  assert.equal(writeAskCache(home, '../evil', items), false)
  assert.equal(writeAskCache(home, 'sid-3', null), false)
  const errs = []
  fs.writeFileSync(path.join(home, 'file'), '')
  assert.equal(writeAskCache(path.join(home, 'file'), 'sid-4', items, { onError: e => errs.push(e) }), false)
  assert.equal(errs.length, 1)
})

test('the MCP ask cache: ask_post lists it, ask_withdraw empties it, ask_get of an answered ask removes it', async () => {
  const h = await startHub({ nodes: { phone: { trust: 'auto' }, pc: { trust: 'ask-human' } } })
  const phone = await h.call('phone', 'POST', '/v1/register', { session: 'mobile', session_id: 'sid-phone-mobile', chat: true, poll_wait_s: 0 })
  assert.equal(phone.status, 200, JSON.stringify(phone.body))
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'askcache-home-'))
  const sid = randomUUID()
  const s = await startSession({ hubUrls: h.url, session: 'dev', home, sessionId: sid })
  try {
    // wait for the startup seed (an empty list when the session has no asks)
    const deadline = Date.now() + 10000
    while (!fs.existsSync(askCachePath(home, sid)) && Date.now() < deadline) await new Promise(r => setTimeout(r, 100))
    assert.deepEqual(read(home, sid).items, [])
    assert.equal(read(home, sid).session_id, sid)

    const a = await s.ok('ask_post', { question: 'Which branch?', dedupe_key: 'c1', options: ['main', 'next'], blocking: true, from_agent: 'rev' })
    let rec = read(home, sid)
    assert.deepEqual(rec.items.map(i => [i.ask_id, i.question, i.status, i.from_agent, i.blocking]), [[a.ask_id, 'Which branch?', 'open', 'rev', true]])
    assert.ok(rec.items[0].expires_at > Date.now())

    const b = await s.ok('ask_post', { question: 'Which tag?', dedupe_key: 'c2', options: ['a', 'b'] })
    assert.deepEqual(read(home, sid).items.map(i => i.ask_id).sort(), [a.ask_id, b.ask_id].sort())

    await s.ok('ask_withdraw', { ask_id: a.ask_id })
    assert.deepEqual(read(home, sid).items.map(i => i.ask_id), [b.ask_id], 'a withdrawn ask leaves the cache')

    // the owner answers b on the phone; ask_get of the answered ask removes it
    const ans = await h.call('phone', 'POST', '/v1/chat/asks/answer', { session: 'mobile', ask_id: b.ask_id, option: 0 }, hdr(phone.body))
    assert.equal(ans.status, 200, JSON.stringify(ans.body))
    assert.equal((await s.ok('ask_get', { ask_id: b.ask_id })).status, 'answered')
    assert.deepEqual(read(home, sid).items, [])

    // ask_list replaces the whole map with the session's own open asks
    const c = await s.ok('ask_post', { question: 'Third?', dedupe_key: 'c3', options: ['x', 'y'] })
    await s.ok('ask_list', { scope: 'session' })
    assert.deepEqual(read(home, sid).items.map(i => i.ask_id), [c.ask_id])
  } finally { await s.close(); await h.stop() }
})

test('askcache files: dir 0700 and file 0600 (POSIX); pruneAskCache removes only stale *.json other than the current one', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'askcache-prune-'))
  assert.equal(writeAskCache(home, 'sid-cur', [{ ask_id: 'ask_1' }]), true)
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.join(home, 'asks')).mode & 0o777, 0o700)
    assert.equal(fs.statSync(askCachePath(home, 'sid-cur')).mode & 0o777, 0o600)
  }
  const dir = path.join(home, 'asks')
  const old = new Date(Date.now() - 8 * 24 * 3600 * 1000)
  const mk = (name, when) => { const f = path.join(dir, name); fs.writeFileSync(f, '{}'); if (when) fs.utimesSync(f, when, when) }
  mk('sid-old.json', old); mk('sid-new.json'); mk('notes.txt', old)
  fs.utimesSync(askCachePath(home, 'sid-cur'), old, old)
  pruneAskCache(home, 'sid-cur')
  assert.deepEqual(fs.readdirSync(dir).sort(), ['notes.txt', 'sid-cur.json', 'sid-new.json'])
  pruneAskCache(path.join(home, 'missing'), 'x')   // never throws
})

test('the MCP ask cache: a phone answer delivered to the session drops the ask without ask_get; ask_list merges and keeps an ask posted meanwhile', async () => {
  const h = await startHub({ nodes: { phone: { trust: 'auto' }, pc: { trust: 'ask-human' } } })
  const phone = await h.call('phone', 'POST', '/v1/register', { session: 'mobile', session_id: 'sid-phone-mobile', chat: true, poll_wait_s: 0 })
  assert.equal(phone.status, 200, JSON.stringify(phone.body))
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'askcache-home-'))
  const sid = randomUUID()
  // inline delivery is what puts the answer's text into the session here; Linux has it off unless MESH_DIRECT=1
  const s = await startSession({ hubUrls: h.url, session: 'dev', home, sessionId: sid, env: { MESH_DIRECT: '1' } })
  try {
    const deadline = Date.now() + 10000
    while (!fs.existsSync(askCachePath(home, sid)) && Date.now() < deadline) await new Promise(r => setTimeout(r, 100))
    const a = await s.ok('ask_post', { question: 'First?', dedupe_key: 'd1', options: ['x', 'y'] })
    const [b] = await Promise.all([s.ok('ask_post', { question: 'Second?', dedupe_key: 'd2', options: ['x', 'y'] }), s.ok('ask_list', { scope: 'project' })])
    await s.ok('ask_list', { scope: 'project' })
    assert.deepEqual(read(home, sid).items.map(i => i.ask_id).sort(), [a.ask_id, b.ask_id].sort(), 'a merged list loses nothing')

    const ans = await h.call('phone', 'POST', '/v1/chat/asks/answer', { session: 'mobile', ask_id: a.ask_id, option: 0 }, hdr(phone.body))
    assert.equal(ans.status, 200, JSON.stringify(ans.body))
    // the answer message reaches the session (inline or mesh_read); no ask_get is called
    const until = Date.now() + 15000
    while (read(home, sid).items.some(i => i.ask_id === a.ask_id) && Date.now() < until) {
      await new Promise(r => setTimeout(r, 200))
    }
    assert.deepEqual(read(home, sid).items.map(i => i.ask_id), [b.ask_id], 'the answered ask left the cache on delivery')
  } finally { await s.close(); await h.stop() }
})
