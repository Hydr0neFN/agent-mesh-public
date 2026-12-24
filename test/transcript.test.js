// lib/transcript.js: transcript lines -> compact events, redaction, tailing, and the push loop.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpDir } from './helpers.js'
import {
  redact, parseLine, entryToEvents, sanitizeEvent, summarizeToolInput, transcriptPath, findTranscript,
  createTailer, createSubagentWatcher, startActivityFeed, contextTokens, isHousekeepingPrompt, MAX_TEXT, MAX_ARG, takeBatch, BATCH_BYTES,
} from '../lib/transcript.js'

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'transcript-session.jsonl')
const fixtureEvents = () => {
  const names = new Map()
  return fs.readFileSync(FIXTURE, 'utf8').split('\n').filter(Boolean).flatMap(l => parseLine(l, names))
}

test('fixture: user text, assistant text, tool name + short arg, tool errors; nothing else', () => {
  const ev = fixtureEvents()
  const row = e => [e.k, e.name ?? '', e.text ?? '', e.arg ?? ''].join('|')
  assert.deepEqual(ev.map(row).map(r => r.slice(0, 95)), [
    'user||Please fix the login bug in src/auth.js and run the tests|',
    "assistant||I'll start by reading the auth module.|",
    'tool|Read||C:\\proj\\src\\auth.js',
    'tool|Edit||C:\\proj\\src\\auth.js',
    'tool|Write||C:\\proj\\notes.txt',
    "tool|Bash||curl -H 'Authorization: [redacted]' https://api.example.com/v1/things --token=[redac",
    'error|Bash|Exit code 1|',
    'assistant||The tests failed; the key is [redacted] so I will retry.|',
    'tool|Grep||login\\(',
    'user||thanks, looks good|',
    'user||/clear|',
  ])
  assert.ok(ev.find(e => e.name === 'Bash' && e.k === 'tool').arg.length <= MAX_ARG)
  for (const e of ev) {
    assert.ok(Number.isFinite(e.t) && e.id, 'timestamp and a dedupe id')
    assert.deepEqual(Object.keys(e).filter(k => !['id', 't', 'k', 'text', 'name', 'arg'].includes(k)), [], 'only known fields')
  }
})

test('fixture: thinking blocks, tool_result bodies, file contents, subagents, meta and unknown entries never come through', () => {
  const all = JSON.stringify(fixtureEvents())
  for (const banned of ['SECRET REASONING', 'SECRET_FILE_BODY', 'must never be forwarded', 'OLD_STRING_BODY', 'NEW_STRING_BODY', 'WRITE_CONTENT_BODY',
    'TOOL_ERROR_SECOND_LINE_BODY', 'SUBAGENT TEXT', 'API BLOB', 'internal reminder', 'Caveat', 'hunter2', 'abcdefghijklmnop', 'supersecretvalue', 'ghp_AAAA', 'AAAA']) {
    assert.ok(!all.includes(banned), `leaked: ${banned}`)
  }
})

test('tool arguments: a whitelist of keys, first 120 chars, single line, redacted', () => {
  assert.equal(summarizeToolInput({ command: 'ls -la\n  /tmp' }), 'ls -la /tmp')
  assert.equal(summarizeToolInput({ command: 'x'.repeat(500) }).length, MAX_ARG)
  assert.equal(summarizeToolInput({ file_path: '/a/b.js', content: 'BODY' }), '/a/b.js')
  assert.equal(summarizeToolInput({ content: 'BODY', new_string: 'BODY', prompt: 'BODY' }), '', 'content-like fields are never summarised')
  assert.equal(summarizeToolInput({ command: 'echo password=hunter22hunter22' }), 'echo password=[redacted]')
  assert.equal(summarizeToolInput(null), '')
})

test('long assistant text is truncated, assistant and user entries in other shapes are handled', () => {
  const ev = entryToEvents({ type: 'assistant', uuid: 'a1', timestamp: '2026-01-01T00:00:00Z', message: { role: 'assistant', content: [{ type: 'text', text: 'y'.repeat(MAX_TEXT + 3000) }] } })
  assert.equal(ev.length, 1)
  assert.equal(ev[0].text.length, MAX_TEXT)
  assert.ok(ev[0].text.endsWith('…'))
  assert.deepEqual(entryToEvents({ type: 'assistant', message: { content: 'plain string' } }).map(e => e.text), ['plain string'])
  assert.deepEqual(entryToEvents({ type: 'user', isMeta: true, message: { content: 'meta' } }), [])
  assert.deepEqual(entryToEvents(null), [])
  assert.deepEqual(entryToEvents({ type: 'system', message: { content: 'x' } }), [])
  assert.deepEqual(parseLine('{broken'), [])
})

test('a failed tool is labelled with the tool name; the error is one short line', () => {
  const names = new Map()
  entryToEvents({ type: 'assistant', uuid: 'a', message: { content: [{ type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: '/x' } }] } }, names)
  const [e] = entryToEvents({ type: 'user', uuid: 'b', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: [{ type: 'text', text: `String not found in file. ${'z'.repeat(400)}\nsecond line` }] }] } }, names)
  assert.equal(e.k, 'error')
  assert.equal(e.name, 'Edit')
  assert.ok(e.text.length <= 160 && !e.text.includes('second line'))
  const [ok] = entryToEvents({ type: 'user', uuid: 'c', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'fine' }] } }, names)
  assert.equal(ok, undefined, 'successful results produce nothing')
})

// Secret-shaped strings are assembled at run time so this file itself holds no literal key.
const fake = {
  openai: 'sk-' + 'a1B2c3D4'.repeat(4),
  anthropic: 'sk-ant-api03-' + 'Zy9x'.repeat(10),
  github: 'ghp_' + 'Q'.repeat(36),
  githubPat: 'github_pat_' + 'R'.repeat(30),
  slack: 'xoxb-' + '1234567890-abcdefghij',
  aws: 'AKIA' + 'ABCDEFGHIJKLMNOP',
  google: 'AIza' + 'S'.repeat(35),
  jwt: ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'abcDEF123456_-xyz'].join('.'),
  stripe: 'sk_' + 'live_' + 'T'.repeat(24),
  tailscale: 'tskey-' + 'auth-kABCDEFGHIJKL',
  telegram: '123456789:' + 'U'.repeat(35),
  npm: 'npm_' + 'V'.repeat(36),
}

test('redact: well-known token formats', () => {
  for (const [name, secret] of Object.entries(fake)) {
    const out = redact(`before ${secret} after`)
    assert.ok(!out.includes(secret), `${name} survived: ${out}`)
    assert.match(out, /before \[redacted\] after/, name)
  }
})

test('redact: private keys, bearer headers, URL credentials, secret-named assignments and flags', () => {
  const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA1234\nabcdef\n-----END RSA PRIVATE KEY-----'
  assert.equal(redact(`key:\n${pem}\nend`), 'key:\n[redacted]\nend')
  assert.equal(redact('-----BEGIN PRIVATE KEY-----\ntruncated without an end'), '[redacted]')
  assert.equal(redact('Authorization: Bearer abcdefghijklmnop12345'), 'Authorization: [redacted]')
  assert.equal(redact('curl https://user:p4ssw0rd@host.example/path'), 'curl https://[redacted]@host.example/path')
  assert.equal(redact('export API_KEY=abcdef123456'), 'export API_KEY=[redacted]')
  assert.equal(redact('{"password": "correct horse battery"}'), '{"password": "[redacted] horse battery"}'.replace('[redacted] horse battery', '[redacted] horse battery'))
  assert.equal(redact('db_password: hunter2hunter2'), 'db_password: [redacted]')
  assert.equal(redact('x-mesh-token: ' + 'k'.repeat(43)), 'x-mesh-token: [redacted]')
  assert.equal(redact('mytool --password hunter2hunter2 --verbose'), 'mytool --password [redacted] --verbose')
  assert.equal(redact('mytool --token=abcd1234 run'), 'mytool --token=[redacted] run')
  assert.equal(redact('cookie=sessionid_abcdef; path=/'), 'cookie=[redacted]; path=/')
})

test('redact: ordinary text, paths, commit hashes and short values stay readable', () => {
  const plain = 'Read C:\\proj\\src\\auth.js, commit 06c8923, run npm test --silent, token count is 5, author: Ann, status=ok'
  assert.equal(redact(plain), plain)
  assert.equal(redact(''), '')
  assert.equal(redact(null), '')
})

test('sanitizeEvent (hub side): rebuilds from known fields, redacts again, bounds sizes', () => {
  const now = 1_800_000_000_000
  const e = sanitizeEvent({ id: 'a b/c', t: now - 5, k: 'assistant', text: `token ${fake.github} ${'x'.repeat(5000)}`, extra: 'dropped', arg: 'ignored' }, now)
  assert.deepEqual(Object.keys(e).sort(), ['id', 'k', 't', 'text'])
  assert.equal(e.id, 'abc')
  assert.ok(e.text.length <= MAX_TEXT && !e.text.includes(fake.github))
  assert.equal(sanitizeEvent({ k: 'bogus', text: 'x' }, now), null)
  assert.equal(sanitizeEvent({ k: 'assistant', text: '' }, now), null)
  assert.equal(sanitizeEvent({ k: 'tool' }, now), null)
  assert.equal(sanitizeEvent('str', now), null)
  assert.equal(sanitizeEvent({ k: 'tool', name: 'Bash', arg: `run ${fake.openai}`, text: 'a tool has no text' }, now).arg, 'run [redacted]')
  assert.equal(sanitizeEvent({ k: 'tool', name: 'Bash', text: 'a tool has no text' }, now).text, undefined)
  assert.equal(sanitizeEvent({ k: 'user', text: 'hi', t: now + 10 * 86400_000 }, now).t, now, 'a future timestamp is clamped')
  assert.equal(sanitizeEvent({ k: 'user', text: 'hi', t: 'junk' }, now).t, now)
})

test('transcript path: CLAUDE_CONFIG_DIR, cwd with non-alphanumerics as -, and a scan for shortened project dirs', () => {
  const cfg = tmpDir('mesh-cfg-')
  const env = { CLAUDE_CONFIG_DIR: cfg }
  const sid = '11111111-2222-3333-4444-555555555555'
  assert.equal(transcriptPath(sid, 'C:\\Users\\me\\My Proj', env), path.join(cfg, 'projects', 'C--Users-me-My-Proj', `${sid}.jsonl`))
  assert.equal(transcriptPath('../evil', '/x', env), null)
  assert.equal(findTranscript(sid, '/x', env), null)
  fs.mkdirSync(path.join(cfg, 'projects', 'shortened-by-claude-abc123'), { recursive: true })
  const real = path.join(cfg, 'projects', 'shortened-by-claude-abc123', `${sid}.jsonl`)
  fs.writeFileSync(real, '')
  assert.equal(findTranscript(sid, '/very/long/cwd', env), real)
})

const line = (uuid, text, k = 'assistant') => JSON.stringify({ type: k, uuid, timestamp: new Date().toISOString(), message: { role: k, content: [{ type: 'text', text }] } }) + '\n'

test('tailer: backfills the recent end, then follows appends, waits for a partial line, survives truncation', () => {
  const dir = tmpDir('mesh-tail-')
  const file = path.join(dir, 's.jsonl')
  fs.writeFileSync(file, line('a1', 'one') + line('a2', 'two'))
  const tail = createTailer({ locate: () => file })
  assert.deepEqual(tail.poll().map(e => e.text), ['one', 'two'])
  assert.deepEqual(tail.poll(), [])

  const third = line('a3', 'three')
  fs.appendFileSync(file, third.slice(0, 20))
  assert.deepEqual(tail.poll(), [], 'half a line is not parsed')
  fs.appendFileSync(file, third.slice(20) + line('a4', 'four with ünïcödé 你好'))
  assert.deepEqual(tail.poll().map(e => e.text), ['three', 'four with ünïcödé 你好'])

  fs.writeFileSync(file, line('b1', 'after truncation'))
  assert.deepEqual(tail.poll().map(e => e.text), ['after truncation'])
})

test('tailer: the first poll only looks at the last backfillBytes and never emits a cut line; multi-byte characters survive chunking', () => {
  const dir = tmpDir('mesh-tail-')
  const file = path.join(dir, 's.jsonl')
  let body = ''
  for (let i = 0; i < 200; i++) body += line(`u${i}`, `message number ${i} 你好`)
  fs.writeFileSync(file, body)
  const tail = createTailer({ locate: () => file, backfillBytes: 4000, chunkBytes: 7 })
  const got = tail.poll()
  assert.ok(got.length > 5 && got.length < 100, `got ${got.length}`)
  assert.equal(got[got.length - 1].text, 'message number 199 你好')
  for (const e of got) assert.match(e.text, /^message number \d+ 你好$/)
})

test('tailer: a huge line is skipped, the next ones still arrive; a missing file is fine', () => {
  const dir = tmpDir('mesh-tail-')
  const file = path.join(dir, 's.jsonl')
  const tail = createTailer({ locate: () => (fs.existsSync(file) ? file : null), maxLineBytes: 10_000, chunkBytes: 4096 })
  assert.deepEqual(tail.poll(), [])
  fs.writeFileSync(file, line('a1', 'before') + line('big', 'B'.repeat(50_000)) + line('a2', 'after'))
  assert.deepEqual(tail.poll().map(e => e.text), ['before', 'after'])
})

test('feed: pushes new events and the status, batches, retries after a failure without losing events, heartbeats', async () => {
  const cfg = tmpDir('mesh-cfg-')
  const env = { CLAUDE_CONFIG_DIR: cfg }
  const sid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
  const file = transcriptPath(sid, '/work', env)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, line('a1', 'first'))
  const sent = []
  let fail = false, status = { status: 'busy' }, t = 1_000_000
  const feed = startActivityFeed({
    sessionId: sid, cwd: '/work', env, timers: false, now: () => t, readStatus: () => status,
    send: async p => { if (fail) throw new Error('hub down'); sent.push(p) },
  })
  await feed.tick()
  assert.equal(sent.length, 1)
  assert.deepEqual(sent[0].events.map(e => e.text), ['first'])
  assert.equal(sent[0].status, 'busy')

  await feed.tick()
  assert.equal(sent.length, 1, 'nothing new, nothing sent')

  status = { status: 'idle' }; t += 1500
  await feed.tick()
  assert.equal(sent.length, 2, 'a status change is pushed without events')
  assert.deepEqual([sent[1].events.length, sent[1].status], [0, 'idle'])

  fail = true; t += 1500
  fs.appendFileSync(file, line('a2', 'second'))
  await feed.tick()
  assert.equal(sent.length, 2)
  fs.appendFileSync(file, line('a3', 'third'))
  t += 100                     // inside the back-off window: not even tried
  await feed.tick()
  fail = false; t += 120_000
  await feed.tick()
  assert.deepEqual(sent[2].events.map(e => e.text), ['second', 'third'], 'events survived the outage, in order')

  t += 61_000
  await feed.tick()
  assert.equal(sent.length, 4, 'heartbeat after a quiet minute')
  assert.equal(sent[3].events.length, 0)

  for (let i = 0; i < 250; i++) fs.appendFileSync(file, line(`m${i}`, `bulk ${i}`))
  t += 1500
  await feed.tick()
  await feed.tick()
  await feed.tick()
  const bulk = sent.slice(4).flatMap(p => p.events.map(e => e.text))
  assert.equal(bulk.length, 250)
  assert.ok(sent.slice(4).every(p => p.events.length <= 100), 'batches of at most 100')
  feed.stop()
})

test('feed: with timers, a line written to the transcript reaches send within about a second', async () => {
  const cfg = tmpDir('mesh-cfg-')
  const env = { CLAUDE_CONFIG_DIR: cfg }
  const sid = 'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee'
  const file = transcriptPath(sid, '/work', env)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, line('a1', 'old'))
  const got = []
  const feed = startActivityFeed({ sessionId: sid, cwd: '/work', env, send: async p => { got.push(...p.events.map(e => e.text)) }, readStatus: () => null })
  try {
    const until = async (fn, ms) => { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) throw new Error('timeout'); await new Promise(r => setTimeout(r, 10)) } }
    await until(() => got.includes('old'), 2500)
    const wrote = Date.now()
    fs.appendFileSync(file, line('a2', 'live line'))
    await until(() => got.includes('live line'), 2500)
    assert.ok(Date.now() - wrote < 1500, `took ${Date.now() - wrote} ms`)
  } finally { feed.stop() }
})

// ---- subagent parent from meta.parentAgentId (a teammate spawned from inside a subagent has no toolUseId) ----

const P_SUB = 'a87af9409990252fa'
const C_SUB = 'abuild-phaseA-1346198d992139be'
function nestLayout(children) {
  const root = tmpDir('mesh-nest-')
  const main = path.join(root, 'sess-1.jsonl')
  const dir = path.join(root, 'sess-1', 'subagents')
  fs.mkdirSync(dir, { recursive: true })
  const at = new Date().toISOString()
  fs.writeFileSync(main, JSON.stringify({ type: 'assistant', uuid: 'm1', timestamp: at, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_P', name: 'Agent', input: { description: 'lead' } }] } }) + '\n')
  const put = (id, meta) => {
    fs.writeFileSync(path.join(dir, `agent-${id}.meta.json`), JSON.stringify(meta))
    fs.writeFileSync(path.join(dir, `agent-${id}.jsonl`), JSON.stringify({ type: 'assistant', uuid: `u-${id}`, timestamp: at, isSidechain: true, message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } }) + '\n')
  }
  put(P_SUB, { agentType: 'general-purpose', name: 'lead', toolUseId: 'toolu_P' })
  for (const [id, meta] of Object.entries(children)) put(id, { agentType: 'general-purpose', name: 'ha-1', taskKind: 'in_process_teammate', ...meta })
  return { main, events: () => createSubagentWatcher({ locate: () => main }).poll() }
}
const startOf = (events, sub) => events.find(e => e.ph === 'start' && e.sub === sub)

test('watcher: a teammate without toolUseId is nested under meta.parentAgentId (the parent sub aid)', () => {
  const L = nestLayout({ [C_SUB]: { spawnDepth: 1, parentAgentId: P_SUB } })
  const ev = L.events()
  assert.equal(startOf(ev, P_SUB).aid, 'toolu_P')
  assert.equal(startOf(ev, P_SUB).parent, undefined, 'the parent itself stays top level')
  assert.equal(startOf(ev, C_SUB).parent, 'toolu_P')
  assert.deepEqual(ev.filter(e => e.ph === 'link' && e.sub === C_SUB).map(e => e.parent), ['toolu_P'], 'reuses the link event')
})

test('watcher: parentAgentId naming an unknown sub is taken verbatim; toolUseId keeps priority; no / self / malformed parentAgentId = top level', () => {
  const L = nestLayout({
    ca: { spawnDepth: 1, parentAgentId: 'a0000000000000000' },
    cb: { spawnDepth: 0 },
    cc: { spawnDepth: 1, parentAgentId: 'cc' },
    cd: { spawnDepth: 1, parentAgentId: '../x' },
    ce: { spawnDepth: 1, parentAgentId: 123 },
    cf: { spawnDepth: 1, parentAgentId: P_SUB, toolUseId: 'toolu_P' },
  })
  const ev = L.events()
  assert.equal(startOf(ev, 'ca').parent, 'a0000000000000000')
  for (const id of ['cb', 'cc', 'cd', 'ce']) assert.equal('parent' in startOf(ev, id), false, id)
  assert.equal('parent' in startOf(ev, 'cf'), false, 'toolUseId (owned by main) wins over parentAgentId')
})

// ---- the context meter: a { k: 'ctx', tokens } event from the newest MAIN assistant usage ----

const usageLine = (uuid, usage, extra = {}) => JSON.stringify({ type: 'assistant', uuid, timestamp: new Date().toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: uuid }], usage }, ...extra }) + '\n'

test('ctx: contextTokens sums input + cache read + cache creation of a main assistant entry; sidechain, synthetic, error and usage-less entries give null', () => {
  const e = (usage, extra = {}, msg = {}) => ({ type: 'assistant', uuid: 'u1', timestamp: '2026-01-01T00:00:00Z', message: { role: 'assistant', content: [], usage, ...msg }, ...extra })
  assert.equal(contextTokens(e({ input_tokens: 5, cache_read_input_tokens: 90_000, cache_creation_input_tokens: 2_000, output_tokens: 999 })).tokens, 92_005, 'output tokens do not count')
  assert.equal(contextTokens(e({ input_tokens: 7 })).tokens, 7, 'missing fields count as 0')
  assert.equal(contextTokens(e({ input_tokens: 7 })).id, 'u1')
  assert.equal(contextTokens(e({ input_tokens: 7 }, { isSidechain: true })), null)
  assert.equal(contextTokens(e({ input_tokens: 7 }, { isApiErrorMessage: true })), null)
  assert.equal(contextTokens(e({ input_tokens: 7 }, {}, { model: '<synthetic>' })), null)
  assert.equal(contextTokens(e({ input_tokens: 0, cache_read_input_tokens: 0 })), null, 'all zero = unknown')
  assert.equal(contextTokens(e({ input_tokens: '7' })), null)
  assert.equal(contextTokens(e(undefined)), null)
  assert.equal(contextTokens({ type: 'user', message: { usage: { input_tokens: 7 } } }), null)
  assert.equal(contextTokens(null), null)
})

test('ctx: sanitizeEvent keeps only a bounded integer token count', () => {
  const ok = sanitizeEvent({ k: 'ctx', tokens: 92_005.4, id: 'ctx:a b:1', text: 'secret', sub: 'abc' }, Date.now())
  assert.deepEqual(Object.keys(ok).sort(), ['id', 'k', 't', 'tokens'])
  assert.equal(ok.tokens, 92_005)
  assert.equal(ok.id, 'ctx:ab:1')
  assert.equal(sanitizeEvent({ k: 'ctx', tokens: 0 }).tokens, 0)
  for (const bad of [-1, NaN, 'x', undefined, null, 1e12, Infinity]) assert.equal(sanitizeEvent({ k: 'ctx', tokens: bad }), null, String(bad))
})

test('ctx: the feed sends the newest main usage once; unchanged = no second event; a change sends again; sidechain and subagent entries never do; an emptied transcript clears it', async () => {
  const cfg = tmpDir('mesh-cfg-')
  const env = { CLAUDE_CONFIG_DIR: cfg }
  const sid = 'cccccccc-bbbb-cccc-dddd-eeeeeeeeeeee'
  const file = transcriptPath(sid, '/work', env)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, usageLine('a1', { input_tokens: 3, cache_read_input_tokens: 10_000 }) + usageLine('a2', { input_tokens: 4, cache_read_input_tokens: 80_000, cache_creation_input_tokens: 12_000, output_tokens: 50 }))
  const sent = []
  let t = 1_000_000
  const feed = startActivityFeed({ sessionId: sid, cwd: '/work', env, timers: false, now: () => t, readStatus: () => null, send: async p => { sent.push(...p.events) } })
  const ctx = () => sent.filter(e => e.k === 'ctx')
  await feed.tick()
  assert.deepEqual(ctx().map(e => e.tokens), [92_004], 'the newest of the two assistant entries')
  assert.equal(sent.filter(e => e.k === 'assistant').length, 2, 'the text events are unchanged')
  assert.equal(sanitizeEvent(ctx()[0]).tokens, 92_004, 'passes the hub gate')

  t += 1500; await feed.tick(); await feed.tick()
  assert.equal(ctx().length, 1, 'nothing changed: no second event')

  fs.appendFileSync(file, usageLine('a3', { input_tokens: 4, cache_read_input_tokens: 80_000, cache_creation_input_tokens: 12_000 }))
  t += 1500; await feed.tick()
  assert.equal(ctx().length, 1, 'a new entry with the same usage: no second event')

  fs.appendFileSync(file, usageLine('a4', { input_tokens: 1, cache_read_input_tokens: 312_000 }))
  t += 1500; await feed.tick()
  assert.deepEqual(ctx().map(e => e.tokens), [92_004, 312_001], 'changed usage sends the new value')

  fs.appendFileSync(file, usageLine('s1', { input_tokens: 999_999 }, { isSidechain: true }))
  t += 1500; await feed.tick()
  assert.equal(ctx().length, 2, 'a sidechain entry in the main file is ignored')

  // a subagent transcript (the watcher's own tailers) never produces one
  const dir = path.join(path.dirname(file), sid, 'subagents')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'agent-abc123.meta.json'), JSON.stringify({ agentType: 'Explore', description: 'look' }))
  fs.writeFileSync(path.join(dir, 'agent-abc123.jsonl'), usageLine('sub1', { input_tokens: 777_777 }, { isSidechain: true }))
  t += 1500; await feed.tick()
  assert.ok(sent.some(e => e.sub === 'abc123'), 'the subagent was read')
  assert.equal(ctx().length, 2, 'a subagent transcript emits no ctx event')
  assert.ok(!sent.some(e => e.k === 'ctx' && e.sub), 'and none carries a sub')

  // the transcript is replaced by one without an assistant usage: the meter is cleared
  fs.writeFileSync(file, JSON.stringify({ type: 'user', uuid: 'n1', timestamp: new Date().toISOString(), message: { role: 'user', content: 'hello' } }) + '\n')
  t += 1500; await feed.tick()
  assert.deepEqual(ctx().map(e => e.tokens), [92_004, 312_001, 0])
  feed.stop()
})

test('push batches: at most 100 events and BATCH_BYTES of JSON, always at least one event', () => {
  const long = i => ({ id: 'e' + i, t: i, k: 'assistant', text: '長'.repeat(MAX_TEXT) })      // ~48 KB of JSON each
  const q = Array.from({ length: 40 }, (_, i) => long(i))
  const b = takeBatch(q)
  assert.ok(b.length > 1 && b.length < q.length, `got ${b.length}`)
  assert.ok(Buffer.byteLength(JSON.stringify(b)) <= BATCH_BYTES)
  assert.deepEqual(b.map(e => e.id), q.slice(0, b.length).map(e => e.id), 'the front of the queue, in order')
  assert.equal(takeBatch([{ k: 'assistant', text: 'x'.repeat(BATCH_BYTES * 2) }]).length, 1, 'one oversized event still goes')
  assert.equal(takeBatch(Array.from({ length: 250 }, (_, i) => ({ k: 'tool', name: 'Read', t: i }))).length, 100, 'small events: the count bound')
  assert.deepEqual(takeBatch([]), [])
})

test('the feed sends long replies whole, in pushes under the hub body cap (768 KB), in order', async () => {
  const cfg = tmpDir('mesh-cfg-')
  const env = { CLAUDE_CONFIG_DIR: cfg }
  const sid = 'dddddddd-bbbb-cccc-dddd-eeeeeeeeeeee'
  const file = transcriptPath(sid, '/work', env)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, '')
  const pushes = []
  const feed = startActivityFeed({ sessionId: sid, cwd: '/work', env, timers: false, now: () => 1_000_000, readStatus: () => null, send: async p => { pushes.push(p) } })
  await feed.tick()
  const reply = i => `reply ${i} ` + '長訊息'.repeat(3000)          // 9000+ chars: was cut at 2000
  let lines = ''
  for (let i = 0; i < 40; i++) lines += JSON.stringify({ type: 'assistant', uuid: 'r' + i, timestamp: new Date().toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: reply(i) }] } }) + '\n'
  fs.appendFileSync(file, lines)
  const got = () => pushes.flatMap(p => p.events).filter(e => e.k === 'assistant')
  for (let n = 0; n < 50 && got().length < 40; n++) await feed.tick()
  feed.stop()
  assert.deepEqual(got().map(e => e.text), Array.from({ length: 40 }, (_, i) => reply(i)), 'every reply whole and in order')
  const sizes = pushes.map(p => Buffer.byteLength(JSON.stringify(p)))
  assert.ok(pushes.filter(p => p.events.some(e => e.k === 'assistant')).length > 1, 'the replies went in more than one push')
  assert.ok(Math.max(...sizes) < 768 * 1024, `largest push ${Math.max(...sizes)} bytes`)
  for (const e of got()) assert.equal(sanitizeEvent(e).text, e.text, 'the hub keeps the text whole')
})

test('a machine-typed [compact-continue] prompt is not the owner: no user event, typed at idle or queued in a turn', () => {
  const texts = ['[compact-continue] Compact done. Continue from the next step of the handoff without asking.',
    '<system-reminder>x</system-reminder>\n[compact-continue] Compact done. A message arrived during the checkpoint.']
  const queued = prompt => ({ type: 'attachment', uuid: 'q1', attachment: { type: 'queued_command', commandMode: 'prompt', origin: { kind: 'human' }, prompt } })
  for (const content of texts) {
    assert.deepEqual(entryToEvents({ type: 'user', uuid: 'u1', message: { role: 'user', content } }), [])
    assert.deepEqual(entryToEvents({ type: 'user', uuid: 'u2', message: { role: 'user', content: [{ type: 'text', text: content }] } }), [])
    assert.deepEqual(entryToEvents(queued(content)), [])
  }
  // text of the owner stays, also when it only names the tag
  for (const content of ['what does [compact-continue] do?', 'go on'])
    for (const entry of [{ type: 'user', uuid: 'u3', message: { role: 'user', content } }, queued(content)])
      assert.deepEqual(entryToEvents(entry).map(e => [e.k, e.text]), [['user', content]])
})

test('isHousekeepingPrompt: marks idle-checkpoint, keep-warm, /compact and compact-now, never [compact-continue]', () => {
  for (const s of [
    '[idle-checkpoint] save progress before idling',
    '  [keep-warm] ping',
    '/compact',
    '/compact-now',
    '<command-name>/compact</command-name>\n<command-message>compact</command-message>',
    '<command-message>compact</command-message>\n<command-name>/compact</command-name>',
    '<command-name>/compact-now</command-name>',
  ]) assert.equal(isHousekeepingPrompt(s), true, s)
  for (const s of [
    '[compact-continue] resume the refactor',
    'Please fix the bug',
    'Look at this: <command-name>/compact</command-name>',
    '<command-name>/clear</command-name>',
    '',
    null,
  ]) assert.equal(isHousekeepingPrompt(s), false, String(s))
})

test('feed housekeeping: a prompt typed into a running turn ends the mark, a checkpoint typed into a working turn sets none', async () => {
  const cfg = tmpDir('mesh-cfg-')
  const env = { CLAUDE_CONFIG_DIR: cfg }
  const sid = 'eeeeeeee-bbbb-cccc-dddd-ffffffffffff'
  const file = transcriptPath(sid, '/work', env)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, '')
  const sent = []
  let t = 1_000_000
  const feed = startActivityFeed({
    sessionId: sid, cwd: '/work', env, timers: false, now: () => t, readStatus: () => ({ status: 'busy' }),
    send: async p => { sent.push(p) },
  })
  const marked = async obj => {
    fs.appendFileSync(file, JSON.stringify({ timestamp: new Date(t).toISOString(), ...obj }) + '\n')
    t += 60_000
    await feed.tick()
    return sent.at(-1).housekeeping === true
  }
  const queued = (prompt, kind = 'human', extra = {}) => ({ type: 'attachment', uuid: `q${t}`, attachment: { type: 'queued_command', commandMode: 'prompt', origin: { kind }, prompt, ...extra } })
  const compacted = () => ({ type: 'system', subtype: 'compact_boundary', uuid: `s${t}`, compactMetadata: { trigger: 'manual' } })

  for (const p of ['[compact-continue] go on', 'fix the login page', [{ type: 'text', text: 'and this picture' }]]) {
    assert.equal(await marked(compacted()), true)
    assert.equal(await marked(queued(p)), false, JSON.stringify(p))
  }
  assert.equal(await marked(queued('[idle-checkpoint] checkpoint now')), false, 'the turn has real work in it')

  // still housekeeping: another checkpoint, a peer's message, a file attachment
  assert.equal(await marked(compacted()), true)
  assert.equal(await marked(queued('[keep-warm] say ok')), true)
  assert.equal(await marked(queued('[agent-mesh] Message m1', 'peer', { isMeta: true })), true)
  assert.equal(await marked({ type: 'attachment', uuid: 'f1', attachment: { type: 'file', prompt: 'x' } }), true)
  feed.stop()
})

test('feed housekeeping: marks idle-checkpoint, Skill compact-now, Bash compact-now.py, /compact, compact records; clears on [compact-continue]', async () => {
  const cfg = tmpDir('mesh-cfg-')
  const env = { CLAUDE_CONFIG_DIR: cfg }
  const sid = 'eeeeeeee-bbbb-cccc-dddd-eeeeeeeeeeee'
  const file = transcriptPath(sid, '/work', env)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, '')
  const sent = []
  let status = { status: 'busy' }, t = 1_000_000
  const feed = startActivityFeed({
    sessionId: sid, cwd: '/work', env, timers: false, now: () => t, readStatus: () => status,
    send: async p => { sent.push(p) },
  })
  const append = obj => fs.appendFileSync(file, JSON.stringify({ timestamp: new Date(t).toISOString(), ...obj }) + '\n')

  append({ type: 'user', uuid: 'u1', message: { role: 'user', content: '[idle-checkpoint] checkpoint now' } })
  status = { status: 'idle' }; t += 1500
  await feed.tick()
  assert.equal(sent.at(-1).housekeeping, true)

  // [compact-continue] starts a real owner turn and omits housekeeping
  status = { status: 'busy' }; t += 1500
  append({ type: 'user', uuid: 'u2', message: { role: 'user', content: '[compact-continue] keep working' } })
  await feed.tick()
  assert.equal('housekeeping' in sent.at(-1), false)

  // Skill compact-now marks the turn as housekeeping
  append({ type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'Skill', input: { skill: 'compact-now' } }] } })
  status = { status: 'idle' }; t += 1500
  await feed.tick()
  assert.equal(sent.at(-1).housekeeping, true)

  // Real prompt clears, then <command-name>/compact</command-name> marks again
  append({ type: 'user', uuid: 'u3', message: { role: 'user', content: 'normal question' } })
  status = { status: 'busy' }; t += 1500
  await feed.tick()
  assert.equal('housekeeping' in sent.at(-1), false)

  append({ type: 'user', uuid: 'u4', message: { role: 'user', content: '<command-name>/compact</command-name><command-args></command-args>' } })
  status = { status: 'idle' }; t += 1500
  await feed.tick()
  assert.equal(sent.at(-1).housekeeping, true)

  // Bash compact-now.py marks when run, and manual compact_boundary marks (auto does not)
  append({ type: 'user', uuid: 'u5', message: { role: 'user', content: 'another prompt' } })
  status = { status: 'busy' }; t += 1500
  await feed.tick()
  assert.equal('housekeeping' in sent.at(-1), false)
  append({ type: 'assistant', uuid: 'a2', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu2', name: 'Bash', input: { command: 'python3 ~/.claude/scripts/compact-now.py' } }] } })
  t += 1500
  await feed.tick()
  assert.equal(sent.at(-1).housekeeping, true)

  append({ type: 'user', uuid: 'u6', message: { role: 'user', content: '[compact-continue] after compact' } })
  t += 1500
  await feed.tick()
  assert.equal('housekeeping' in sent.at(-1), false)

  // Auto compact boundary, summary, and isCompactSummary entries do not mark
  append({ type: 'system', subtype: 'compact_boundary', uuid: 'sys_auto', compactMetadata: { trigger: 'auto' } })
  append({ type: 'summary', uuid: 'sum1', summary: 'compacted' })
  append({ type: 'user', uuid: 'ics1', isCompactSummary: true, message: { role: 'user', content: 'compact summary text' } })
  t += 1500
  await feed.tick()
  assert.equal('housekeeping' in sent.at(-1), false)

  // Manual compact boundary marks
  append({ type: 'system', subtype: 'compact_boundary', uuid: 'sys1', compactMetadata: { trigger: 'manual' } })
  t += 1500
  await feed.tick()
  assert.equal(sent.at(-1).housekeeping, true)

  // task-notification turn resets housekeeping to false
  append({ type: 'user', uuid: 'tn1', message: { role: 'user', content: '<task-notification><task-id>t1</task-id><status>completed</status><summary>done</summary></task-notification>' } })
  t += 1500
  await feed.tick()
  assert.equal('housekeeping' in sent.at(-1), false)

  // Pasted command-name text does not mark (and clears an active housekeeping flag)
  append({ type: 'system', subtype: 'compact_boundary', uuid: 'sys2', compactMetadata: { trigger: 'manual' } })
  t += 1500
  await feed.tick()
  assert.equal(sent.at(-1).housekeeping, true)
  append({ type: 'user', uuid: 'u_paste', message: { role: 'user', content: 'Why did <command-name>/compact</command-name> happen?' } })
  t += 1500
  await feed.tick()
  assert.equal('housekeeping' in sent.at(-1), false)

  // Inspecting compact-now.py via cat/grep/git diff/sed does not mark; executing it with python3 --continue marks
  for (const cmd of [
    'cat ~/.claude/bin/compact-now.py',
    'grep -n compact ~/.claude/bin/compact-now.py',
    'git diff ~/.claude/bin/compact-now.py',
    'sed -n 1,20p ~/.claude/bin/compact-now.py',
  ]) {
    append({ type: 'assistant', uuid: `ac_${cmd}`, message: { role: 'assistant', content: [{ type: 'tool_use', id: `tuc_${cmd}`, name: 'Bash', input: { command: cmd } }] } })
    t += 1500
    await feed.tick()
    assert.equal('housekeeping' in sent.at(-1), false, cmd)
  }
  append({ type: 'assistant', uuid: 'a_run', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_run', name: 'Bash', input: { command: 'python3 ~/.claude/bin/compact-now.py --continue' } }] } })
  t += 1500
  await feed.tick()
  assert.equal(sent.at(-1).housekeeping, true)

  append({ type: 'user', uuid: 'u7', message: { role: 'user', content: '[compact-continue] resumed' } })
  status = { status: 'idle' }; t += 1500
  await feed.tick()
  assert.equal('housekeeping' in sent.at(-1), false)
  feed.stop()
})
