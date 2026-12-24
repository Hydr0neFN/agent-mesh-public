// Unit tests for lib/thread-export.js and the GET /v1/chat/export route.
// Every fake secret is assembled at runtime, so this file has no secret-shaped literal in it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { exportRedact, threadMarkdown } from '../lib/thread-export.js'
import { startHub } from './helpers.js'

const TEST_MOCK_OPENAI = 'sk' + '-' + 'TESTMOCK' + 'x'.repeat(24)
const TEST_MOCK_GITHUB = 'gh' + 'p_' + 'TESTMOCK' + 'x'.repeat(28)
const TEST_MOCK_BEARER = 'Bear' + 'er ' + 'TESTMOCK' + 'TOKEN123456'
const TEST_MOCK_JWT = ['eyJ' + 'fake'.repeat(2), 'eyJ' + 'fake'.repeat(2), 'TESTMOCKSIG'].join('.')
const TEST_MOCK_HEX40 = 'a1b2c3'.repeat(7).slice(0, 40)
const TEST_MOCK_QUERY = 'https://example.test/cb?api_key=' + 'TESTMOCK' + '123'
const TEST_MOCK_CREDS = 'https://user:' + 'TESTMOCK' + 'pass@example.test/x'
const TEST_MOCK_WINPATH = 'C:\\Users\\fakeuser' +'\\proj\\.env'

const SAMPLES = [
  TEST_MOCK_OPENAI,
  TEST_MOCK_GITHUB,
  TEST_MOCK_BEARER,
  TEST_MOCK_JWT,
  TEST_MOCK_HEX40,
  TEST_MOCK_QUERY,
  TEST_MOCK_CREDS,
  'proj/.env',
  TEST_MOCK_WINPATH,
  '/home/fakeuser/x',
]

test('exportRedact removes the known secret shapes and is idempotent', () => {
  for (const s of SAMPLES) {
    const once = exportRedact(s)
    assert.equal(exportRedact(once), once, `not idempotent: ${s}`)
  }
  assert.equal(exportRedact(TEST_MOCK_OPENAI), '[redacted]')
  assert.equal(exportRedact(TEST_MOCK_GITHUB), '[redacted]')
  assert.equal(exportRedact(TEST_MOCK_BEARER), '[redacted]')
  assert.equal(exportRedact(TEST_MOCK_JWT), '[redacted]')
  assert.equal(exportRedact(TEST_MOCK_HEX40), '[redacted]')
})

test('exportRedact keeps URL hosts and paths while replacing query credentials', () => {
  const query = exportRedact(TEST_MOCK_QUERY)
  assert.ok(query.includes('https://example.test/cb'), query)
  assert.ok(query.includes('api_key=[redacted]'), query)
  assert.ok(!query.includes('TESTMOCK123'), query)

  const creds = exportRedact(TEST_MOCK_CREDS)
  assert.ok(creds.startsWith('https://') && creds.endsWith('/x') && !creds.includes('TESTMOCK'), creds)
})

test('exportRedact shortens sensitive file names and home directories', () => {
  assert.equal(exportRedact('proj/.env'), 'proj/[sensitive file]')
  assert.match(exportRedact(TEST_MOCK_WINPATH), /\\proj\\\[sensitive file\]$/)
  assert.notEqual(exportRedact(TEST_MOCK_WINPATH), TEST_MOCK_WINPATH)
  assert.equal(exportRedact('/home/fakeuser/x'), '~/x')
  assert.equal(exportRedact('get file: /home/fakeuser/notes.md'), 'get file: ~/notes.md')
})

test('exportRedact does not eat ordinary words, short ids or git shas', () => {
  for (const s of ['hello world', 'a short id 42', 'abc123', 'deadbeef', 'a1b2c3d4e5f6']) {
    assert.equal(exportRedact(s), s)
  }
})

test('exportRedact never throws on non-strings', () => {
  assert.equal(exportRedact(null), '')
  assert.equal(exportRedact(undefined), '')
  assert.equal(exportRedact(42), '42')
  assert.equal(exportRedact({}), '[object Object]')
})

test('threadMarkdown merges messages and activity events in time order, skipping tool events', () => {
  const out = threadMarkdown({
    peer: 'pc/dev',
    title: 'PC Dev',
    home: '/home/fakeuser',
    now: '2026-01-02T03:04:05.000Z',
    messages: [
      { dir: 'out', at: 1000, text: 'first' },
      { dir: 'in', at: 3000, text: 'third' },
    ],
    events: [
      { k: 'assistant', t: 2000, text: 'second' },
      { k: 'tool', t: 2500, text: 'ignore this tool event' },
      { k: 'user', t: 4000, text: 'fourth' },
    ],
  })
  assert.match(out.markdown, /^# PC Dev\n\n_Exported 2026-01-02T03:04:05\.000Z_/)
  assert.equal(out.truncated, false)
  assert.equal(out.bytes, Buffer.byteLength(out.markdown, 'utf8'))
  const order = ['first', 'second', 'third', 'fourth'].map(s => out.markdown.indexOf(s))
  assert.ok(order.every((n, i) => n >= 0 && (i === 0 || n > order[i - 1])), String(order))
  assert.ok(!out.markdown.includes('ignore this tool event'))
  assert.match(out.markdown, /\*\*You\*\* · /)
  assert.match(out.markdown, /\*\*Agent\*\* · /)
  for (const line of ['> first', '> second', '> third', '> fourth']) assert.ok(out.markdown.split('\n').includes(line), line)
})

test('threadMarkdown caps bytes, notes omitted blocks and keeps the newest ones', () => {
  const args = {
    peer: 'pc/dev',
    now: '2026-01-02T03:04:05.000Z',
    messages: [
      { dir: 'out', at: 1, text: 'oldest block' },
      { dir: 'out', at: 2, text: 'middle block' },
      { dir: 'out', at: 3, text: 'newest block' },
    ],
  }
  const full = threadMarkdown(args)
  const capped = threadMarkdown({ ...args, maxBytes: Buffer.byteLength(full.markdown, 'utf8') - 1 })
  assert.equal(capped.truncated, true)
  assert.match(capped.markdown, /_\(older messages omitted: [1-9]\d*\)_/)
  assert.ok(capped.markdown.includes('newest block'))
  assert.ok(!capped.markdown.includes('oldest block'))
  assert.equal(capped.bytes, Buffer.byteLength(capped.markdown, 'utf8'))
})

test('threadMarkdown quotes every body line so it cannot fake a header or embed an image', () => {
  const out = threadMarkdown({
    peer: 'pc/dev',
    now: '2026-01-02T03:04:05.000Z',
    messages: [
      { dir: 'out', at: 1000, text: 'line one\n\nline three' },
      { dir: 'in', at: 2000, text: 'hi\n**You** · 2026-01-02T03:04:05.000Z\nreal end' },
      { dir: 'out', at: 3000, text: 'look ![](https://evil.test/pixel.png)' },
    ],
  })
  assert.ok(out.markdown.includes('\n> line one\n>\n> line three'), out.markdown)
  // the only real header lines start a block; a body line can at most be a quoted line of the agent's block
  const body = out.markdown.split('_Exported 2026-01-02T03:04:05.000Z_\n\n')[1]
  for (const line of body.split('\n')) {
    if (!line) continue
    if (/^\*\*(?:You|Agent)\*\* · /.test(line)) continue
    assert.ok(line.startsWith('>'), line)
  }
  assert.ok(out.markdown.includes('> **You** · 2026-01-02T03:04:05.000Z'), out.markdown)
  assert.ok(out.markdown.split('\n').includes('> look !\\[](https://evil.test/pixel.png)'), out.markdown)
  assert.ok(!/^look !\[/m.test(out.markdown) && !out.markdown.includes('\nlook !['), 'the image syntax is escaped')
})

test('threadMarkdown keeps the byte cap after the quote prefixes', () => {
  const args = {
    peer: 'pc/dev',
    now: '2026-01-02T03:04:05.000Z',
    messages: [
      { dir: 'out', at: 1, text: 'oldest block' },
      { dir: 'out', at: 2, text: 'middle\nblock\n\nwith gaps' },
      { dir: 'out', at: 3, text: 'newest block' },
    ],
  }
  const full = threadMarkdown(args)
  assert.ok(full.markdown.includes('> middle\n> block\n>\n> with gaps'), full.markdown)
  assert.equal(full.bytes, Buffer.byteLength(full.markdown, 'utf8'))
  for (const cap of [0, 50, 120, Buffer.byteLength(full.markdown, 'utf8') - 1]) {
    const capped = threadMarkdown({ ...args, maxBytes: cap })
    assert.equal(capped.truncated, true)
    assert.equal(capped.bytes, Buffer.byteLength(capped.markdown, 'utf8'))
    assert.ok(capped.markdown.startsWith('# pc/dev\n\n_Exported '))
  }
})

// ---- export redaction of secret values ---------------------------------------------------------

test('exportRedact redacts DB_PASS=value, JSON signingKey, provider keys and the generic name rules', () => {
  assert.equal(exportRedact('DB_PASS=hunter2hunter2'), 'DB_PASS=[redacted]')
  assert.equal(exportRedact('"signingKey": "Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4z"'), '"signingKey": "[redacted]"')
  assert.equal(exportRedact('MAILGUN: Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4z'), 'MAILGUN: [redacted]')
  assert.equal(exportRedact('passphrase=correct-horse-battery'), 'passphrase=[redacted]')
  for (const s of ['api_token=abc123def', 'client_secret: s3cr3t-value', 'user_password = abcdef', 'Signing-Key=xyz987']) {
    assert.equal(exportRedact(s), s.split(/[:=]/)[0].trimEnd() + s.match(/\s*[:=]\s*/)[0] + '[redacted]', s)
  }
})

test('exportRedact redacts the -p<value> pass flag glued to its value', () => {
  assert.equal(exportRedact('mysql -uroot -pS3cretPw1'), 'mysql -uroot -p[redacted]')
  assert.equal(exportRedact('mysql --host=db -h localhost -pS3cretPw1 app'), 'mysql --host=db -h localhost -p[redacted] app')
})

test('exportRedact redacts a whole quoted secret value', () => {
  const out = exportRedact('DB_PASSWORD="correct horse"')
  assert.equal(out, 'DB_PASSWORD="[redacted]"')
  assert.ok(!out.includes('horse'))
  const single = exportRedact("passphrase='two words'")
  assert.equal(single, "passphrase='[redacted]'")
  assert.ok(!single.includes('words'))
})

test('exportRedact redacts 32+ mixed alphanumeric runs, but only with upper, lower and digits', () => {
  const mixed = 'Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4z'          // 32 chars
  assert.equal(exportRedact(mixed), '[redacted]')
  assert.equal(exportRedact('MAP ' + mixed.slice(0, 32)), 'MAP [redacted]')
  const lettersOnly = 'abcABCxyzXyz'.repeat(2) + 'qwertyQW'   // 32, no digit
  assert.equal(exportRedact(lettersOnly), lettersOnly)
  const digitsOnly = '98765432109876543210987654329876'        // 32, digits only = valid hex, redacted by the shared hex rule
  assert.equal(exportRedact(digitsOnly), '[redacted]')
  const noUpper = 'abcdefghijklmnopqrstuvwxyz0123456789ABCD'  // 40, letters and digits but no upper case
  assert.equal(exportRedact(noUpper), '[redacted]')
})

test('exportRedact leaves ordinary prose alone', () => {
  for (const s of ['the key point is here', 'pass the test', 'pass the test and the key point is here']) {
    assert.equal(exportRedact(s), s)
  }
})

test('exportRedact does not throw on non-strings, also for the new passes', () => {
  for (const v of [null, undefined, 0, 42, true, {}, [], () => {}]) assert.equal(typeof exportRedact(v), 'string')
})

// ---- route -----------------------------------------------------------------------------------

const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' }, ghost: { trust: 'read-only', hidden: true } }
const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })

async function registerSession(h, node, session) {
  const r = await h.call(node, 'POST', '/v1/register', { session, session_id: `sid-${node}-${session}` })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return { ...r.body, headers: hdr(r.body) }
}

async function registerPhone(h) {
  const r = await h.call('phone', 'POST', '/v1/register', { session: 'mobile', session_id: 'web-phone', chat: true, poll_wait_s: 0 })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return { ...r.body, headers: hdr(r.body) }
}

test('GET /v1/chat/export returns redacted Markdown with the same errors as the thread route', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const dev = await registerSession(h, 'pc', 'dev')
    const phone = await registerPhone(h)

    const sent = await h.call('phone', 'POST', '/v1/send', { to: 'pc/dev', text: 'my key is ' + TEST_MOCK_OPENAI, from_session: 'mobile' }, phone.headers)
    assert.equal(sent.status, 200, JSON.stringify(sent.body))
    const reply = await h.call('pc', 'POST', '/v1/reply', { session: 'dev', msg_id: sent.body.msg_id, text: 'got it' }, dev.headers)
    assert.equal(reply.status, 200, JSON.stringify(reply.body))
    await h.call('pc', 'POST', '/v1/activity', {
      session: 'dev',
      events: [
        { id: 'ev1', t: Date.now(), k: 'assistant', text: 'activity reply' },
        { id: 'ev2', t: Date.now(), k: 'tool', text: 'activity tool detail' },
      ],
    }, dev.headers)

    const res = await fetch(h.phoneUrl + '/v1/chat/export?session=mobile&peer=' + encodeURIComponent('pc/dev'), { headers: phone.headers })
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type'), /^text\/markdown; charset=utf-8$/)
    assert.equal(res.headers.get('content-disposition'), 'attachment; filename="thread-pc-dev.md"')
    const body = await res.text()

    assert.match(body, /^# pc\/dev\n\n_Exported /)
    assert.ok(body.includes('You'))
    assert.ok(body.includes('Agent'))
    assert.ok(body.includes('got it'))
    assert.ok(body.includes('activity reply'))
    assert.ok(!body.includes('activity tool detail'))
    assert.ok(!body.includes(TEST_MOCK_OPENAI), 'the fake key must not be in the export')

    // Same auth, session and peer errors as /v1/chat/thread.
    const threadPath = p => '/v1/chat/thread?session=' + encodeURIComponent(p.session) + '&peer=' + encodeURIComponent(p.peer)
    const exportPath = p => '/v1/chat/export?session=' + encodeURIComponent(p.session) + '&peer=' + encodeURIComponent(p.peer)
    for (const p of [
      { session: 'other', peer: 'pc/dev' },      // wrong session
      { session: 'mobile', peer: '' },           // invalid peer
      { session: 'mobile', peer: 'ghost/x' },    // hidden peer
    ]) {
      const t = await h.call('phone', 'GET', threadPath(p), undefined, phone.headers)
      const e = await h.call('phone', 'GET', exportPath(p), undefined, phone.headers)
      assert.equal(e.status, t.status, JSON.stringify(p))
      assert.deepEqual(e.body, t.body, JSON.stringify(p))
    }
  } finally {
    await h.stop()
  }
})
