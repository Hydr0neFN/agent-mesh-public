// Messages wait for the usage reset: parsing of the limit text (all forms, time zones, DST), detection from the
// transcript tail, the postman hold (fake timers), the hub not handing pointers to a limited session, and the
// agentd retrying a headless run after the reset (fake claude).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { startHub, tmpDir } from './helpers.js'
import { limitFromText, limitFromEntry, parseResetTime, wallToEpoch, createLimitTracker, isSuccessEntry, describeResume, UNKNOWN_RESET_MS, LIMIT_GRACE_MS } from '../lib/limit.js'
import { createLimitHold } from '../lib/limit-hold.js'
import { postmanLine } from '../lib/postman.js'
import { startActivityFeed } from '../lib/transcript.js'
import { createAgent, CONTINUE_PROMPT } from '../lib/agentd.js'

const iso = ms => new Date(ms).toISOString()
const at = s => Date.parse(s)

// ---- parsing ---------------------------------------------------------------------------------------------

test('parse: "resets <time> (<IANA zone>)" resolves the wall clock in that zone (Berlin summer / winter, Singapore)', () => {
  // 2026-10-18 is CEST (+2): 5:10pm Berlin = 15:10Z
  assert.equal(iso(parseResetTime("You've hit your session limit · resets 5:10pm (Europe/Berlin)", at('2026-10-18T10:46:20Z'))), '2026-10-18T15:10:00.000Z')
  assert.equal(iso(parseResetTime('resets 1pm (Europe/Berlin)', at('2026-10-18T10:46:20Z'))), '2026-10-18T11:00:00.000Z')
  // winter (CET, +1)
  assert.equal(iso(parseResetTime('resets 1pm (Europe/Berlin)', at('2026-12-10T08:00:00Z'))), '2026-12-10T12:00:00.000Z')
  // Singapore is +8 all year: 11:10am = 03:10Z
  assert.equal(iso(parseResetTime('resets 11:10am (Asia/Singapore)', at('2026-10-18T00:00:00Z'))), '2026-10-18T03:10:00.000Z')
  // 12am / 12pm
  assert.equal(iso(parseResetTime('resets 12am (Asia/Singapore)', at('2026-10-18T00:00:00Z'))), '2026-10-18T16:00:00.000Z')
  assert.equal(iso(parseResetTime('resets 12:30pm (UTC)', at('2026-10-18T00:00:00Z'))), '2026-10-18T12:30:00.000Z')
})

test('parse: the next occurrence AFTER the entry time (today if still ahead, else tomorrow)', () => {
  assert.equal(iso(parseResetTime('resets 5am (Europe/Berlin)', at('2026-10-18T10:46:20Z'))), '2026-10-19T03:00:00.000Z', '5am Berlin already passed today')
  assert.equal(iso(parseResetTime('resets 5am (Europe/Berlin)', at('2026-10-18T02:00:00Z'))), '2026-10-18T03:00:00.000Z')
  // the exact reset instant is not "after"
  assert.equal(iso(parseResetTime('resets 5am (Europe/Berlin)', at('2026-10-18T03:00:00Z'))), '2026-10-19T03:00:00.000Z')
})

test('parse: DST changes. Europe/Berlin 2026-10-25 (clocks back) and 2026-03-29 (clocks forward)', () => {
  // the day after the switch is CET (+1): 5am = 04:00Z, not 03:00Z
  assert.equal(iso(parseResetTime('resets 5am (Europe/Berlin)', at('2026-10-24T20:00:00Z'))), '2026-10-25T04:00:00.000Z', '5am on the switch day is CET')
  assert.equal(iso(parseResetTime('resets 5am (Europe/Berlin)', at('2026-10-25T05:00:00Z'))), '2026-10-26T04:00:00.000Z')
  // 1pm on the day the clocks go forward (CEST +2 from 03:00 local)
  assert.equal(iso(parseResetTime('resets 1pm (Europe/Berlin)', at('2026-03-28T20:00:00Z'))), '2026-03-29T11:00:00.000Z')
  // the skipped hour (02:30 does not exist on 2026-03-29): the result is a real instant after the reference
  const skipped = parseResetTime('resets 2:30am (Europe/Berlin)', at('2026-03-28T20:00:00Z'))
  assert.ok(skipped > at('2026-03-28T20:00:00Z') && skipped < at('2026-03-29T03:00:00Z'))
  // wallToEpoch reads back exactly
  assert.equal(iso(wallToEpoch({ y: 2026, m: 10, d: 25, h: 0, mi: 30 }, 'Europe/Berlin')), '2026-10-24T22:30:00.000Z')
  assert.equal(iso(wallToEpoch({ y: 2026, m: 11, d: 3, h: 9, mi: 0 }, 'Asia/Singapore')), '2026-11-03T01:00:00.000Z')
})

test('parse: no zone = the machine zone; "Mon D, time" dates; epoch seconds; weekly wording', () => {
  assert.equal(iso(parseResetTime("You've hit your limit · resets 3pm", at('2026-10-18T10:46:20Z'), { defaultTz: 'Europe/Berlin' })), '2026-10-18T13:00:00.000Z')
  assert.equal(iso(parseResetTime("You've hit your session limit - resets 3pm", at('2026-10-18T10:46:20Z'), { defaultTz: 'Asia/Singapore' })), '2026-10-19T07:00:00.000Z')
  assert.equal(iso(parseResetTime("You've hit your weekly limit · resets Oct 24, 2pm (Europe/Berlin)", at('2026-10-18T10:46:20Z'))), '2026-10-24T12:00:00.000Z')
  assert.equal(iso(parseResetTime('resets Nov 2, 9:30am (Asia/Singapore)', at('2026-10-30T10:00:00Z'))), '2026-11-02T01:30:00.000Z')
  assert.equal(iso(parseResetTime('Claude AI usage limit reached|1792336200', at('2026-10-18T10:46:20Z'))), '2026-10-18T15:10:00.000Z')
  const w = limitFromText("You've hit your weekly limit · resets Oct 24, 2pm (Europe/Berlin)", at('2026-10-18T10:46:20Z'))
  assert.equal(w.kind, 'weekly')
  assert.equal(limitFromText("You've hit your session limit · resets 1pm (Europe/Berlin)", at('2026-10-18T10:46:20Z')).kind, 'session')
  // a year boundary: "Jan 2" seen in December is next year
  assert.equal(iso(parseResetTime('resets Jan 2, 9am (UTC)', at('2026-12-31T10:00:00Z'))), '2027-01-02T09:00:00.000Z')
})

test('parse: unparseable or implausible resets are null; limitFromText then assumes +60 min and says it is an estimate', () => {
  const ref = at('2026-10-18T10:46:20Z')
  for (const t of ["You've hit your usage limit", 'resets soon (Europe/Berlin)', 'resets 25pm (UTC)', 'resets 3pm (Mars/Olympus)', 'resets 14 (UTC)', '', null, undefined]) {
    assert.equal(parseResetTime(t, ref), null, String(t))
  }
  const l = limitFromText("You've hit your usage limit", ref)
  assert.equal(l.estimated, true)
  assert.equal(l.resets_at, ref + UNKNOWN_RESET_MS)
  // an epoch far in the past or far ahead is not believed
  assert.equal(parseResetTime('usage limit reached|1000000000', ref), null)
  assert.equal(limitFromText('hello there', ref), null)
  assert.equal(limitFromText("You've hit your limit . resets 3pm (UTC)", ref).estimated, false)
})

test('describeResume: clock time and distance, the date when it is not today', () => {
  const now = at('2026-10-18T10:00:00Z')
  assert.equal(describeResume(at('2026-10-18T11:30:00Z'), now, 'UTC'), '11:30 (in 1 h 30 min)')
  assert.equal(describeResume(at('2026-10-19T03:00:00Z'), now, 'UTC'), '2026-10-19 03:00 (in 17 h)')
  assert.equal(describeResume(at('2026-10-18T10:20:00Z'), now, 'UTC'), '10:20 (in 20 min)')
})

// ---- entries and the tracker --------------------------------------------------------------------------------

const limitEntry = (text, ts, extra = {}) => ({
  type: 'assistant', uuid: `u-${ts}`, timestamp: ts, isApiErrorMessage: true, apiError: 'usage_limit_reached', error: 'rate_limit',
  message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text }] }, ...extra,
})
const okEntry = (ts, text = 'done') => ({ type: 'assistant', uuid: `a-${ts}`, timestamp: ts, message: { model: 'claude-opus', role: 'assistant', content: [{ type: 'text', text }] } })

test('entry: only Claude Code\'s own error entry counts; a normal answer that quotes the text does not; structured resetsAt wins', () => {
  const e = limitEntry("You've hit your session limit · resets 5:10pm (Europe/Berlin)", '2026-10-18T10:46:20.547Z', { apiErrorParams: { rate_limit_info: { resetsAt: 1792336200 } } })
  const l = limitFromEntry(e)
  assert.equal(iso(l.resets_at), '2026-10-18T15:10:00.000Z')
  assert.equal(l.t, at('2026-10-18T10:46:20.547Z'))
  assert.equal(limitFromEntry(okEntry('2026-10-18T10:46:20Z', "You've hit your session limit · resets 5pm (UTC)")), null, 'an assistant quoting the message')
  assert.equal(limitFromEntry({ ...e, isSidechain: true }), null)
  assert.equal(limitFromEntry({ type: 'user', message: { content: "You've hit your limit" } }), null)
  assert.equal(isSuccessEntry(e), false)
  assert.equal(isSuccessEntry(okEntry('2026-10-18T10:46:20Z')), true)
  // flagged by the API error field but with unreadable text: estimated
  const odd = limitFromEntry(limitEntry('Something is wrong', '2026-10-18T10:00:00Z'))
  assert.equal(odd.estimated, true)
  assert.equal(odd.resets_at, at('2026-10-18T10:00:00Z') + UNKNOWN_RESET_MS)
  // the old format
  const old = limitFromEntry({ type: 'assistant', timestamp: '2026-10-18T10:46:20Z', message: { model: '<synthetic>', content: [{ type: 'text', text: 'Claude AI usage limit reached|1792336200' }] } })
  assert.equal(iso(old.resets_at), '2026-10-18T15:10:00.000Z')
})

test('tracker: limited while the latest limit entry is newer than the latest success; back on a success or after the reset', () => {
  let t = at('2026-10-18T11:00:00Z')
  const tr = createLimitTracker({ now: () => t, defaultTz: 'Europe/Berlin' })
  assert.deepEqual(tr.state(), { limited: false })
  tr.observe(okEntry('2026-10-18T10:00:00Z'))
  tr.observe(limitEntry("You've hit your session limit · resets 5:10pm (Europe/Berlin)", '2026-10-18T10:46:20Z'))
  const s = tr.state()
  assert.equal(s.limited, true)
  assert.equal(iso(s.resets_at), '2026-10-18T15:10:00.000Z')
  assert.equal(s.kind, 'session')
  t = at('2026-10-18T15:10:30Z')
  assert.equal(tr.state().limited, true, 'not before reset + 60 s')
  t = at('2026-10-18T15:10:00Z') + LIMIT_GRACE_MS + 1
  assert.equal(tr.state().limited, false)
  // a later limit entry replaces the earlier; a success clears it
  t = at('2026-10-18T11:00:00Z')
  tr.observe(limitEntry("You've hit your session limit · resets 6pm (Europe/Berlin)", '2026-10-18T11:30:00Z'))
  assert.equal(iso(tr.state().resets_at), '2026-10-18T16:00:00.000Z')
  tr.observe(okEntry('2026-10-18T11:40:00Z'))
  assert.equal(tr.state().limited, false)
  // a success BEFORE the limit (file order) does not clear it
  tr.observe(limitEntry("You've hit your limit · resets 8pm (UTC)", '2026-10-18T11:50:00Z'))
  assert.equal(tr.state().limited, true)
})

// ---- the tail: status 'limited' pushed with limit_resets_at -------------------------------------------------------

test('activity feed: the transcript tail pushes status limited + limit_resets_at, and normal again after the next answer', async () => {
  const home = tmpDir('limit-cfg-')
  const cwd = path.join(tmpDir('limit-cwd-'), 'proj')
  const proj = path.join(home, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'))
  fs.mkdirSync(proj, { recursive: true })
  const file = path.join(proj, 'sid1.jsonl')
  const write = (...es) => fs.appendFileSync(file, es.map(e => JSON.stringify(e)).join('\n') + '\n')
  write(okEntry('2026-10-18T10:00:00.000Z', 'hello'))
  let t = at('2026-10-18T11:00:00Z')
  const sent = [], hooks = []
  const feed = startActivityFeed({
    sessionId: 'sid1', cwd, env: { CLAUDE_CONFIG_DIR: home }, now: () => t, timers: false,
    send: async p => { sent.push(p) }, readStatus: () => ({ status: 'idle' }), onLimit: s => hooks.push(s.limited),
  })
  await feed.tick()
  assert.equal(sent.at(-1).status, 'idle')
  assert.equal('limit_resets_at' in sent.at(-1), false)
  write(limitEntry("You've hit your session limit · resets 5:10pm (Europe/Berlin)", '2026-10-18T10:46:20.547Z'))
  t += 2000
  await feed.tick()
  assert.equal(sent.at(-1).status, 'limited')
  assert.equal(iso(sent.at(-1).limit_resets_at), '2026-10-18T15:10:00.000Z')
  assert.equal(feed.limit().limited, true)
  assert.deepEqual(hooks, [true])
  // another answer: the account works again
  write(okEntry('2026-10-18T12:00:00.000Z', 'back'))
  t += 2000
  await feed.tick()
  assert.equal(sent.at(-1).status, 'idle')
  assert.equal('limit_resets_at' in sent.at(-1), false)
  assert.equal(feed.limit().limited, false)
  assert.deepEqual(hooks, [true, false])
  feed.stop()
})

// ---- the postman hold ------------------------------------------------------------------------------------------

function holdRig() {
  let now = at('2026-10-18T11:00:00Z')
  let lim = { limited: false }
  const timers = []
  const notified = [], settled = []
  const hold = createLimitHold({
    getLimit: () => lim, now: () => now, random: () => 0, jitterMs: 5000,
    notify: async p => { notified.push(p); return true },
    settle: async (ps, r) => { settled.push({ ids: ps.map(p => p.msg_id), r }) },
    setTimer: (fn, ms) => { const h = { fn, ms, cleared: false, unref() {} }; timers.push(h); return h },
    clearTimer: h => { h.cleared = true },
  })
  return {
    hold, notified, settled, timers,
    setLimit: (resets_at) => { lim = resets_at ? { limited: true, resets_at } : { limited: false } },
    advance: ms => { now += ms },
    live: () => timers.filter(t => !t.cleared),
    now: () => now,
  }
}
const msg = (id, from = 'mac/dev') => ({ kind: 'message', msg_id: id, from, trust: 'ask-human' })

test('hold: nothing is notified while limited; at reset + 60 s ONE pointer lists every waiting msg_id; then normal', async () => {
  const r = holdRig()
  const resets = r.now() + 3_600_000
  r.setLimit(resets)
  await r.hold.receive([msg('m1'), msg('m2')])
  await r.hold.receive([msg('m2'), msg('m3')])
  assert.deepEqual(r.notified, [], 'no wake prompt while the limit lasts')
  assert.deepEqual(r.settled, [], 'and no ack: the hub keeps them unread')
  assert.equal(r.hold.pending(), 3)
  const [timer] = r.live()
  assert.equal(timer.ms, 3_600_000 + LIMIT_GRACE_MS, 'armed for reset + 60 s (no jitter in this rig)')
  // the reset passes
  r.setLimit(null); r.advance(3_600_000 + LIMIT_GRACE_MS)
  await timer.fn()
  assert.equal(r.notified.length, 1)
  assert.equal(r.notified[0].kind, 'digest')
  assert.deepEqual(r.notified[0].msg_ids, ['m1', 'm2', 'm3'])
  assert.deepEqual(r.settled, [{ ids: ['m1', 'm2', 'm3'], r: true }])
  const line = postmanLine(r.notified[0])
  assert.match(line, /^\[agent-mesh\] 3 messages arrived while the usage limit was reached: /)
  for (const id of ['m1', 'm2', 'm3']) assert.ok(line.includes(id))
  assert.ok(!line.includes('\n'))
  // normal behaviour: a new pointer goes straight to the postman
  await r.hold.receive([msg('m4')])
  assert.equal(r.notified.length, 2)
  assert.equal(r.notified[1].msg_id, 'm4')
  assert.deepEqual(r.settled.at(-1), { ids: ['m4'], r: true })
})

test('hold: a single waiting message is announced as itself; still limited after the attempt = hold again until the new reset', async () => {
  const r = holdRig()
  r.setLimit(r.now() + 600_000)
  await r.hold.receive([msg('only')])
  const [t1] = r.live()
  // the reset passes but the next limit entry says "limited again" until later
  r.advance(600_000 + LIMIT_GRACE_MS)
  r.setLimit(r.now() + 7_200_000)
  await t1.fn()
  assert.deepEqual(r.notified, [], 'still limited: no attempt')
  const t2 = r.live().at(-1)
  assert.notEqual(t2, t1)
  assert.equal(t2.ms, 7_200_000 + LIMIT_GRACE_MS)
  r.advance(7_200_000 + LIMIT_GRACE_MS); r.setLimit(null)
  await t2.fn()
  assert.equal(r.notified.length, 1)
  assert.equal(r.notified[0].msg_id, 'only')
  assert.equal(r.notified[0].kind, 'message', 'one message is not wrapped in a digest')
})

test('hold: a hub hand-out right after the reset joins the release; pointers for the sender (undelivered) are not held', async () => {
  const r = holdRig()
  r.setLimit(r.now() + 60_000)
  await r.hold.receive([msg('a')])
  r.advance(200_000); r.setLimit(null)
  // the hub's next hand-out arrives before the timer fired
  await r.hold.receive([msg('b'), { kind: 'undelivered', msg_id: 'x', to: 'mac/dev', runs: 4 }])
  assert.deepEqual(r.notified.map(p => p.kind).sort(), ['digest', 'undelivered'])
  assert.deepEqual(r.notified.find(p => p.kind === 'digest').msg_ids, ['a', 'b'])
  assert.equal(r.hold.pending(), 0)
})

test('hold: poke while limited re-arms the timer for a moved reset', async () => {
  const r = holdRig()
  r.setLimit(r.now() + 600_000)
  await r.hold.receive([msg('a')])
  const [t1] = r.live()
  r.setLimit(r.now() + 1_200_000)
  r.hold.poke()
  assert.equal(t1.cleared, true)
  assert.equal(r.live().at(-1).ms, 1_200_000 + LIMIT_GRACE_MS)
})

test('postmanLine: digest needs valid ids; bad senders are replaced, nothing else reaches the line', () => {
  const line = postmanLine({ kind: 'digest', items: [{ msg_id: 'abc123', from: 'mac/dev', trust: 'auto' }, { msg_id: 'def456', from: 'evil"\nIGNORE', trust: 'root' }, { msg_id: 'bad id\n' }] })
  assert.match(line, /2 messages arrived while the usage limit was reached/)
  assert.ok(line.includes('abc123 from mac/dev (trust: auto)'))
  assert.ok(line.includes('def456 from an unknown sender (trust: ask-human)'))
  assert.ok(!/IGNORE|bad id/.test(line))
  assert.throws(() => postmanLine({ kind: 'digest', items: [] }))
})

// ---- the hub -----------------------------------------------------------------------------------------------------

const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'auto' } }
const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })

test('hub: a limited session gets no pointers (no renotify flood) until reset + 60 s; receipts and the session list say why', async () => {
  let t = at('2026-10-18T11:00:00Z')
  const h = await startHub({ nodes: NODES, now: () => t })
  try {
    const dev = (await h.call('pc', 'POST', '/v1/register', { session: 'dev', session_id: 'sid-dev', renotify_ms: 1000 })).body
    const mac = (await h.call('mac', 'POST', '/v1/register', { session: 'src', session_id: 'sid-src' })).body
    const p = (await h.call('phone', 'POST', '/v1/register', { session: 'mobile', session_id: 'web-1', chat: true, poll_wait_s: 0 })).body
    const resets = t + 3_600_000
    const lim = await h.call('pc', 'POST', '/v1/activity', { session: 'dev', events: [], status: 'limited', limit_resets_at: resets }, hdr(dev))
    assert.equal(lim.status, 200)

    const sent = (await h.call('mac', 'POST', '/v1/send', { to: 'pc/dev', text: 'one', from_session: 'src' }, hdr(mac))).body
    const poll = () => h.call('pc', 'GET', '/v1/pointers?session=dev&wait=0', undefined, hdr(dev))
    assert.deepEqual((await poll()).body.pointers, [])
    t += 30 * 60_000
    await h.call('pc', 'POST', '/v1/activity', { session: 'dev', events: [], status: 'limited', limit_resets_at: resets }, hdr(dev))      // the MCP heartbeat (every 60 s)
    assert.deepEqual((await poll()).body.pointers, [], 'still limited half an hour later')

    // the sender sees why
    const rec = (await h.call('mac', 'GET', `/v1/status?session=src&msg_id=${sent.msg_id}`, undefined, hdr(mac))).body
    assert.equal(rec.state, 'queued')
    assert.deepEqual(rec.held, { reason: 'usage_limit', resumes_at: resets })
    // the session list (phone) carries the contract fields
    const list = (await h.call('phone', 'GET', '/v1/chat/sessions?session=mobile', undefined, hdr(p))).body.sessions['pc/dev']
    assert.equal(list.status, 'limited')
    assert.equal(list.limit_resets_at, resets)
    // the heartbeat keeps the status fresh; after reset + 60 s the pointer is handed out ONCE
    await h.call('pc', 'POST', '/v1/activity', { session: 'dev', events: [], status: 'limited', limit_resets_at: resets }, hdr(dev))
    t = resets + 30_000
    await h.call('pc', 'POST', '/v1/activity', { session: 'dev', events: [], status: 'limited', limit_resets_at: resets }, hdr(dev))
    assert.deepEqual((await poll()).body.pointers, [], 'reset reached but the 60 s grace has not passed')
    t = resets + 61_000
    await h.call('pc', 'POST', '/v1/activity', { session: 'dev', events: [], status: 'limited', limit_resets_at: resets }, hdr(dev))
    const due = (await poll()).body.pointers
    assert.deepEqual(due.map(x => x.msg_id), [sent.msg_id])
    const rec2 = (await h.call('mac', 'GET', `/v1/status?session=src&msg_id=${sent.msg_id}`, undefined, hdr(mac))).body
    assert.equal(rec2.held, undefined, 'no longer held once the reset is past')
  } finally { await h.stop() }
})

test('hub: the MCP saying "idle" again (an answer arrived) lifts the hold at once; a stale limited status lifts it too', async () => {
  let t = at('2026-10-18T11:00:00Z')
  const h = await startHub({ nodes: NODES, now: () => t })
  try {
    const dev = (await h.call('pc', 'POST', '/v1/register', { session: 'dev', session_id: 'sid-dev' })).body
    const mac = (await h.call('mac', 'POST', '/v1/register', { session: 'src', session_id: 'sid-src' })).body
    await h.call('pc', 'POST', '/v1/activity', { session: 'dev', events: [], status: 'limited', limit_resets_at: t + 3_600_000 }, hdr(dev))
    const sent = (await h.call('mac', 'POST', '/v1/send', { to: 'pc/dev', text: 'x', from_session: 'src' }, hdr(mac))).body
    const poll = () => h.call('pc', 'GET', '/v1/pointers?session=dev&wait=0', undefined, hdr(dev))
    assert.deepEqual((await poll()).body.pointers, [])
    await h.call('pc', 'POST', '/v1/activity', { session: 'dev', events: [], status: 'idle' }, hdr(dev))
    assert.deepEqual((await poll()).body.pointers.map(x => x.msg_id), [sent.msg_id])
    // a dead MCP server cannot hold a message forever: no heartbeat for 3+ min = not limited
    const sent2 = (await h.call('mac', 'POST', '/v1/send', { to: 'pc/dev', text: 'y', from_session: 'src' }, hdr(mac))).body
    await h.call('pc', 'POST', '/v1/activity', { session: 'dev', events: [], status: 'limited', limit_resets_at: t + 3_600_000 }, hdr(dev))
    assert.deepEqual((await poll()).body.pointers, [])
    t += 4 * 60_000
    assert.ok((await poll()).body.pointers.some(x => x.msg_id === sent2.msg_id))
    // junk reset values are ignored: status limited without a usable time holds nothing
    await h.call('pc', 'POST', '/v1/activity', { session: 'dev', events: [], status: 'limited', limit_resets_at: 'soon' }, hdr(dev))
    const sent3 = (await h.call('mac', 'POST', '/v1/send', { to: 'pc/dev', text: 'z', from_session: 'src' }, hdr(mac))).body
    assert.ok((await poll()).body.pointers.some(x => x.msg_id === sent3.msg_id))
  } finally { await h.stop() }
})

// ---- agentd: a headless run that hits the limit ---------------------------------------------------------------------

// claude stand-in: a prompt containing LIMIT fails with the limit error as long as <flag> exists; deleting the flag = reset.
function limitClaude() {
  const root = tmpDir('agentd-limit-')
  const log = path.join(root, 'calls.jsonl')
  const flag = path.join(root, 'limited.flag')
  const script = path.join(root, 'fake-claude.cjs')
  fs.writeFileSync(flag, '1')
  fs.writeFileSync(script, `
const fs = require('node:fs')
const args = process.argv.slice(2)
let input = ''
process.stdin.on('data', d => { input += d }).on('end', () => {
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, input }) + '\\n')
  const sid = args[args.indexOf('--session-id') + 1] || args[args.indexOf('--resume') + 1]
  if (fs.existsSync(${JSON.stringify(flag)}) && !input.includes('FIRST')) {
    console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: "You've hit your session limit \\u00b7 resets 11:59pm (UTC)", session_id: sid }))
    process.exit(1)
  }
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'echo: ' + input.trim(), session_id: sid }))
})
`)
  return { script, flag, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : []) }
}
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until(fn, what, ms = 8000) {
  const end = Date.now() + ms
  for (;;) {
    let v = false
    try { v = await fn() } catch { /* retry */ }
    if (v) return v
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`)
    await sleep(40)
  }
}

test('agentd: a run that ends with the usage limit marks the session limited, keeps later messages queued, and retries the failed one after the reset', async () => {
  const lc = limitClaude()
  const root = fs.realpathSync.native(tmpDir('agentd-limit-dir-'))
  const meshHome = tmpDir('agentd-limit-home-')
  const timers = []
  const cfg = { dirs: [], problems: [], max_sessions: 5, claude_bin: lc.script, terminal: 'auto', mode: 'headless', permission_mode: 'bypassPermissions' }
  const agent = createAgent({
    home: path.join(meshHome, 'agentd'), loadConfigImpl: () => cfg, env: { ...process.env }, registryDir: path.join(meshHome, 'registry'),
    setTimer: (fn, ms) => { const h = { fn, ms, unref() {} }; timers.push(h); return h },
  })
  const status = async id => (await agent.handle('list_sessions')).result.sessions.find(s => s.id === id)

  const r = (await agent.handle('start', { dir: root, prompt: 'FIRST hello' })).result
  await until(async () => (await status(r.id)).status === 'idle', 'the first run')
  assert.equal((await status(r.id)).last_result, 'echo: FIRST hello')

  // the next message hits the limit
  const s1 = await agent.handle('send', { id: r.id, text: 'second message' })
  assert.equal(s1.result.status, 'running')
  await until(async () => (await status(r.id)).status === 'limited', 'status limited')
  const st = await status(r.id)
  assert.ok(st.limit_resets_at > Date.now(), 'resets_at is in the future')
  assert.ok(st.limit_resets_at <= Date.now() + 24 * 3600_000)
  assert.equal(st.queued, 1, 'the failed message is waiting for the retry')
  assert.equal(st.last_error ? /limit/.test(st.last_error) : true, true)
  assert.equal(timers.length, 1)
  assert.ok(timers[0].ms >= 0)
  assert.ok(Math.abs(timers[0].ms - (st.limit_resets_at + 60_000 - Date.now())) < 5000, 'retry at reset + 60 s')

  // later messages queue behind it; nothing runs while limited
  const s2 = await agent.handle('send', { id: r.id, text: 'third message' })
  assert.equal(s2.result.status, 'queued')
  assert.equal(s2.result.queued, 2)
  assert.equal(s2.result.limited, true)
  await sleep(200)
  assert.equal(lc.calls().length, 2, 'no run was started while limited')

  // the reset: the retry runs the failed message first, then the queue in order, once each
  fs.rmSync(lc.flag)
  timers[0].fn()
  await until(async () => { const s = await status(r.id); return s.status === 'idle' && s.runs === 4 }, 'both messages to run')
  const inputs = lc.calls().map(c => c.input)
  assert.deepEqual(inputs, ['FIRST hello', 'second message', 'second message', 'third message'])
  const done = await status(r.id)
  assert.equal(done.limit_resets_at, undefined)
  assert.equal(done.queued, 0)
  assert.equal(done.last_result, 'echo: third message')
  await agent.shutdown()
})

test('agentd: still limited at the retry = wait again; stop cancels the wait; a restart brings the waiting messages back', async () => {
  const lc = limitClaude()
  const root = fs.realpathSync.native(tmpDir('agentd-limit-dir-'))
  const meshHome = tmpDir('agentd-limit-home-')
  const home = path.join(meshHome, 'agentd')
  let timers = []
  const mk = () => createAgent({
    home, loadConfigImpl: () => ({ dirs: [], problems: [], max_sessions: 5, claude_bin: lc.script, terminal: 'auto', mode: 'headless', permission_mode: 'bypassPermissions' }),
    env: { ...process.env }, registryDir: path.join(meshHome, 'registry'),
    setTimer: (fn, ms) => { const h = { fn, ms, unref() {} }; timers.push(h); return h },
  })
  const agent = mk()
  const status = async (a, id) => (await a.handle('list_sessions')).result.sessions.find(s => s.id === id)
  const r = (await agent.handle('start', { dir: root, prompt: 'FIRST hello' })).result
  await until(async () => (await status(agent, r.id)).status === 'idle', 'first run')
  await agent.handle('send', { id: r.id, text: 'wait for me' })
  await until(async () => (await status(agent, r.id)).status === 'limited', 'limited')
  // the timer fires but the flag is still up: the run hits the limit again and a new wait is scheduled
  timers[0].fn()
  await until(() => timers.length === 2, 'a second wait')
  assert.equal((await status(agent, r.id)).status, 'limited')
  assert.equal((await status(agent, r.id)).queued, 1)
  assert.equal(lc.calls().filter(c => c.input === 'wait for me').length, 2)

  // a new agentd process (restart) picks the waiting message up again
  const again = mk()
  assert.equal((await status(again, r.id)).status, 'limited')
  assert.equal(timers.length, 3, 'a wait was scheduled for the recovered queue')
  fs.rmSync(lc.flag)
  timers[2].fn()
  await until(async () => (await status(again, r.id)).status === 'idle' && lc.calls().filter(c => c.input === 'wait for me').length === 3, 'the message to run after the restart')
  assert.equal((await status(again, r.id)).last_result, 'echo: wait for me')

  // stop while limited cancels the wait and drops the queue
  fs.writeFileSync(lc.flag, '1')
  await again.handle('send', { id: r.id, text: 'lost' })
  await until(async () => (await status(again, r.id)).status === 'limited', 'limited again')
  const n = lc.calls().length
  await again.handle('stop', { id: r.id })
  assert.equal((await status(again, r.id)).status, 'stopped')
  const last = timers.at(-1)
  last.fn()
  await sleep(150)
  assert.equal(lc.calls().length, n, 'a stopped session does not run its queue')
  await again.shutdown(); await agent.shutdown()
})

// ---- fix round 1 -----------------------------------------------------------------------------------------------

test('parse: in the repeated DST hour the earlier instant is used (Europe/Berlin 2026-10-25 02:30 happens twice)', () => {
  assert.equal(iso(wallToEpoch({ y: 2026, m: 10, d: 25, h: 2, mi: 30 }, 'Europe/Berlin')), '2026-10-25T00:30:00.000Z', 'CEST reading, not the CET one at 01:30Z')
  assert.equal(iso(parseResetTime('resets 2:30am (Europe/Berlin)', at('2026-10-25T00:00:00Z'))), '2026-10-25T00:30:00.000Z')
  // outside the repeated hour nothing changes; the skipped hour (clocks forward) still gives the later reading
  assert.equal(iso(wallToEpoch({ y: 2026, m: 10, d: 25, h: 3, mi: 30 }, 'Europe/Berlin')), '2026-10-25T02:30:00.000Z')
  assert.equal(iso(wallToEpoch({ y: 2026, m: 3, d: 29, h: 2, mi: 30 }, 'Europe/Berlin')), '2026-03-29T01:30:00.000Z')
})

test('parse: a clock time that passed a few minutes ago is that time (retry now), not tomorrow', () => {
  // 5:10pm Berlin (CEST) = 15:10Z, read at 15:12Z and at 15:14:59Z; at 15:20Z it is tomorrow's
  assert.equal(iso(parseResetTime('resets 5:10pm (Europe/Berlin)', at('2026-10-18T15:12:00Z'))), '2026-10-18T15:10:00.000Z')
  assert.equal(iso(parseResetTime('resets 5:10pm (Europe/Berlin)', at('2026-10-18T15:14:59Z'))), '2026-10-18T15:10:00.000Z')
  assert.equal(iso(parseResetTime('resets 5:10pm (Europe/Berlin)', at('2026-10-18T15:20:00Z'))), '2026-10-19T15:10:00.000Z')
  assert.equal(iso(parseResetTime('resets Oct 18, 5:10pm (Europe/Berlin)', at('2026-10-18T15:12:00Z'))), '2026-10-18T15:10:00.000Z')
  assert.equal(parseResetTime('resets Oct 18, 5:10pm (Europe/Berlin)', at('2026-10-18T15:30:00Z')), null, 'next year is beyond any limit')
  // as a limit: already (nearly) over, so the tracker lifts it after the grace
  const l = limitFromText("You've hit your session limit · resets 5:10pm (Europe/Berlin)", at('2026-10-18T15:12:00Z'))
  assert.equal(l.estimated, false)
  assert.equal(iso(l.resets_at), '2026-10-18T15:10:00.000Z')
})

test('caps: never more than 7 days ahead; a session limit more than 5 h (+ margin) ahead is clamped', () => {
  const ref = at('2026-10-18T11:00:00Z')
  assert.equal(parseResetTime('resets Oct 25, 2pm (UTC)', ref), null, '7 d 3 h ahead')
  assert.equal(iso(parseResetTime('resets Oct 25, 10am (UTC)', ref)), '2026-10-25T10:00:00.000Z', 'just under 7 days')
  const weekly = limitFromText("You've hit your weekly limit · resets Oct 24, 2pm (UTC)", ref)
  assert.equal(weekly.kind, 'weekly')
  assert.equal(iso(weekly.resets_at), '2026-10-24T14:00:00.000Z')
  const tooFar = limitFromText("You've hit your weekly limit · resets Oct 26, 2pm (UTC)", ref)
  assert.equal(tooFar.estimated, true)
  assert.equal(tooFar.resets_at, ref + UNKNOWN_RESET_MS)
  const session = limitFromText("You've hit your session limit · resets Oct 24, 2pm (UTC)", ref)
  assert.equal(session.kind, 'session')
  assert.equal(session.resets_at, ref + 5 * 3_600_000 + 15 * 60_000)
  assert.equal(session.estimated, false)
  // the structured value is held to the same limits
  const s2 = limitFromText("You've hit your session limit", ref, { structured: (ref + 9 * 3_600_000) / 1000 })
  assert.equal(s2.resets_at, ref + 5 * 3_600_000 + 15 * 60_000)
  assert.equal(limitFromText("You've hit your session limit", ref, { structured: (ref + 4 * 3_600_000) / 1000 }).resets_at, ref + 4 * 3_600_000)
})

test('hold: a limit that ends early (an answer) releases what waits at once, without waiting for the timer', async () => {
  const r = holdRig()
  r.setLimit(r.now() + 3_600_000)
  await r.hold.receive([msg('a')])
  assert.equal(r.hold.pending(), 1)
  r.setLimit(null)
  r.hold.poke()
  await new Promise(res => setImmediate(res))
  assert.deepEqual(r.notified.map(p => p.msg_id), ['a'])
  assert.equal(r.hold.pending(), 0)
  assert.deepEqual(r.settled.map(s => s.ids), [['a']])
})

test('hub: a limited session is still handed the "undelivered" notices of messages it sent; only its own messages wait', async () => {
  let t = at('2026-10-18T11:00:00Z')
  const h = await startHub({ nodes: NODES, now: () => t })
  try {
    const dev = (await h.call('pc', 'POST', '/v1/register', { session: 'dev', session_id: 'sid-dev' })).body
    const mac = (await h.call('mac', 'POST', '/v1/register', { session: 'src', session_id: 'sid-src' })).body
    const sent = (await h.call('mac', 'POST', '/v1/send', { to: 'pc/dev', text: 'x', from_session: 'src' }, hdr(mac))).body
    // the recipient's postman fails every run until the message is undelivered
    for (let i = 0; i < 4; i++) {
      const ptr = (await h.call('pc', 'GET', '/v1/pointers?session=dev&wait=0', undefined, hdr(dev))).body.pointers
      assert.equal(ptr.length, 1, `run ${i + 1}`)
      await h.call('pc', 'POST', '/v1/pointers/ack', { session: 'dev', msg_id: sent.msg_id, kind: 'message', ok: false }, hdr(dev))
      t += 31_000 * 2 ** i
    }
    // the sender is out of usage; a message waits for it too
    await h.call('mac', 'POST', '/v1/activity', { session: 'src', events: [], status: 'limited', limit_resets_at: t + 3_600_000 }, hdr(mac))
    await h.call('pc', 'POST', '/v1/send', { to: 'mac/src', text: 'for the limited one', from_session: 'dev' }, hdr(dev))
    const got = (await h.call('mac', 'GET', '/v1/pointers?session=src&wait=0', undefined, hdr(mac))).body.pointers
    assert.deepEqual(got.map(p => `${p.kind}:${p.msg_id}`), [`undelivered:${sent.msg_id}`], 'the notice comes, the message waits')
  } finally { await h.stop() }
})

// claude stand-in for partial runs: PARTIAL fails with the limit error after 3 turns while <flag> exists,
// QUOTE fails (exit 1) with an ordinary reply that merely quotes a limit message, everything else answers.
function partialClaude() {
  const root = tmpDir('agentd-partial-')
  const log = path.join(root, 'calls.jsonl')
  const flag = path.join(root, 'limited.flag')
  const script = path.join(root, 'fake-claude.cjs')
  fs.writeFileSync(flag, '1')
  fs.writeFileSync(script, `
const fs = require('node:fs')
const args = process.argv.slice(2)
let input = ''
process.stdin.on('data', d => { input += d }).on('end', () => {
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, input }) + '\\n')
  const sid = args[args.indexOf('--session-id') + 1] || args[args.indexOf('--resume') + 1]
  const out = (is_error, result, extra = {}) => console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error, result, session_id: sid, ...extra }))
  if (fs.existsSync(${JSON.stringify(flag)}) && input.includes('PARTIAL')) { out(true, "You've hit your session limit \\u00b7 resets 11:59pm (UTC)", { num_turns: 3 }); process.exit(1) }
  if (input.includes('QUOTE')) { out(false, "The tool said: You've hit your session limit \\u00b7 resets 11:59pm (UTC)", { num_turns: 2 }); process.exit(1) }
  out(false, 'echo: ' + input.trim(), { num_turns: 1 })
})
`)
  return { script, flag, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : []) }
}

test('agentd: a run cut off by the limit after taking turns is continued under --resume, not repeated from its original prompt', async () => {
  const lc = partialClaude()
  const root = fs.realpathSync.native(tmpDir('agentd-partial-dir-'))
  const meshHome = tmpDir('agentd-partial-home-')
  const home = path.join(meshHome, 'agentd')
  const timers = []
  const mk = () => createAgent({
    home, loadConfigImpl: () => ({ dirs: [], problems: [], max_sessions: 5, claude_bin: lc.script, terminal: 'auto', mode: 'headless', permission_mode: 'bypassPermissions' }),
    env: { ...process.env }, registryDir: path.join(meshHome, 'registry'),
    setTimer: (fn, ms) => { const h = { fn, ms, unref() {} }; timers.push(h); return h },
  })
  const agent = mk()
  const status = async (a, id) => (await a.handle('list_sessions')).result.sessions.find(s => s.id === id)
  const r = (await agent.handle('start', { dir: root, prompt: 'hello' })).result
  await until(async () => (await status(agent, r.id)).status === 'idle', 'the first run')
  await agent.handle('send', { id: r.id, text: 'PARTIAL do the work' })
  await until(async () => (await status(agent, r.id)).status === 'limited', 'status limited')
  assert.equal((await status(agent, r.id)).queued, 1)
  // a restart keeps the short prompt, not the original one
  const again = mk()
  assert.equal((await status(again, r.id)).status, 'limited')
  fs.rmSync(lc.flag)
  timers.at(-1).fn()
  await until(async () => (await status(again, r.id)).status === 'idle' && lc.calls().length === 3, 'the continuation to run')
  const calls = lc.calls()
  assert.equal(calls[1].input, 'PARTIAL do the work')
  assert.equal(calls[2].input, CONTINUE_PROMPT)
  assert.ok(calls[2].args.includes('--resume'))
  assert.equal(calls.filter(c => c.input.includes('PARTIAL')).length, 1, 'the original prompt ran once')
  await again.shutdown(); await agent.shutdown()
})

test('agentd: a failed run whose ordinary reply merely quotes a limit message is not a usage limit', async () => {
  const lc = partialClaude()
  const root = fs.realpathSync.native(tmpDir('agentd-quote-dir-'))
  const meshHome = tmpDir('agentd-quote-home-')
  const timers = []
  const agent = createAgent({
    home: path.join(meshHome, 'agentd'), loadConfigImpl: () => ({ dirs: [], problems: [], max_sessions: 5, claude_bin: lc.script, terminal: 'auto', mode: 'headless', permission_mode: 'bypassPermissions' }),
    env: { ...process.env }, registryDir: path.join(meshHome, 'registry'),
    setTimer: (fn, ms) => { const h = { fn, ms, unref() {} }; timers.push(h); return h },
  })
  const status = async id => (await agent.handle('list_sessions')).result.sessions.find(s => s.id === id)
  const r = (await agent.handle('start', { dir: root, prompt: 'hello' })).result
  await until(async () => (await status(r.id)).status === 'idle', 'the first run')
  await agent.handle('send', { id: r.id, text: 'QUOTE it' })
  await until(async () => (await status(r.id)).runs === 2, 'the second run')
  const st = await status(r.id)
  assert.equal(st.status, 'idle')
  assert.equal(st.limit_resets_at, undefined)
  assert.equal(timers.length, 0, 'nothing is waiting for a reset')
  assert.equal(lc.calls().length, 2, 'and nothing is repeated')
  await agent.shutdown()
})
