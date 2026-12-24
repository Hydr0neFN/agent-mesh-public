// Provider balance on the hub (hub/balance.js + POST /v1/agentd/balance on the tailnet listener + the phone's
// GET /v1/agentd/balance). The agentd reports, the hub validates and stores, the phone reads with its passkey cookie.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { startHub, tmpDir } from './helpers.js'
import { createAuthenticator } from './software-authenticator.js'
import { createBalanceStore } from '../hub/balance.js'

const HOST = 'remote.test', ORIGIN = `https://${HOST}`
const NODES = { 'my-phone': { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'auto' } }
const CONFIG = { remote_host: HOST, remote_phone_node: 'my-phone', remote_enroll_nodes: ['my-phone'] }
const GOOD = { session: 'agentd', provider: 'deepseek', ok: true, currency: 'CNY', total_balance: 12.3456789, granted_balance: 0, topped_up_balance: 12.34, available: true }

async function setup({ dataDir = tmpDir('mesh-bal-') } = {}) {
  let clock = Date.now()
  const h = await startHub({ nodes: NODES, config: CONFIG, dataDir, now: () => clock, hubOptions: { pushOptions: { allowInsecure: true } } })
  const addr = await h.hub.listenRemote('127.0.0.1', 0)
  const rq = (method, p, { body, cookie, origin = ORIGIN } = {}) => new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body)
    const hs = { host: HOST }
    if (data !== undefined || method !== 'GET') hs['content-type'] = 'application/json'
    if (data !== undefined) hs['content-length'] = Buffer.byteLength(data)
    if (origin) hs.origin = origin
    if (cookie) hs.cookie = cookie
    const r = http.request({ host: '127.0.0.1', port: addr.port, method, path: p, headers: hs }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => { const text = Buffer.concat(chunks).toString(); let json = null; try { json = JSON.parse(text) } catch { /* not json */ } resolve({ status: res.statusCode, headers: res.headers, text, body: json }) })
    })
    r.on('error', reject)
    r.end(data)
  })
  const auth = createAuthenticator()
  const code = (await h.call('my-phone', 'POST', '/v1/remote/enroll-code', {})).body.code
  const o = await rq('POST', '/chat/enroll/options', { body: { code } })
  const reg = auth.create({ challenge: o.body.options.challenge, origin: ORIGIN, rpId: HOST })
  assert.equal((await rq('POST', '/chat/enroll/verify', { body: { code, challenge_id: o.body.challenge_id, name: 'test phone', response: reg.response } })).status, 200)
  const lo = await rq('POST', '/chat/login/options', { body: {} })
  const a = auth.get({ challenge: lo.body.options.challenge, origin: ORIGIN, rpId: HOST })
  const lv = await rq('POST', '/chat/login/verify', { body: { challenge_id: lo.body.challenge_id, response: { id: a.id, ...a.response } } })
  assert.equal(lv.status, 200)
  const cookie = [].concat(lv.headers['set-cookie'])[0].split(';')[0]
  const phone = () => rq('GET', '/v1/agentd/balance', { cookie })

  async function register(node, session) {
    const reg = await h.call(node, 'POST', '/v1/register', { session, session_id: `${session}-${node}`, poll_wait_s: 25 })
    assert.equal(reg.status, 200, JSON.stringify(reg.body))
    return { 'x-mesh-token': reg.body.token, 'x-mesh-session-id': `${session}-${node}` }
  }
  const x = { h, rq, cookie, phone, advance: ms => { clock += ms }, now: () => clock, stop: () => h.stop() }
  x.agentd = async (node = 'pc') => {
    const headers = await register(node, 'agentd')
    return { headers, post: (body, hd = headers) => h.call(node, 'POST', '/v1/agentd/balance', body, hd) }
  }
  return x
}

test('auth: no token, another machine\'s token and a non-agentd session are refused; nothing is stored', async () => {
  const x = await setup()
  try {
    const d = await x.agentd('pc')
    const mac = await x.agentd('mac')
    const other = await register2(x, 'pc', 'worker')

    const none = await x.h.call('pc', 'POST', '/v1/agentd/balance', GOOD)
    assert.equal(none.status, 401, JSON.stringify(none.body))
    const wrong = await x.h.call('pc', 'POST', '/v1/agentd/balance', GOOD, { 'x-mesh-token': 'nope', 'x-mesh-session-id': 'agentd-pc' })
    assert.equal(wrong.status, 401)
    const foreign = await d.post(GOOD, mac.headers)      // the mac's agentd token presented from the pc
    assert.equal(foreign.status, 409, JSON.stringify(foreign.body))
    const notAgentd = await x.h.call('pc', 'POST', '/v1/agentd/balance', { ...GOOD, session: 'worker' }, other)
    assert.equal(notAgentd.status, 403)
    assert.equal(notAgentd.body.error, 'forbidden')
    const noSession = await d.post({ ...GOOD, session: undefined })
    assert.equal(noSession.status, 403)
    const stranger = await x.h.call('stranger', 'POST', '/v1/agentd/balance', GOOD, d.headers)
    assert.equal(stranger.status, 403)
    assert.deepEqual((await x.phone()).body.balances, [])
  } finally { await x.stop() }
})
async function register2(x, node, session) {
  const reg = await x.h.call(node, 'POST', '/v1/register', { session, session_id: `${session}-${node}`, poll_wait_s: 25 })
  assert.equal(reg.status, 200, JSON.stringify(reg.body))
  return { 'x-mesh-token': reg.body.token, 'x-mesh-session-id': `${session}-${node}` }
}

test('validation: bad provider / currency / amounts / flags are 400 and store nothing; unknown keys are ignored; a huge body is 413', async () => {
  const x = await setup()
  try {
    const d = await x.agentd('pc')
    const bad = [
      ['provider upper case', { provider: 'DeepSeek' }, 'bad_provider'],
      ['provider too long', { provider: 'a'.repeat(21) }, 'bad_provider'],
      ['provider missing', { provider: undefined }, 'bad_provider'],
      ['provider not a string', { provider: 5 }, 'bad_provider'],
      ['provider valid-looking but not kept by the hub', { provider: 'openai' }, 'unknown_provider'],
      ['provider valid-looking, a second one', { provider: 'x-evil_1' }, 'unknown_provider'],
      ['currency lower case', { currency: 'cny' }, 'bad_currency'],
      ['currency 2 letters', { currency: 'CN' }, 'bad_currency'],
      ['currency missing', { currency: undefined }, 'bad_currency'],
      ['negative total', { total_balance: -1 }, 'bad_amount'],
      ['string total', { total_balance: '12.3' }, 'bad_amount'],
      ['null total', { total_balance: null }, 'bad_amount'],
      ['total missing', { total_balance: undefined }, 'bad_amount'],
      ['total too big', { total_balance: 1e9 + 1 }, 'bad_amount'],
      ['granted negative', { granted_balance: -0.1 }, 'bad_amount'],
      ['topped_up string', { topped_up_balance: 'x' }, 'bad_amount'],
      ['ok not a boolean', { ok: 'yes' }, 'bad_ok'],
      ['available not a boolean', { available: 1 }, 'bad_available'],
      ['failure without code', { ok: false, code: undefined }, 'bad_code'],
      ['failure with a free-text code', { ok: false, code: 'HTTP 401: Authentication Fails for key sk-abc' }, 'bad_code'],
    ]
    for (const [name, over, code] of bad) {
      const r = await d.post({ ...GOOD, ...over })
      assert.equal(r.status, 400, `${name}: ${JSON.stringify(r.body)}`)
      assert.equal(r.body.error, code, name)
    }
    // NaN / Infinity cannot be sent as JSON: they arrive as null (a 400 above) or as a raw literal (not JSON at all)
    const raw = await fetch(x.h.url + '/v1/agentd/balance', { method: 'POST', headers: { 'x-test-node': 'pc', 'content-type': 'application/json', ...d.headers }, body: '{"session":"agentd","provider":"deepseek","ok":true,"currency":"CNY","total_balance":NaN}' })
    assert.equal(raw.status, 400)
    assert.deepEqual((await x.phone()).body.balances, [], 'nothing stored by any of those')

    // unknown keys are ignored and never stored (also a free-text "error" / "note" and a node in the body)
    const ok = await d.post({ ...GOOD, node: 'evil', note: 'hello', error: 'sk-secret-text', extra: { a: 1 }, token: 'tok' })
    assert.equal(ok.status, 200, JSON.stringify(ok.body))
    const e = (await x.phone()).body.balances[0]
    assert.deepEqual(Object.keys(e).sort(), ['as_of', 'available', 'currency', 'granted_balance', 'node', 'ok', 'provider', 'received_at', 'topped_up_balance', 'total_balance'])

    // too large
    const big = await d.post({ ...GOOD, padding: 'x'.repeat(3000) })
    assert.equal(big.status, 413)
    assert.equal(big.body.error, 'too_large')
  } finally { await x.stop() }
})

test('report: a CNY report is stored with the node from the tailnet identity, numbers rounded to 4 decimals; the phone reads {now, balances}', async () => {
  const x = await setup()
  try {
    const empty = await x.phone()
    assert.equal(empty.status, 200, empty.text)
    assert.deepEqual(empty.body, { now: x.now(), balances: [] })

    const d = await x.agentd('pc')
    const r = await d.post({ ...GOOD, node: 'mac', as_of: x.now() - 60_000 })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    const g = await x.phone()
    assert.equal(g.body.now, x.now())
    assert.deepEqual(g.body.balances, [{
      provider: 'deepseek', node: 'pc', ok: true, currency: 'CNY', total_balance: 12.3457, granted_balance: 0, topped_up_balance: 12.34,
      available: true, as_of: x.now() - 60_000, received_at: x.now(),
    }])
    // as_of outside [now - 10 min, now + 5 min] -> the hub's own now
    x.advance(6000)
    assert.equal((await d.post({ ...GOOD, as_of: x.now() + 3600_000 })).status, 200)
    assert.equal((await x.phone()).body.balances[0].as_of, x.now())
    x.advance(6000)
    assert.equal((await d.post({ ...GOOD, as_of: x.now() - 2 * 24 * 3600_000 })).status, 200)
    assert.equal((await x.phone()).body.balances[0].as_of, x.now())
    // a reporter clock 2 h behind: the hub's now; 60 s old: kept; just inside / outside the 10 min edge
    x.advance(6000)
    assert.equal((await d.post({ ...GOOD, as_of: x.now() - 2 * 3600_000 })).status, 200)
    assert.equal((await x.phone()).body.balances[0].as_of, x.now(), '2 h behind -> hub now')
    x.advance(6000)
    assert.equal((await d.post({ ...GOOD, as_of: x.now() - 60_000 })).status, 200)
    assert.equal((await x.phone()).body.balances[0].as_of, x.now() - 60_000, '60 s old is kept')
    x.advance(6000)
    assert.equal((await d.post({ ...GOOD, as_of: x.now() - 10 * 60_000 })).status, 200)
    assert.equal((await x.phone()).body.balances[0].as_of, x.now() - 10 * 60_000, 'exactly 10 min old is kept')
    x.advance(6000)
    assert.equal((await d.post({ ...GOOD, as_of: x.now() - 10 * 60_000 - 1 })).status, 200)
    assert.equal((await x.phone()).body.balances[0].as_of, x.now(), 'older than 10 min -> hub now')
    x.advance(6000)
    assert.equal((await d.post({ ...GOOD, as_of: x.now() + 5 * 60_000 })).status, 200)
    assert.equal((await x.phone()).body.balances[0].as_of, x.now() + 5 * 60_000, '5 min ahead is kept')
    x.advance(6000)
    assert.equal((await d.post({ ...GOOD, available: false, total_balance: 0 })).status, 200)
    const z = (await x.phone()).body.balances[0]
    assert.equal(z.available, false)
    assert.equal(z.total_balance, 0)
    // two machines, two entries
    const m = await x.agentd('mac')
    assert.equal((await m.post({ ...GOOD, currency: 'USD', total_balance: 3 })).status, 200)
    assert.deepEqual((await x.phone()).body.balances.map(e => [e.provider, e.node, e.currency]), [['deepseek', 'mac', 'USD'], ['deepseek', 'pc', 'CNY']])
  } finally { await x.stop() }
})

test('report: ok:false keeps the last good numbers and as_of, adds ok:false + code + error_at, ignores numbers; a later ok report clears it', async () => {
  const x = await setup()
  try {
    const d = await x.agentd('pc')
    const good = x.now() - 1000
    assert.equal((await d.post({ ...GOOD, as_of: good })).status, 200)
    x.advance(10_000)
    const f = await d.post({ session: 'agentd', provider: 'deepseek', ok: false, code: 'http_401', total_balance: 999, currency: 'USD', as_of: x.now() })
    assert.equal(f.status, 200, JSON.stringify(f.body))
    assert.deepEqual((await x.phone()).body.balances, [{
      provider: 'deepseek', node: 'pc', ok: false, currency: 'CNY', total_balance: 12.3457, granted_balance: 0, topped_up_balance: 12.34,
      available: true, as_of: good, received_at: x.now(), code: 'http_401', error_at: x.now(),
    }])
    x.advance(10_000)
    assert.equal((await d.post({ ...GOOD, total_balance: 7 })).status, 200)
    const back = (await x.phone()).body.balances[0]
    assert.equal(back.ok, true)
    assert.equal(back.total_balance, 7)
    assert.equal('code' in back, false)
    assert.equal('error_at' in back, false)
    // a failure with nothing known before: stored without numbers
    const m = await x.agentd('mac')
    assert.equal((await m.post({ session: 'agentd', provider: 'deepseek', ok: false, code: 'no_key' })).status, 200)
    const e = (await x.phone()).body.balances.find(b => b.node === 'mac')
    assert.deepEqual([e.ok, e.code, e.total_balance], [false, 'no_key', undefined])
  } finally { await x.stop() }
})

test('rate limit: a second report within 5 s is 429 rate_limited with retry-after; after the clock moves it is accepted; rejected ones change nothing', async () => {
  const x = await setup()
  try {
    const d = await x.agentd('pc')
    assert.equal((await d.post(GOOD)).status, 200)
    x.advance(2000)
    const r = await d.post({ ...GOOD, total_balance: 99 })
    assert.equal(r.status, 429)
    assert.equal(r.body.error, 'rate_limited')
    assert.equal(r.body.retryAfter, 3)
    const raw = await fetch(x.h.url + '/v1/agentd/balance', { method: 'POST', headers: { 'x-test-node': 'pc', 'content-type': 'application/json', ...d.headers }, body: JSON.stringify(GOOD) })
    assert.equal(raw.status, 429)
    assert.equal(raw.headers.get('retry-after'), '3')
    assert.equal((await x.phone()).body.balances[0].total_balance, 12.3457, 'the rejected report was not applied')
    // a different machine has its own budget
    const m = await x.agentd('mac')
    assert.equal((await m.post(GOOD)).status, 200)
    x.advance(3001)
    assert.equal((await d.post({ ...GOOD, total_balance: 5 })).status, 200)
    assert.equal((await x.phone()).body.balances.find(b => b.node === 'pc').total_balance, 5)
  } finally { await x.stop() }
})

test('persistence: balance.json survives a hub restart (read by the phone from the new hub); it holds no token', async () => {
  const dataDir = tmpDir('mesh-bal-')
  const x = await setup({ dataDir })
  let token
  try {
    const d = await x.agentd('pc')
    token = d.headers['x-mesh-token']
    assert.equal((await d.post(GOOD)).status, 200)
  } finally { await x.stop() }
  const file = path.join(dataDir, 'balance.json')
  const text = fs.readFileSync(file, 'utf8')
  assert.ok(token && token.length > 8)
  assert.ok(!text.includes(token), 'no session token in balance.json')
  assert.ok(!/token|session|secret|key/i.test(text), text)
  assert.deepEqual(fs.readdirSync(dataDir).filter(f => f.startsWith('balance.json.')), [], 'no temp file left')
  const y = await setup({ dataDir })
  try {
    const g = await y.phone()
    assert.equal(g.status, 200)
    assert.equal(g.body.balances.length, 1)
    assert.equal(g.body.balances[0].total_balance, 12.3457)
    assert.equal(g.body.balances[0].node, 'pc')
  } finally { await y.stop() }
})

test('phone GET: needs the passkey cookie; the report route is not on the remote (phone) listener', async () => {
  const x = await setup()
  try {
    assert.equal((await x.rq('GET', '/v1/agentd/balance')).status, 401)
    assert.equal((await x.rq('GET', '/v1/agentd/balance', { cookie: 'mesh_chat=garbage' })).status, 401)
    assert.equal((await x.phone()).status, 200)
    const d = await x.agentd('pc')
    const post = await x.rq('POST', '/v1/agentd/balance', { body: GOOD, cookie: x.cookie })
    assert.ok([403, 404].includes(post.status), `report over the phone listener: ${post.status}`)
    assert.deepEqual((await x.phone()).body.balances, [])
    void d
  } finally { await x.stop() }
})

test('store: a corrupt or hand-edited balance.json starts empty / drops bad entries, and re-validates what it loads', () => {
  const dir = tmpDir('mesh-bal-')
  const file = path.join(dir, 'balance.json')
  const logs = []
  const logger = (...a) => logs.push(a.join(' '))
  fs.writeFileSync(file, '{not json')
  assert.deepEqual(createBalanceStore({ file, now: () => 1e12, logger }).list(), [])
  assert.ok(logs.length)
  const good = { provider: 'deepseek', node: 'pc', ok: true, currency: 'CNY', total_balance: 3, available: true, as_of: 5, received_at: 6 }
  fs.writeFileSync(file, JSON.stringify({ balances: [
    good,
    { ...good, node: 'mac', currency: 'cny' },
    { ...good, node: 'pi', total_balance: -4 },
    { ...good, node: 'x', provider: 'Bad Provider' },
    { ...good, node: 'y', extra: 'dropped', secret: 'sk-1' },
    null, 'x',
  ] }))
  const s = createBalanceStore({ file, now: () => 1e12, logger })
  assert.deepEqual(s.list().map(e => e.node), ['pc', 'y'])
  assert.ok(!('secret' in s.list()[1]) && !('extra' in s.list()[1]))
  assert.equal(createBalanceStore({ file: path.join(dir, 'missing.json'), logger }).list().length, 0)
})

test('store: only deepseek is accepted, and an unknown provider takes no slot', () => {
  const s = createBalanceStore({ now: () => 1e12 })
  const r = s.report('pc', { provider: 'openai', ok: true, currency: 'USD', total_balance: 1 })
  assert.deepEqual([r.ok, r.status, r.code], [false, 400, 'unknown_provider'])
  const f = s.report('pc', { provider: 'openai', ok: false, code: 'no_key' })
  assert.deepEqual([f.ok, f.status, f.code], [false, 400, 'unknown_provider'])
  assert.deepEqual(s.list(), [])
})

test('store: at most 8 entries', () => {
  let t = 1e12
  const s = createBalanceStore({ now: () => t })
  for (let i = 0; i < 8; i++) assert.equal(s.report(`n${i}`, { provider: 'deepseek', ok: true, currency: 'CNY', total_balance: 1 }).ok, true)
  const r = s.report('n8', { provider: 'deepseek', ok: true, currency: 'CNY', total_balance: 1 })
  assert.deepEqual([r.ok, r.status, r.code], [false, 409, 'too_many_entries'])
  t += 6000
  assert.equal(s.report('n0', { provider: 'deepseek', ok: true, currency: 'CNY', total_balance: 2 }).ok, true, 'an existing entry still updates')
  assert.equal(s.list().length, 8)
})
