// Notify policy (hub/notify.js): which status changes and session->phone messages reach the phone, per scope,
// and how events are coalesced. Pure: an injected clock, fake timers (fired by hand) and a recording sender.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { tmpDir } from './helpers.js'
import { createNotifier, createPrefs, plainText, SCOPES, DEFAULT_SCOPE } from '../hub/notify.js'

const S = 1000
const H12 = 12 * 3600_000
const A = 'n/mobile', B = 'n/other'

function rig({ scopes = {}, config = {}, windowMs = 10 * S } = {}) {
  const r = { t: 1_000_000_000, sent: [], timers: [], config, scopes }
  r.n = createNotifier({
    now: () => r.t, windowMs,
    send: (phone, msg) => r.sent.push({ phone, ...msg }),
    scopeOf: p => r.scopes[p] ?? 'all',
    getConfig: () => r.config,
    setTimer: (fn, delay) => { const tm = { fn, delay, cleared: false, fired: false }; r.timers.push(tm); return tm },
    clearTimer: tm => { tm.cleared = true },
  })
  r.live = () => r.timers.filter(x => !x.cleared && !x.fired)
  r.fire = () => { for (const tm of r.live()) { tm.fired = true; tm.fn() } }       // timers armed while firing wait for the next call
  r.fin = (key, o = {}) => r.n.status({ key, prev: 'busy', status: 'idle', busySince: r.t - 70 * S, phones: [A], lastText: () => 'all done', ...o })
  r.wait = (key, o = {}) => r.n.status({ key, prev: 'busy', status: 'waiting', label: 'input needed', phones: [A], ...o })
  return r
}
const mark = (phone, at) => ({ phone, at })

// ---- the table: both scopes ----

test('scope all: busy -> idle after >= min_busy is "finished" for every phone, with no phone mark', () => {
  const r = rig()
  assert.equal(r.fin('pc/dev'), 1)
  r.fire()
  assert.deepEqual(r.sent, [{ phone: A, title: 'Finished', body: 'dev', tag: 'pc/dev', url: '/chat#/peer/pc%2Fdev' }])
})

test('scope all: a busy stretch shorter than min_busy is not "finished"; the phone having messaged the session makes it one', () => {
  const r = rig()
  assert.equal(r.fin('pc/dev', { busySince: r.t - 30 * S }), 0, 'short work')
  assert.equal(r.fin('pc/dev', { busySince: null }), 0, 'unknown busy start')
  assert.equal(r.n.pending(A), 0)
  assert.equal(r.fin('pc/dev', { busySince: r.t - 30 * S, mark: mark(A, r.t - 5 * S) }), 1, 'the phone asked')
  assert.equal(r.n.pending(A), 1)
})

test('scope mine: "finished" only for a session this phone messaged (long or short), never for unmarked long work', () => {
  const r = rig({ scopes: { [A]: 'mine' } })
  assert.equal(r.fin('pc/a'), 0, 'long but not messaged')
  assert.equal(r.fin('pc/b', { mark: mark(A, r.t - S) }), 1, 'long and messaged')
  assert.equal(r.fin('pc/c', { busySince: r.t - 5 * S, mark: mark(A, r.t - S) }), 1, 'short and messaged')
  r.fire()
  assert.equal(r.sent.length, 1)
  assert.equal(r.sent[0].title, '2 sessions: 2 finished')
  assert.equal(r.sent[0].body, 'b, c')
})

test('scopeOf is per phone: an "all" phone and a "mine" phone get different answers for the same event', () => {
  const r = rig({ scopes: { [B]: 'mine' } })
  assert.equal(r.fin('pc/dev', { phones: [A, B] }), 1)
  r.fire()
  assert.deepEqual(r.sent.map(s => s.phone), [A])
  assert.equal(r.wait('pc/web', { phones: [A, B] }), 1)
  r.fire()
  assert.deepEqual(r.sent.map(s => s.phone), [A, A])
})

test('finished: only the phone that messaged the session is told when others are "mine"; the mark phone is added to the scope-all ones', () => {
  const r = rig({ scopes: { [A]: 'mine', [B]: 'mine' } })
  assert.equal(r.fin('pc/dev', { phones: [A, B], mark: mark(B, r.t - S) }), 1)
  r.fire()
  assert.deepEqual(r.sent.map(s => s.phone), [B])
  const q = rig()
  assert.equal(q.fin('pc/dev', { phones: [A], busySince: q.t - S, mark: mark(B, q.t - S) }), 1, 'short work: only the phone that asked')
  q.fire()
  assert.deepEqual(q.sent.map(s => s.phone), [B])
})

test('only a real busy -> idle is "finished": idle after idle / limited / unknown, or any other status, is not', () => {
  const r = rig()
  assert.equal(r.fin('pc/a', { prev: 'idle' }), 0)
  assert.equal(r.fin('pc/b', { prev: 'limited' }), 0)
  assert.equal(r.fin('pc/c', { prev: null }), 0)
  assert.equal(r.n.status({ key: 'pc/d', prev: 'idle', status: 'busy', busySince: r.t - 99 * S, phones: [A] }), 0)
  assert.equal(r.n.status({ key: 'pc/e', prev: 'busy', status: 'limited', busySince: r.t - 99 * S, phones: [A] }), 0)
  assert.equal(r.fin('pc/f', { prev: 'waiting' }), 1, 'waiting -> idle after a long stretch counts')
})

test('scope all: status waiting is "needs you" for any session; scope mine only for a session the phone messaged', () => {
  const r = rig()
  assert.equal(r.wait('pc/dev'), 1)
  r.fire()
  assert.deepEqual(r.sent, [{ phone: A, title: 'Needs you', body: 'dev', tag: 'pc/dev', url: '/chat#/peer/pc%2Fdev' }])

  const m = rig({ scopes: { [A]: 'mine' } })
  assert.equal(m.wait('pc/dev'), 0)
  assert.equal(m.wait('pc/web', { mark: mark(A, m.t - S) }), 1)
  m.fire()
  assert.deepEqual(m.sent.map(s => [s.phone, s.title]), [[A, 'Needs you']])
})

test('needs you and finished push the session name as body; waiting -> waiting is not new', () => {
  const q = rig()
  q.wait('pc/a', { label: '' }); q.fire()
  assert.equal(q.sent[0].body, 'a')
  q.fin('pc/b', { lastText: () => '' }); q.fire()
  assert.equal(q.sent[1].body, 'b')
  assert.equal(q.n.status({ key: 'pc/c', prev: 'waiting', status: 'waiting', phones: [A] }), 0)
})

test('a message to the phone: plain (or notify not exactly true) is silent and queues nothing; notify: true queues one "message"', () => {
  const r = rig()
  assert.equal(r.n.message({ phone: A, peer: 'pc/dev', text: 'status update' }), false)
  assert.equal(r.n.message({ phone: A, peer: 'pc/dev', text: 'x', notify: false }), false)
  assert.equal(r.n.message({ phone: A, peer: 'pc/dev', text: 'x', notify: 'yes' }), false)
  assert.equal(r.n.pending(A), 0)
  assert.equal(r.timers.length, 0, 'no timer armed')
  assert.equal(r.n.message({ phone: A, peer: 'pc/dev', text: 'Build is green', notify: true }), true)
  assert.equal(r.n.pending(A), 1)
  r.fire()
  assert.deepEqual(r.sent, [{ phone: A, title: 'New message', body: 'dev', tag: 'pc/dev', url: '/chat#/peer/pc%2Fdev' }])
})

test('a notify message regardless of scope; body stays the session name even with only a file', () => {
  const r = rig({ scopes: { [A]: 'mine' } })
  assert.equal(r.n.message({ phone: A, peer: 'pc/dev', text: '', files: 1, notify: true }), true)
  r.fire()
  assert.equal(r.sent[0].body, 'dev')
})

// ---- min_busy, gaps, debounce, marks ----

test('min_busy: default 60 s (inclusive), push_min_busy_s overrides it, and a phone mark bypasses it', () => {
  const r = rig()
  assert.equal(r.fin('pc/a', { busySince: r.t - 59_999 }), 0)
  assert.equal(r.fin('pc/b', { busySince: r.t - 60_000 }), 1)
  r.config.push_min_busy_s = 10
  assert.equal(r.fin('pc/c', { busySince: r.t - 9_999 }), 0)
  assert.equal(r.fin('pc/d', { busySince: r.t - 10_000 }), 1)
  r.config.push_min_busy_s = 600
  assert.equal(r.fin('pc/e', { busySince: r.t - 300 * S }), 0)
  assert.equal(r.fin('pc/e', { busySince: r.t - 1 * S, mark: mark(A, r.t - 2 * S) }), 1, 'phone sent it')
  r.config.push_min_busy_s = 0
  assert.equal(r.fin('pc/f', { busySince: r.t }), 1, '0 = every busy stretch counts')
  r.config.push_min_busy_s = 'soon'
  assert.equal(r.fin('pc/g', { busySince: r.t - 59 * S }), 0, 'junk config falls back to 60 s')
})

test('finished gap: one per session per push_finished_gap_s (default 120 s), other sessions unaffected', () => {
  const r = rig()
  assert.equal(r.fin('pc/dev'), 1)
  r.t += 119_999
  assert.equal(r.fin('pc/dev'), 0)
  assert.equal(r.fin('pc/web'), 1, 'another session')
  r.t += 1
  assert.equal(r.fin('pc/dev'), 1, '120 s later')
  r.config.push_finished_gap_s = 10
  r.t += 9_999
  assert.equal(r.fin('pc/dev'), 0)
  r.t += 1
  assert.equal(r.fin('pc/dev'), 1, 'configured gap')
})

test('a finished that nobody is told about does not start the gap', () => {
  const r = rig({ scopes: { [A]: 'mine' } })
  assert.equal(r.fin('pc/dev'), 0)
  assert.equal(r.fin('pc/dev', { mark: mark(A, r.t) }), 1)
})

test('notify: true suppresses "finished" for 90 s for that session only; a plain message does not', () => {
  const r = rig()
  r.n.message({ phone: A, peer: 'pc/dev', text: 'I am done', notify: true })
  r.t += 89_999
  assert.equal(r.fin('pc/dev'), 0, 'right after the explicit push')
  assert.equal(r.fin('pc/web'), 1, 'another session is not affected')
  r.t += 1
  assert.equal(r.fin('pc/dev'), 1, 'after 90 s')

  const q = rig()
  q.n.message({ phone: A, peer: 'pc/dev', text: 'progress' })
  assert.equal(q.fin('pc/dev'), 1, 'a silent message does not suppress')
})

test('waiting debounce: at most one "needs you" per session per 60 s; other sessions and repeated waiting are separate', () => {
  const r = rig()
  assert.equal(r.wait('pc/dev'), 1)
  r.t += 59_999
  assert.equal(r.wait('pc/dev'), 0)
  assert.equal(r.wait('pc/web'), 1)
  r.t += 1
  assert.equal(r.wait('pc/dev'), 1)
})

test('push_waiting_any_session (legacy) treats waiting as scope all for a "mine" phone, and does not touch "finished"', () => {
  const r = rig({ scopes: { [A]: 'mine' } })
  assert.equal(r.wait('pc/dev'), 0)
  r.config.push_waiting_any_session = true
  assert.equal(r.wait('pc/web'), 1)
  assert.equal(r.fin('pc/dev'), 0, 'finished still follows the scope')
  r.config.push_waiting_any_session = 'true'
  assert.equal(r.wait('pc/api'), 0, 'only the boolean true')
})

test('fresh session (no work yet): waiting -> 0 queued, whatever the prev (null on a first heartbeat) or the scope', () => {
  const r = rig()
  assert.equal(r.n.status({ key: 'pc/new', prev: null, status: 'waiting', label: 'input needed', phones: [A], hasWorked: false }), 0)
  assert.equal(r.wait('pc/new2', { hasWorked: false }), 0)
  assert.equal(r.n.pending(A), 0)
  r.fire()
  assert.deepEqual(r.sent, [])
  // not remembered as "needs you": the same session, once it has worked, is reported at once (no 60 s gap from the suppressed event)
  assert.equal(r.wait('pc/new', { hasWorked: true }), 1)
})

test('fixes-9: "dialog open" (the owner opened a local dialog) is never "needs you": not for a worked session, a phone-marked one; other labels still are', () => {
  const r = rig()
  for (const label of ['dialog open', 'Dialog open', 'dialog', '  DIALOG: /mcp']) {
    assert.equal(r.n.status({ key: 'pc/w', prev: 'busy', status: 'waiting', label, phones: [A], hasWorked: true }), 0, label)
    assert.equal(r.n.status({ key: 'pc/m', prev: null, status: 'waiting', label, phones: [A], hasWorked: true, mark: { phone: A, at: r.t } }), 0, `${label} (phone-marked)`)
  }
  assert.equal(r.n.pending(A), 0)
  r.fire()
  assert.deepEqual(r.sent, [])
  // not remembered as "needs you" either: a real prompt right after is not held back by the 60 s gap
  assert.equal(r.n.status({ key: 'pc/w', prev: 'busy', status: 'waiting', label: 'input needed', phones: [A], hasWorked: true }), 1)
  for (const label of ['sandbox request', 'worker request', 'goal proposal', 'permission prompt', '']) assert.equal(r.n.status({ key: 'pc/' + label.length, prev: 'busy', status: 'waiting', label, phones: [A], hasWorked: true }), 1, label || '(no label)')
})

test('worked session (or an unspecified hasWorked): waiting is "needs you" as before', () => {
  const r = rig()
  assert.equal(r.wait('pc/a', { hasWorked: true }), 1)
  assert.equal(r.wait('pc/b'), 1, 'callers that do not pass the flag keep the old behaviour')
  assert.equal(r.n.status({ key: 'pc/c', prev: null, status: 'waiting', label: 'input needed', phones: [A], hasWorked: true }), 1, 'a hub that restarted mid-task still reports it')
})

test('fresh session the phone messaged (mark) -> waiting is queued, for scope all and mine', () => {
  const r = rig({ scopes: { [A]: 'mine', [B]: 'all' } })
  assert.equal(r.wait('pc/new', { hasWorked: false, phones: [A, B], mark: mark(A, r.t - S) }), 2, 'the marked phone plus the scope-all phone')
  r.fire()
  assert.deepEqual(r.sent.map(m => m.phone).sort(), [A, B])
  const q = rig({ scopes: { [A]: 'mine' } })
  assert.equal(q.wait('pc/new', { hasWorked: false, mark: mark(A, q.t - H12 - 1) }), 0, 'a mark older than 12 h does not make it work')
})

test('push_waiting_any_session (legacy) does not bypass the fresh-session rule', () => {
  const r = rig({ scopes: { [A]: 'mine' }, config: { push_waiting_any_session: true } })
  assert.equal(r.wait('pc/new', { hasWorked: false }), 0)
  assert.equal(r.wait('pc/old', { hasWorked: true }), 1, 'and still works for a session that did work')
})

test('a phone mark older than 12 h is ignored; a fresher one counts', () => {
  const r = rig({ scopes: { [A]: 'mine' } })
  assert.equal(r.fin('pc/a', { mark: mark(A, r.t - H12) }), 0, 'exactly 12 h: expired')
  assert.equal(r.wait('pc/a', { mark: mark(A, r.t - H12 - 1) }), 0)
  assert.equal(r.fin('pc/b', { mark: mark(A, r.t - H12 + 1) }), 1)
  assert.equal(r.wait('pc/b', { mark: mark(A, r.t - H12 + 1) }), 1)
  assert.equal(r.fin('pc/c', { mark: null }), 0)
})

// ---- coalescing ----

test('coalescing: several events in the window become ONE send, title counts sessions and kinds, body lists the names', () => {
  const r = rig()
  r.fin('pc/dev'); r.fin('pc/web'); r.wait('pc/api')
  assert.equal(r.timers.length, 1, 'one timer per window')
  assert.equal(r.timers[0].delay, 10 * S)
  assert.equal(r.n.pending(A), 3)
  assert.equal(r.sent.length, 0, 'nothing before the window ends')
  r.fire()
  assert.equal(r.sent.length, 1)
  assert.deepEqual(r.sent[0], { phone: A, title: '3 sessions: 2 finished, 1 needs you', body: 'dev, web, api', tag: 'mesh-digest', url: '/chat' })
  assert.equal(r.n.pending(A), 0)
  r.fin('pc/new')
  assert.equal(r.live().length, 1, 'the next event arms a new window')
})

test('coalescing: kinds are listed finished, needs you, wrote; a message and a "needs you" of different sessions', () => {
  const r = rig()
  r.n.message({ phone: A, peer: 'pc/web', text: 'hi', notify: true })
  r.wait('pc/dev')
  r.fire()
  assert.equal(r.sent[0].title, '2 sessions: 1 needs you, 1 wrote')
  assert.equal(r.sent[0].body, 'web, dev')
})

test('coalescing: the same session and kind collapse to the latest; a different kind of the same session is kept', () => {
  const r = rig()
  r.n.message({ phone: A, peer: 'pc/dev', text: 'first', notify: true })
  r.n.message({ phone: A, peer: 'pc/dev', text: 'second', notify: true })
  assert.equal(r.n.pending(A), 1)
  r.fire()
  assert.deepEqual([r.sent[0].title, r.sent[0].body], ['New message', 'dev'], 'one event: sent as a single notification')

  const q = rig()
  q.wait('pc/dev', { label: 'old' })
  q.t += 61 * S
  q.wait('pc/dev', { label: 'new' })
  q.fire()
  assert.deepEqual([q.sent[0].title, q.sent[0].body], ['Needs you', 'dev'])

  const k = rig()
  k.n.message({ phone: A, peer: 'pc/dev', text: 'm', notify: true })
  k.wait('pc/dev')
  assert.equal(k.n.pending(A), 2)
  k.fire()
  assert.equal(k.sent[0].title, '1 session: 1 needs you, 1 wrote')
})

test('coalescing: each phone has its own queue and timer', () => {
  const r = rig()
  r.fin('pc/dev', { phones: [A] })
  r.fin('pc/web', { phones: [B] })
  r.fin('pc/api', { phones: [B] })
  assert.equal(r.timers.length, 2)
  assert.deepEqual([r.n.pending(A), r.n.pending(B)], [1, 2])
  r.fire()
  assert.deepEqual(r.sent.map(s => [s.phone, s.title]), [[A, 'Finished'], [B, '2 sessions: 2 finished']])
})

test('windowMs is the delay of the timer', () => {
  const r = rig({ windowMs: 200 })
  r.fin('pc/dev')
  assert.equal(r.timers[0].delay, 200)
})

// ---- the per-minute budget ----

test('budget: at most 5 sends per phone per 60 s; the over-budget events stay queued and go out later, nothing is dropped', () => {
  const r = rig()
  const t0 = r.t
  for (let i = 0; i < 5; i++) { r.fin(`pc/s${i}`); r.fire(); r.t += S }
  assert.equal(r.sent.length, 5)
  r.fin('pc/late1'); r.fire()
  assert.equal(r.sent.length, 5, 'sixth is held back')
  assert.equal(r.n.pending(A), 1, 'still queued')
  assert.equal(r.live().length, 1, 'a retry is armed')
  assert.equal(r.live()[0].delay, t0 + 60 * S - r.t, 'when the oldest send leaves the minute')
  r.fin('pc/late2')
  assert.equal(r.n.pending(A), 2, 'a new event joins the held ones')
  assert.equal(r.live().length, 1, 'no second timer')
  r.t = t0 + 60 * S
  r.fire()
  assert.equal(r.sent.length, 6, 'one more once the oldest send is 60 s old')
  assert.equal(r.sent[5].title, '2 sessions: 2 finished')
  assert.equal(r.sent[5].body, 'late1, late2')
  assert.equal(r.n.pending(A), 0)
})

test('budget: counted per phone', () => {
  const r = rig()
  for (let i = 0; i < 5; i++) { r.fin(`pc/s${i}`); r.fire() }
  r.fin('pc/other', { phones: [B] }); r.fire()
  assert.equal(r.sent.length, 6)
  assert.equal(r.sent[5].phone, B)
})

// ---- flush and close ----

test('flush() sends everything queued now, cancels the timers, and still respects the budget', () => {
  const r = rig()
  r.fin('pc/dev', { phones: [A] }); r.fin('pc/web', { phones: [B] })
  r.n.flush()
  assert.deepEqual(r.sent.map(s => s.phone), [A, B])
  assert.equal(r.live().length, 0)
  assert.equal(r.n.pending(A) + r.n.pending(B), 0)
  r.n.flush()
  assert.equal(r.sent.length, 2, 'nothing queued: nothing sent')

  const q = rig()
  for (let i = 0; i < 5; i++) { q.fin(`pc/s${i}`); q.n.flush() }
  q.fin('pc/held'); q.n.flush()
  assert.equal(q.sent.length, 5)
  assert.equal(q.n.pending(A), 1, 'held, not dropped')
})

test('close() drops the timers and the queue: nothing is sent afterwards', () => {
  const r = rig()
  r.fin('pc/dev')
  r.n.close()
  assert.equal(r.live().length, 0)
  assert.equal(r.n.pending(A), 0)
  r.fire(); r.n.flush()
  assert.equal(r.sent.length, 0)
  r.fin('pc/web')
  r.fire()
  assert.equal(r.sent.length, 1, 'a new event still works after close (new window)')
})

test('drop(key) removes a queued ask event before its window ends and clears the empty queue\'s timer', () => {
  const r = rig()
  assert.equal(r.n.auto({ id: 'ask_X', key: 'pc/dev', name: 'dev', body: 'used your default', phones: [A] }), 1)
  assert.equal(r.n.pending(A), 1)
  assert.equal(r.live().length, 1, 'a timer is armed for the window')
  assert.equal(r.n.drop('ask_X'), 1)
  assert.equal(r.n.pending(A), 0)
  assert.equal(r.live().length, 0, 'the timer of the now empty queue is cleared')
  r.fire(); r.n.flush()
  assert.deepEqual(r.sent, [], 'nothing is sent for the withdrawn ask')
  // an unknown key removes nothing and leaves a queue with events alone
  assert.equal(r.n.auto({ id: 'ask_Y', key: 'pc/dev', name: 'dev', body: 'x', phones: [A] }), 1)
  assert.equal(r.n.drop('ask_X'), 0)
  assert.equal(r.n.pending(A), 1)
})

test('a throwing sender does not break the notifier', () => {
  const timers = []
  const n = createNotifier({ send: () => { throw new Error('boom') }, setTimer: fn => { timers.push(fn); return {} }, clearTimer() {} })
  n.status({ key: 'pc/dev', prev: 'busy', status: 'waiting', phones: [A] })
  assert.doesNotThrow(() => timers[0]())
})

test('the defaults: real timers, scope all, the real clock', async () => {
  const sent = []
  const n = createNotifier({ send: (p, m) => sent.push(m), windowMs: 10 })
  n.status({ key: 'pc/dev', prev: 'busy', status: 'waiting', phones: [A] })
  await new Promise(r => setTimeout(r, 60))
  assert.equal(sent.length, 1)
  assert.equal(sent[0].title, 'Needs you')
})

test('housekeeping: busy -> idle with housekeeping: true returns 0 and does not start finishedAt gap; same session without flag pushes finished; waiting is unchanged', () => {
  const r = rig()
  assert.equal(r.fin('pc/dev', { housekeeping: true, mark: mark(A, r.t - S) }), 0)
  assert.equal(r.n.pending(A), 0)
  r.fire()
  assert.deepEqual(r.sent, [])
  // finishedAt was not updated, so an immediate real finish (without housekeeping) still pushes
  assert.equal(r.fin('pc/dev'), 1)
  r.fire()
  assert.equal(r.sent.length, 1)
  assert.equal(r.sent[0].title, 'Finished')
  // waiting ("needs you") is unaffected by housekeeping
  assert.equal(r.wait('pc/dev', { housekeeping: true }), 1)
  r.fire()
  assert.equal(r.sent[1].title, 'Needs you')
})

// ---- preferences ----

test('createPrefs: default "all", set/get per phone, unknown scopes are refused', () => {
  const p = createPrefs({ dir: tmpDir('mesh-prefs-') })
  assert.deepEqual(SCOPES, ['all', 'mine'])
  assert.equal(DEFAULT_SCOPE, 'all')
  assert.equal(p.scope(A), 'all')
  assert.equal(p.set(A, 'mine'), true)
  assert.equal(p.scope(A), 'mine')
  assert.equal(p.scope(B), 'all', 'per phone')
  for (const bad of ['everything', '', undefined, null, 1, 'ALL', '__proto__']) assert.equal(p.set(A, bad), false, String(bad))
  assert.equal(p.scope(A), 'mine', 'a refused value changes nothing')
  assert.equal(p.set(A, 'all'), true)
  assert.equal(p.scope(A), 'all')
})

test('createPrefs: persisted to push-prefs.json (mode 0600) and read back by a new instance on the same dir', () => {
  const dir = tmpDir('mesh-prefs-')
  const p = createPrefs({ dir })
  p.set(A, 'mine'); p.set(B, 'all')
  const file = path.join(dir, 'push-prefs.json')
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { prefs: { [A]: { scope: 'mine' }, [B]: { scope: 'all' } } })
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  const q = createPrefs({ dir })
  assert.equal(q.scope(A), 'mine')
  assert.equal(q.scope(B), 'all')
  assert.deepEqual(fs.readdirSync(dir), ['push-prefs.json'], 'no temp file left')
})

test('createPrefs: a corrupt or foreign file is ignored; invalid entries are skipped; a new dir is created on save', () => {
  const dir = tmpDir('mesh-prefs-')
  const file = path.join(dir, 'push-prefs.json')
  fs.writeFileSync(file, '{ not json')
  const p = createPrefs({ dir, logger: () => {} })
  assert.equal(p.scope(A), 'all')
  assert.equal(p.set(A, 'mine'), true, 'and it can be overwritten')
  assert.equal(createPrefs({ dir }).scope(A), 'mine')

  fs.writeFileSync(file, JSON.stringify({ prefs: { [A]: { scope: 'mine' }, [B]: { scope: 'bogus' }, 'n/x': 'mine', 'n/y': null } }))
  const q = createPrefs({ dir })
  assert.deepEqual([q.scope(A), q.scope(B), q.scope('n/x'), q.scope('n/y')], ['mine', 'all', 'all', 'all'])
  fs.writeFileSync(file, '[1,2]')
  assert.equal(createPrefs({ dir }).scope(A), 'all')
  fs.writeFileSync(file, 'null')
  assert.equal(createPrefs({ dir }).scope(A), 'all')

  const nested = path.join(tmpDir('mesh-prefs-'), 'sub', 'dir')
  const n = createPrefs({ dir: nested })
  n.set(A, 'mine')
  assert.equal(createPrefs({ dir: nested }).scope(A), 'mine')
})

test('createPrefs: a failed save is logged, the value still holds in memory; at most 20 phones', () => {
  const dir = tmpDir('mesh-prefs-')
  fs.mkdirSync(path.join(dir, 'push-prefs.json'))       // a directory where the file should go: the rename fails
  const logs = []
  const p = createPrefs({ dir, logger: (...a) => logs.push(a.join(' ')) })
  assert.equal(p.set(A, 'mine'), true)
  assert.equal(p.scope(A), 'mine')
  assert.match(logs.join('\n'), /push preferences not saved/)

  const q = createPrefs({ dir: tmpDir('mesh-prefs-') })
  for (let i = 0; i < 20; i++) assert.equal(q.set(`n/p${i}`, 'mine'), true)
  assert.equal(q.set('n/p20', 'mine'), false, 'the 21st phone')
  assert.equal(q.set('n/p0', 'all'), true, 'an existing phone can still change')
})

test('a phone that asked for the work is told even inside the finished gap (the gap only spares scope-all flapping)', () => {
  const r = rig({ scopes: { [A]: 'mine' } })
  assert.equal(r.fin('pc/dev', { mark: mark(A, r.t - 50 * S) }), 1)
  r.fire()
  r.t += 30 * S
  assert.equal(r.fin('pc/dev', { mark: mark(A, r.t - 10 * S) }), 1, 'second request, inside the 120 s gap')
  r.t += 5 * S
  assert.equal(r.fin('pc/dev', { phones: [A], scopeAll: true }), 0, 'no mark: the gap holds')
})

// ---- plain text for the "finished" body ----

test('plainText: emphasis, inline code, strikethrough and links lose their markup and keep their words', () => {
  assert.equal(plainText('**bold** and __bold2__ and *it* and _it2_ and ~~gone~~'), 'bold and bold2 and it and it2 and gone')
  assert.equal(plainText('run `npm test` now, or ``a`b`` too'), 'run npm test now, or a`b too')
  assert.equal(plainText('see [the docs](https://x.example/a?b=1) and ![a chart](c.png "t")'), 'see the docs and a chart')
  assert.equal(plainText('snake_case_name and 2*3*4 and a * b stay'), 'snake_case_name and 2*3*4 and a * b stay', 'no emphasis where the markers are not emphasis')
})

test('plainText: headings, lists, task items, quotes, rules and table separators lose their markers', () => {
  assert.equal(plainText('# Title\n## Sub ##\ntext'), 'Title Sub text')
  assert.equal(plainText('- one\n* two\n+ three\n1. four\n2) five'), 'one two three four five')
  assert.equal(plainText('  - [x] done\n  - [ ] todo'), 'done todo')
  assert.equal(plainText('> quoted\n> > deeper'), 'quoted deeper')
  assert.equal(plainText('a\n---\nb\n***\nc'), 'a b c')
  assert.equal(plainText('| a | b |\n|---|:-:|\n| 1 | 2 |'), '| a | b | | 1 | 2 |')
})

test('plainText: fenced code keeps its lines verbatim (no markdown processing inside), only the fences go', () => {
  assert.equal(plainText('before\n```js\nconst a = **1**\n# not a heading\n```\nafter'), 'before const a = **1** # not a heading after')
  assert.equal(plainText('~~~\nx\n~~~\nend'), 'x end')
  assert.equal(plainText('```\nunclosed fence\nstill code'), 'unclosed fence still code')
  assert.equal(plainText('````\n```\ninner\n```\n````'), '``` inner ```', 'a longer fence is not closed by a shorter one')
})

test('plainText: whitespace collapses, line endings of every kind work, and nothing / non-strings give an empty string', () => {
  assert.equal(plainText('a\r\n\r\n\r\nb\rc\t\td   e  '), 'a b c d e')
  assert.equal(plainText(''), '')
  assert.equal(plainText(null), '')
  assert.equal(plainText(undefined), '')
  assert.equal(plainText('x'.repeat(5000)).length, 5000, 'length limits stay the push service\'s job')
})

test('finished push body is the session name even when lastText has markdown or only markup', () => {
  const r = rig()
  r.fin('pc/dev', { lastText: () => '## Done\n\n- fixed **three** bugs in `lib/x.js`\n- see [PR](https://example.com/1)\n\n```\nnpm test\n```' })
  r.fire()
  assert.equal(r.sent[0].body, 'dev')
  r.t += 10 * 60_000
  r.fin('pc/web', { lastText: () => '```\n```\n---' })
  r.fire()
  assert.equal(r.sent[1].body, 'web')
})

test('plainText: the one-line preview of a fenced block keeps its words; a pathological separator line is fast', () => {
  assert.equal(plainText('```bash npm test ``` All 12 tests pass.'), 'bash npm test All 12 tests pass.')
  assert.equal(plainText('```js\nconst a = 1\n```'), 'const a = 1')
  const t = Date.now()
  plainText('-|'.repeat(3000) + 'x')
  assert.ok(Date.now() - t < 500)
  assert.equal(plainText('| a | b |\n|---|---|\n| 1 | 2 |'), '| a | b | | 1 | 2 |')
})
