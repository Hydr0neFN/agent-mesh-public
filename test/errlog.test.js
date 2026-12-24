// One log line and one daily count for every answer >= 400, and the page's own JS errors (hub/errlog.js).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { startHub, tmpDir, DEFAULT_NODES } from './helpers.js'
import { createErrorLog, pageErrorLine } from '../hub/errlog.js'

const NODES = { ...DEFAULT_NODES, phone: { trust: 'auto' } }
const DAY = Date.parse('2026-12-23T10:00:00Z')

async function hubWithLog() {
  const lines = []
  const dataDir = tmpDir()
  const h = await startHub({ nodes: NODES, dataDir, now: () => DAY, hubOptions: { logger: (tag, msg) => lines.push(msg) } })
  const counts = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'errors', '2026-12-23.json'), 'utf8'))
  return { h, lines, counts, http: () => lines.filter(l => l.startsWith('http ')) }
}
const post = (url, body) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body })
// straight to the remote listener, as a browser without a session cookie
const noCookie = (h, body) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port: h.hub.remoteServer.address().port, method: 'POST', path: '/v1/chat/pageerror', headers: { host: 'phone.test', origin: 'https://phone.test', 'content-type': 'application/json' } }, res => { res.resume(); resolve(res.statusCode) })
  req.on('error', reject)
  req.end(body)
})

test('the counts are written at most every 30 s and on close, and day files older than 30 days go', t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const dir = tmpDir()
  for (const f of ['2026-11-22.json', '2026-11-23.json', 'notes.txt']) fs.writeFileSync(path.join(dir, f), '{}')
  let clock = DAY
  const record = createErrorLog({ dir, now: () => clock, logger: () => {} })
  const read = day => fs.existsSync(path.join(dir, `${day}.json`)) ? JSON.parse(fs.readFileSync(path.join(dir, `${day}.json`), 'utf8')) : null
  assert.deepEqual(fs.readdirSync(dir).sort(), ['2026-11-23.json', 'notes.txt'])
  for (let i = 0; i < 100; i++) record('GET other', 404, 'not_found', 1)
  assert.equal(read('2026-12-23'), null, 'no write per answer')
  t.mock.timers.tick(30_000)
  assert.deepEqual(read('2026-12-23'), { 'GET other 404 not_found': 100 })
  record('GET other', 404, 'not_found', 1)
  clock += 86400_000
  record('GET other', 404, 'not_found', 1)
  assert.deepEqual(read('2026-12-23'), { 'GET other 404 not_found': 101 }, 'the finished day is written when the next one starts')
  t.mock.timers.tick(30_000)
  assert.equal(read('2026-11-23'), null, 'now older than 30 days')
  record('GET other', 404, 'not_found', 1)
  record.close()
  assert.deepEqual(read('2026-12-24'), { 'GET other 404 not_found': 2 }, 'close writes what is left')
})

test('an answer of 400 or more writes one line (route, status, code, ms) and counts it in the day file', async () => {
  const { h, http, counts } = await hubWithLog()
  try {
    assert.equal((await h.call('pc', 'GET', '/v1/peers')).status, 200)
    assert.equal((await h.call('pc', 'POST', '/v1/register', { chat: true, session: 'secret-name' })).status, 403)
    assert.equal((await h.call('pc', 'POST', '/v1/register', { chat: true, session: 'secret-name' })).status, 403)
    assert.equal((await h.call('pc', 'GET', '/v1/secret-name/x?q=owner+words')).status, 404)
    assert.equal((await fetch(h.phoneUrl + '/v1/chat/search?q=z')).status, 400)
    await new Promise(r => setTimeout(r, 50))
    assert.equal(http().length, 4)
    assert.match(http()[0], /^http 403 forbidden POST \/v1\/register \d+ms$/)
    assert.match(http()[2], /^http 404 not_found GET other \d+ms$/)
    assert.match(http()[3], /^http 400 bad_session GET \/v1\/chat\/search \d+ms$/)
    assert.throws(counts, /ENOENT/, 'no file write per answer')
  } finally { await h.stop() }
  assert.deepEqual(counts(), { 'POST /v1/register 403 forbidden': 2, 'GET other 404 not_found': 1, 'GET /v1/chat/search 400 bad_session': 1 }, 'a stop of the hub writes the counts')
})

test('the page error route is behind the login, holds no quoted text or address, and is rate limited', async () => {
  const { h, lines, http } = await hubWithLog()
  try {
    const body = JSON.stringify({ message: 'SyntaxError: Unexpected token \'h\', "he said "secret words" ok" from 100.64.1.2', at: 'app.js:12:7', version: '2026-12-24-1', extra: 'secret words' })
    assert.equal(await noCookie(h, body), 401, 'no cookie, no entry')
    assert.equal((await h.call('pc', 'POST', '/v1/chat/pageerror', JSON.parse(body))).status, 404, 'not on the tailnet listener')
    const res = await post(h.phoneUrl + '/v1/chat/pageerror', body)
    assert.equal(res.status, 200)
    const page = lines.filter(l => l.startsWith('page error: '))
    assert.equal(page.length, 1)
    assert.match(page[0], /^page error: app\.js:12:7 v2026-12-24-1 SyntaxError: Unexpected token \?/)
    assert.doesNotMatch(page[0], /secret|100\.64/)
    assert.equal((await post(h.phoneUrl + '/v1/chat/pageerror', JSON.stringify({ message: 'x'.repeat(5000) }))).status, 413)
    let last
    for (let i = 0; i < 25; i++) last = await post(h.phoneUrl + '/v1/chat/pageerror', JSON.stringify({ message: 'TypeError: a', at: 'bad path?q=secret', version: 'a b' }))
    assert.equal(last.status, 429)
    assert.ok(lines.filter(l => l.startsWith('page error: ')).length <= 20)
    assert.ok(lines.includes('page error: - v- TypeError: a'))
    assert.ok(!http().join('\n').includes('secret'))
  } finally { await h.stop() }
})

test('a page error keeps no session name, curly-quoted text, IPv6 address or token', () => {
  const line = (message, names) => pageErrorLine({ message }, names).replace(/^- v- /, '')
  assert.equal(line('Error: session hub-1/main-chat failed'), 'Error: session [name] failed')
  assert.equal(line('Error: \u201cowner text here\u201d is bad'), 'Error: ? is bad')
  assert.equal(line('Error: \u300cowner text\u300d is bad'), 'Error: ? is bad')
  assert.equal(line('connect ::1 failed'), 'connect [ip] failed')
  assert.equal(line('connect fe80::1 failed'), 'connect [ip] failed')
  assert.equal(line('connect ::ffff:100.64.1.2 failed'), 'connect [ip] failed')
  assert.equal(line('connect ECONNREFUSED ::ffff:100.64.1.2:8443'), 'connect ECONNREFUSED [ip]:8443')
  assert.equal(line('from ::ffff:100.64.1.2: reset'), 'from [ip]: reset')
  assert.equal(line('Bearer abcdefghij1234567890ABCDEF'), 'Bearer [redacted]')
  assert.equal(line('session Main-Chat is gone, \u4f60\u597d', ['main-chat', 'main', undefined]), 'session [name] is gone, ?')
  assert.equal(line('TypeError: x.getElementsByClassName is not a function'), 'TypeError: x.getElementsByClassName is not a function')
})

test('the page error route masks the names of the sessions the hub knows', async () => {
  const { h, lines } = await hubWithLog()
  try {
    assert.equal((await h.call('pc', 'POST', '/v1/register', { session: 'zebra-work' })).status, 200)
    assert.equal((await post(h.phoneUrl + '/v1/chat/pageerror', JSON.stringify({ message: 'TypeError: zebra-work is null' }))).status, 200)
    assert.ok(lines.includes('page error: - v- TypeError: [name] is null'), lines.join('\n'))
  } finally { await h.stop() }
})
