// Balance reporter (lib/balance.js): the DeepSeek collector with an injected fetch, and the scheduler (ds-runs.log
// debounce, interval, trigger file, in-flight coalescing, min gap, post retry, cache file) on a fake clock with
// real files in a temp directory. The key must never reach a report, the hub-bound body, a log line or the cache.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { tmpDir } from './helpers.js'
import {
  collectDeepseek, createBalanceReporter, PROVIDERS, DEEPSEEK_URL, balanceEnabled, formatBalance, readBalanceCache, deepseekKeyFile,
} from '../lib/balance.js'

const KEY = 'sk-test-0000'
const NOW = 1_700_000_000_000

function keyFileIn(dir, content = `${KEY}\n`) {
  const f = path.join(dir, 'key')
  fs.writeFileSync(f, content)
  return f
}
const resp = (status, body) => ({ ok: status >= 200 && status < 300, status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) })
const info = (currency, total, granted = '0.00', topped = total) => ({ currency, total_balance: total, granted_balance: granted, topped_up_balance: topped })
function fakeFetch(handler) {
  const calls = []
  const f = async (url, init) => { calls.push({ url, init }); return handler(url, init) }
  f.calls = calls
  return f
}

// ---- collector ------------------------------------------------------------------------------------------------

const CASES = [
  ['CNY first', resp(200, { is_available: true, balance_infos: [info('CNY', '12.34', '2.00', '10.34'), info('USD', '1.50')] }),
    { ok: true, currency: 'CNY', total_balance: 12.34, granted_balance: 2, topped_up_balance: 10.34, available: true }],
  ['CNY second', resp(200, { is_available: true, balance_infos: [info('USD', '1.50'), info('CNY', '7.00')] }),
    { ok: true, currency: 'CNY', total_balance: 7, granted_balance: 0, topped_up_balance: 7, available: true }],
  ['USD only', resp(200, { is_available: true, balance_infos: [info('USD', '3.2100')] }),
    { ok: true, currency: 'USD', total_balance: 3.21, granted_balance: 0, topped_up_balance: 3.21, available: true }],
  ['empty infos', resp(200, { is_available: true, balance_infos: [] }), { ok: false, code: 'no_balance_info' }],
  ['no usable currency', resp(200, { is_available: true, balance_infos: [info('usd', '1.00'), { total_balance: '1' }] }), { ok: false, code: 'no_balance_info' }],
  ['is_available false still reports numbers', resp(200, { is_available: false, balance_infos: [info('CNY', '0.00')] }),
    { ok: true, currency: 'CNY', total_balance: 0, granted_balance: 0, topped_up_balance: 0, available: false }],
  ['401', resp(401, `Authentication Fails ${KEY}`), { ok: false, code: 'http_401' }],
  ['402', resp(402, { error: 'Insufficient Balance' }), { ok: false, code: 'http_402' }],
  ['429', resp(429, 'slow down'), { ok: false, code: 'http_429' }],
  ['500', resp(500, 'boom'), { ok: false, code: 'http_500' }],
  ['503', resp(503, ''), { ok: false, code: 'http_503' }],
  ['invalid JSON', resp(200, '<html>not json'), { ok: false, code: 'bad_response' }],
  ['wrong shape', resp(200, { balance_infos: 'x', is_available: true }), { ok: false, code: 'bad_response' }],
  ['non numeric total', resp(200, { is_available: true, balance_infos: [info('CNY', 'lots')] }), { ok: false, code: 'bad_response' }],
]

for (const [name, response, expect] of CASES) {
  test(`collectDeepseek: ${name}`, async () => {
    const dir = tmpDir('bal-')
    const keyFile = keyFileIn(dir)
    const fetchImpl = fakeFetch(() => response)
    const r = await collectDeepseek({ fetchImpl, keyFile, now: () => NOW })
    assert.deepEqual(r, { provider: 'deepseek', as_of: NOW, ...expect })
    assert.equal(JSON.stringify(r).includes(KEY), false)
    // exactly one GET to the exact URL with the Bearer header and nothing else sensitive
    assert.equal(fetchImpl.calls.length, 1)
    const { url, init } = fetchImpl.calls[0]
    assert.equal(url, 'https://api.deepseek.com/user/balance')
    assert.equal(url, DEEPSEEK_URL)
    assert.equal(init.method, 'GET')
    assert.equal(init.headers.authorization, `Bearer ${KEY}`)
    assert.equal(init.headers.accept, 'application/json')
    assert.equal(init.body, undefined)
    assert.ok(init.signal instanceof AbortSignal)
  })
}

test('collectDeepseek: fetch throws -> network, the error text is not copied', async () => {
  const dir = tmpDir('bal-')
  const r = await collectDeepseek({ fetchImpl: async () => { throw new Error(`connect ECONNREFUSED with ${KEY}`) }, keyFile: keyFileIn(dir), now: () => NOW })
  assert.deepEqual(r, { provider: 'deepseek', ok: false, code: 'network', as_of: NOW })
  assert.equal(JSON.stringify(r).includes(KEY), false)
})

test('collectDeepseek: a request that outlives timeoutMs -> timeout', async () => {
  const dir = tmpDir('bal-')
  const fetchImpl = (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)))
  const r = await collectDeepseek({ fetchImpl, keyFile: keyFileIn(dir), now: () => NOW, timeoutMs: 20 })
  assert.deepEqual(r, { provider: 'deepseek', ok: false, code: 'timeout', as_of: NOW })
})

test('collectDeepseek: AbortError -> timeout', async () => {
  const dir = tmpDir('bal-')
  const e = Object.assign(new Error('aborted'), { name: 'AbortError' })
  const r = await collectDeepseek({ fetchImpl: async () => { throw e }, keyFile: keyFileIn(dir), now: () => NOW })
  assert.equal(r.code, 'timeout')
})

test('collectDeepseek: missing, empty and unreadable key file -> no_key, and no request is made', async () => {
  const dir = tmpDir('bal-')
  for (const keyFile of [path.join(dir, 'absent'), keyFileIn(dir, ' \n'), dir /* a directory: unreadable as a file */]) {
    const fetchImpl = fakeFetch(() => { throw new Error('must not be called') })
    const r = await collectDeepseek({ fetchImpl, keyFile, now: () => NOW })
    assert.deepEqual(r, { provider: 'deepseek', ok: false, code: 'no_key', as_of: NOW })
    assert.equal(fetchImpl.calls.length, 0)
  }
})

test('collectDeepseek: key file with a trailing newline is trimmed (and CRLF)', async () => {
  const dir = tmpDir('bal-')
  for (const content of [`${KEY}\n`, `${KEY}\r\n`, `  ${KEY}  \n\n`]) {
    const fetchImpl = fakeFetch(() => resp(200, { is_available: true, balance_infos: [info('CNY', '1.00')] }))
    const r = await collectDeepseek({ fetchImpl, keyFile: keyFileIn(dir, content), now: () => NOW })
    assert.equal(r.ok, true)
    assert.equal(fetchImpl.calls[0].init.headers.authorization, `Bearer ${KEY}`)
  }
})

test('collectDeepseek: key file comes from DEEPSEEK_KEY_FILE when keyFile is not given', async () => {
  const dir = tmpDir('bal-')
  const env = { DEEPSEEK_KEY_FILE: keyFileIn(dir) }
  assert.equal(deepseekKeyFile(env), env.DEEPSEEK_KEY_FILE)
  const fetchImpl = fakeFetch(() => resp(200, { is_available: true, balance_infos: [info('CNY', '1.00')] }))
  assert.equal((await collectDeepseek({ fetchImpl, env, now: () => NOW })).ok, true)
  assert.equal(fetchImpl.calls[0].init.headers.authorization, `Bearer ${KEY}`)
})

test('deepseekKeyFile: uses the first existing key file unless DEEPSEEK_KEY_FILE is set', () => {
  const home = tmpDir('bal-')
  const legacy = path.join(home, '.deepseek-api-key')
  fs.writeFileSync(legacy, KEY)
  assert.equal(deepseekKeyFile({}, home), legacy)

  const secrets = path.join(home, '.secrets', 'deepseek-api.txt')
  fs.mkdirSync(path.dirname(secrets))
  fs.writeFileSync(secrets, '')
  assert.equal(deepseekKeyFile({}, home), secrets)

  const override = keyFileIn(home)
  assert.equal(deepseekKeyFile({ DEEPSEEK_KEY_FILE: override }, home), override)
})

test('PROVIDERS.deepseek plugs in the collector; balanceEnabled follows the key file or MESH_BALANCE=1', () => {
  assert.equal(PROVIDERS.deepseek.id, 'deepseek')
  assert.equal(PROVIDERS.deepseek.collect, collectDeepseek)
  const dir = tmpDir('bal-')
  assert.equal(balanceEnabled({ env: { DEEPSEEK_KEY_FILE: path.join(dir, 'nope') } }), false)
  assert.equal(balanceEnabled({ env: { DEEPSEEK_KEY_FILE: keyFileIn(dir) } }), true)
  assert.equal(balanceEnabled({ env: { DEEPSEEK_KEY_FILE: path.join(dir, 'nope'), MESH_BALANCE: '1' } }), true)
})

test('formatBalance: amount, error code, missing cache', () => {
  const at = new Date(2026, 9, 24, 14, 5).getTime()
  assert.equal(formatBalance({ at, posted: true, report: { provider: 'deepseek', ok: true, currency: 'CNY', total_balance: 12.3, available: true, as_of: at } }), 'DeepSeek ¥12.30 as of 14:05')
  assert.match(formatBalance({ at, posted: false, report: { provider: 'deepseek', ok: false, code: 'http_401', as_of: at } }), /^DeepSeek: http_401 at 14:05/)
  assert.match(formatBalance({ at, posted: true, report: { provider: 'deepseek', ok: true, currency: 'USD', total_balance: 3, available: false, as_of: at } }), /^DeepSeek \$3\.00 as of 14:05 \(not available\)/)
  assert.equal(formatBalance(null), 'no reporter on this machine')
  assert.equal(readBalanceCache(path.join(tmpDir('bal-'), 'absent.json')), null)
})

// ---- reporter -------------------------------------------------------------------------------------------------

const flush = async () => { for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r)) }

function fakeClock(t0 = NOW) {
  let t = t0
  let seq = 0
  const timers = new Map()
  return {
    now: () => t,
    setTimer(fn, ms) { const id = ++seq; timers.set(id, { id, at: t + ms, fn }); return id },
    clearTimer(id) { timers.delete(id) },
    pending: () => timers.size,
    async advance(ms) {
      const end = t + ms
      for (;;) {
        let next = null
        for (const x of timers.values()) if (x.at <= end && (!next || x.at < next.at || (x.at === next.at && x.id < next.id))) next = x
        if (!next) break
        timers.delete(next.id)
        t = Math.max(t, next.at)
        next.fn()
        await flush()
      }
      t = end
      await flush()
    },
  }
}

const okReport = (n = 1) => ({ provider: 'deepseek', ok: true, currency: 'CNY', total_balance: 10 + n, granted_balance: 0, topped_up_balance: 10 + n, available: true, as_of: NOW })

// a provider that counts collections; `gate` (optional) holds each collection until released
function fakeProvider({ gate = false } = {}) {
  const p = { id: 'deepseek', count: 0, releases: [], keyFile: () => '/nope' }
  p.collect = async () => {
    p.count++
    if (gate) await new Promise(r => p.releases.push(r))
    return okReport(p.count)
  }
  p.release = () => { while (p.releases.length) p.releases.shift()() }
  return p
}

function rig(over = {}) {
  const dir = tmpDir('bal-rep-')
  const clock = fakeClock()
  const posts = []
  const lines = []
  const provider = over.provider ?? fakeProvider()
  const opts = {
    providers: [provider], post: async r => { posts.push(r) }, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    logger: m => lines.push(m), watchFile: null, cacheFile: path.join(dir, 'balance.json'), triggerFile: path.join(dir, 'balance-refresh'),
    ...over,
  }
  delete opts.provider
  const reporter = createBalanceReporter(opts)
  return { dir, clock, posts, lines, provider, reporter, cacheFile: opts.cacheFile, triggerFile: opts.triggerFile }
}

test('reporter: first collection 3 s after start, then every interval; stop cancels everything', async () => {
  const { clock, provider, posts, reporter } = rig()
  reporter.start()
  await clock.advance(2999)
  assert.equal(provider.count, 0)
  await clock.advance(1)
  assert.equal(provider.count, 1)
  assert.equal(posts.length, 1)
  await clock.advance(30 * 60e3 - 3000 - 1)
  assert.equal(provider.count, 1)
  await clock.advance(1)
  assert.equal(provider.count, 2)
  await clock.advance(30 * 60e3)
  assert.equal(provider.count, 3)
  reporter.stop()
  assert.equal(clock.pending(), 0)
  await clock.advance(3 * 60 * 60e3)
  assert.equal(provider.count, 3)
})

test('reporter: the first sight of ds-runs.log is a baseline and does not fire', async () => {
  const dir = tmpDir('bal-rep-')
  const watchFile = path.join(dir, 'ds-runs.log')
  fs.writeFileSync(watchFile, 'old run\n')
  const { clock, provider, reporter } = rig({ watchFile, startDelayMs: 10 * 60e3 })
  reporter.start()
  await clock.advance(5 * 60e3)       // many polls, nothing changed
  assert.equal(provider.count, 0)
})

test('reporter: a missing ds-runs.log at start is also a baseline; the file appearing is a change', async () => {
  const dir = tmpDir('bal-rep-')
  const watchFile = path.join(dir, 'ds-runs.log')
  const { clock, provider, reporter } = rig({ watchFile, startDelayMs: 60 * 60e3 })
  reporter.start()
  await clock.advance(30_000)
  assert.equal(provider.count, 0)
  fs.writeFileSync(watchFile, 'run 1\n')
  await clock.advance(5000 + 20_000)
  assert.equal(provider.count, 1)
})

test('reporter: many appends within the debounce window -> one collection, 20 s after the last change', async () => {
  const dir = tmpDir('bal-rep-')
  const watchFile = path.join(dir, 'ds-runs.log')
  fs.writeFileSync(watchFile, 'old\n')
  const { clock, provider, posts, reporter } = rig({ watchFile, startDelayMs: 60 * 60e3 })
  reporter.start()
  await clock.advance(10_000)
  for (let i = 0; i < 6; i++) {          // a run every ~6 s for 36 s: each re-arms the debounce
    fs.appendFileSync(watchFile, `run ${i}\n`)
    await clock.advance(6000)
  }
  assert.equal(provider.count, 0)
  fs.appendFileSync(watchFile, 'last run\n')
  const lastAppend = clock.now()
  await clock.advance(20_000 - 1)         // detection is at or after the append, so nothing before +20 s
  assert.equal(provider.count, 0)
  await clock.advance(5000 + 1)           // poll lag (<= 5 s) + the remaining debounce
  assert.equal(provider.count, 1)
  assert.equal(posts.length, 1)
  assert.ok(clock.now() - lastAppend >= 20_000)
  await clock.advance(5 * 60e3)           // no further change: no further collection
  assert.equal(provider.count, 1)
})

test('reporter: the trigger file is deleted and collects after the 2 s debounce', async () => {
  const { clock, provider, reporter, triggerFile } = rig({ startDelayMs: 60 * 60e3 })
  reporter.start()
  await clock.advance(1000)
  fs.writeFileSync(triggerFile, 'x')
  await clock.advance(4000)                // next poll sees it
  assert.equal(fs.existsSync(triggerFile), false)
  assert.equal(provider.count, 0)
  await clock.advance(2000)
  assert.equal(provider.count, 1)
})

test('reporter: a trigger during a collection schedules exactly one more after it', async () => {
  const provider = fakeProvider({ gate: true })
  const { clock, reporter, posts } = rig({ provider, minGapMs: 0, startDelayMs: 1000 })
  reporter.start()
  await clock.advance(1000)
  assert.equal(provider.count, 1)
  assert.equal(reporter.status().inFlight, true)
  const waits = [reporter.refresh(), reporter.refresh(), reporter.refresh()]
  await clock.advance(1000)
  assert.equal(provider.count, 1)          // still the same collection
  provider.release()
  await flush()
  assert.equal(provider.count, 2)          // the three refreshes coalesced into one more
  provider.release()
  await Promise.all(waits)
  assert.equal(provider.count, 2)
  assert.equal(posts.length, 2)
  assert.equal(reporter.status().inFlight, false)
})

test('reporter: collections start at least minGapMs apart', async () => {
  const { clock, provider, reporter } = rig({ minGapMs: 10_000, startDelayMs: 1000 })
  reporter.start()
  await clock.advance(1000)
  assert.equal(provider.count, 1)
  await clock.advance(2000)
  const done = reporter.refresh()
  await clock.advance(1000)
  assert.equal(provider.count, 1)          // only 3 s since the last start
  await clock.advance(6999)
  assert.equal(provider.count, 1)
  await clock.advance(1)
  assert.equal(provider.count, 2)          // 10 s after the first start
  await done
})

test('reporter: a failed post is retried once after 60 s with the same report, then given up', async () => {
  let n = 0
  const attempts = []
  const { clock, provider, reporter, cacheFile, lines } = rig({
    post: async r => { attempts.push(r); n++; throw new Error('hub 502') },
  })
  reporter.start()
  await clock.advance(3000)
  assert.equal(attempts.length, 1)
  assert.equal(readBalanceCache(cacheFile).posted, false)
  await clock.advance(59_999)
  assert.equal(attempts.length, 1)
  await clock.advance(1)
  assert.equal(attempts.length, 2)
  assert.deepEqual(attempts[1], attempts[0])
  assert.equal(provider.count, 1)          // retried the post, did not ask the provider again
  await clock.advance(5 * 60e3)
  assert.equal(attempts.length, 2)         // once only
  assert.ok(lines.some(l => /post failed/.test(l)))
})

test('reporter: a post that succeeds on the retry is recorded as posted; a skipped post (no token) is retried too', async () => {
  let n = 0
  const { clock, reporter, cacheFile } = rig({ post: async () => (++n === 1 ? false : undefined) })
  reporter.start()
  await clock.advance(3000)
  assert.equal(n, 1)
  assert.equal(readBalanceCache(cacheFile).posted, false)
  await clock.advance(60_000)
  assert.equal(n, 2)
  assert.equal(readBalanceCache(cacheFile).posted, true)
})

test('reporter: the cache file holds the last report, posted and at (atomic: no temp file left)', async () => {
  const { clock, reporter, cacheFile, dir } = rig()
  reporter.start()
  await clock.advance(3000)
  const c = readBalanceCache(cacheFile)
  assert.deepEqual(c, { at: clock.now(), posted: true, report: okReport(1) })
  assert.deepEqual(fs.readdirSync(dir).filter(f => f.endsWith('.tmp')), [])
  assert.deepEqual(reporter.status().last, c)
})

test('reporter: a provider that throws is logged, cached as collect_failed and never crashes the loop', async () => {
  const provider = { id: 'deepseek', keyFile: () => '/nope', collect: async () => { throw new Error('kaboom') } }
  const { clock, reporter, posts, lines, cacheFile } = rig({ provider, minGapMs: 0 })
  reporter.start()
  await clock.advance(3000)
  assert.equal(posts.length, 1)
  assert.deepEqual(posts[0], { provider: 'deepseek', ok: false, code: 'collect_failed', as_of: NOW + 3000 })
  assert.ok(lines.some(l => /balance: deepseek collect failed$/.test(l)), JSON.stringify(lines))
  assert.ok(!lines.some(l => /kaboom/.test(l)), 'the exception text is not logged')
  assert.equal(readBalanceCache(cacheFile).report.code, 'collect_failed')
  await clock.advance(30 * 60e3)           // still alive
  assert.equal(posts.length, 2)
})

test('reporter: a throwing provider whose error carries a key is logged without the exception text', async () => {
  const secret = 'sk-FAKE-collect-throw-0123456789'
  const provider = { id: 'deepseek', keyFile: () => '/nope', collect: async () => { throw new Error(`boom with ${secret}`) } }
  const bodies = []
  const { clock, reporter, lines, cacheFile } = rig({ provider, minGapMs: 0, post: async r => { bodies.push(JSON.stringify(r)) } })
  reporter.start()
  await clock.advance(3000)
  assert.equal(bodies.length, 1)
  assert.ok(lines.some(l => l === 'balance: deepseek collect failed' || /balance: deepseek collect failed$/.test(l)), JSON.stringify(lines))
  for (const t of [...lines, ...bodies, fs.readFileSync(cacheFile, 'utf8'), JSON.stringify(reporter.status())]) {
    assert.equal(t.includes(secret), false)
    assert.equal(t.includes('sk-FAKE'), false)
    assert.equal(t.includes('boom'), false)
  }
})

test('reporter: a provider cannot smuggle extra fields to the hub or the cache', async () => {
  const provider = { id: 'deepseek', keyFile: () => '/nope', collect: async () => ({ ...okReport(), api_key: KEY, note: `Bearer ${KEY}` }) }
  const { clock, reporter, posts, cacheFile } = rig({ provider })
  reporter.start()
  await clock.advance(3000)
  assert.deepEqual(Object.keys(posts[0]).sort(), Object.keys(okReport()).sort())
  assert.equal(fs.readFileSync(cacheFile, 'utf8').includes(KEY), false)
})

test('the key never appears in a post() argument, a logger line or the cache file (ok, http error, network error, post failure)', async () => {
  const dir = tmpDir('bal-leak-')
  const keyFile = keyFileIn(dir)
  const modes = ['ok', 'http401', 'throw', 'badjson']
  let mode = 0
  const fetchImpl = async (url, init) => {
    assert.equal(init.headers.authorization, `Bearer ${KEY}`)
    const m = modes[mode % modes.length]
    if (m === 'ok') return resp(200, { is_available: true, balance_infos: [info('CNY', '9.99')] })
    if (m === 'http401') return resp(401, `Invalid key ${KEY}`)
    if (m === 'throw') throw new Error(`socket hang up (${KEY})`)
    return resp(200, `garbage ${KEY}`)
  }
  const provider = { id: 'deepseek', keyFile: () => keyFile, collect: o => collectDeepseek({ ...o, fetchImpl, keyFile }) }
  const bodies = []
  let postN = 0
  const { clock, reporter, lines, cacheFile } = rig({
    provider, minGapMs: 0, startDelayMs: 1000, intervalMs: 5 * 60e3,
    post: async r => { bodies.push(JSON.stringify(r)); if (++postN % 3 === 0) throw new Error(`hub said no to ${r.provider}`) },
  })
  reporter.start()
  const seenCache = []
  for (let i = 0; i < 8; i++) {
    mode = i
    await clock.advance(5 * 60e3)
    seenCache.push(fs.readFileSync(cacheFile, 'utf8'))
  }
  reporter.stop()
  assert.ok(bodies.length >= 8)
  assert.ok(lines.length > 0)
  for (const s of [...bodies, ...lines, ...seenCache, fs.readFileSync(cacheFile, 'utf8')]) {
    assert.equal(s.includes(KEY), false)
    assert.equal(s.includes('sk-test'), false)
  }
  assert.ok(bodies.some(b => b.includes('"code":"http_401"')))
  assert.ok(bodies.some(b => b.includes('"code":"network"')))
  assert.ok(bodies.some(b => b.includes('"code":"bad_response"')))
  assert.ok(bodies.some(b => b.includes('"total_balance":9.99')))
})

test('reporter: every failed post in a cycle is retried once, in order', async () => {
  const attempts = []
  const seen = new Set()
  const mk = id => {
    const p = { id, count: 0, keyFile: () => '/nope' }
    p.collect = async () => { p.count++; return { ...okReport(p.count), provider: id } }
    return p
  }
  const a = mk('a')
  const b = mk('b')
  const { clock, reporter, cacheFile } = rig({
    providers: [a, b],
    post: async r => {
      attempts.push(r.provider)
      if (!seen.has(r.provider)) { seen.add(r.provider); throw new Error('hub 502') }
    },
  })
  reporter.start()
  await clock.advance(3000)
  assert.deepEqual(attempts, ['a', 'b'])           // both first posts failed, so both are queued
  assert.equal(readBalanceCache(cacheFile).report.provider, 'b')
  assert.equal(readBalanceCache(cacheFile).posted, false)
  await clock.advance(60_000)
  assert.deepEqual(attempts, ['a', 'b', 'a', 'b'])   // each report re-posted exactly once, in order
  assert.equal(a.count, 1)                           // retried the posts, not the providers
  assert.equal(b.count, 1)
  assert.deepEqual(readBalanceCache(cacheFile), { at: clock.now(), posted: true, report: { ...okReport(1), provider: 'b' } })
  await clock.advance(5 * 60e3)
  assert.deepEqual(attempts, ['a', 'b', 'a', 'b'])   // once only
})

test('reporter: stop() during a cycle cancels the retry', async () => {
  const attempts = []
  const provider = fakeProvider({ gate: true })
  const { clock, reporter } = rig({
    provider, startDelayMs: 1000, minGapMs: 0,
    post: async r => { attempts.push(r); throw new Error('hub 502') },
  })
  reporter.start()
  await clock.advance(1000)
  assert.equal(provider.count, 1)
  assert.equal(reporter.status().inFlight, true)
  reporter.stop()
  provider.release()
  await flush()
  assert.equal(attempts.length, 1)                 // the in-flight cycle posted (and failed)
  assert.equal(clock.pending(), 0)                 // stop() cleared every timer
  await clock.advance(5 * 60e3)
  assert.equal(attempts.length, 1)                 // and no retry post after stop()
})
