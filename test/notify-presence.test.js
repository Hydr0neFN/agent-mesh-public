// Notify policy (hub/notify.js), the two new gates: owner presence in a terminal and per-session mute,
// plus the `muted` list of createPrefs. Pure like test/notify.test.js: an injected clock, hand-fired timers
// and a recording sender.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { tmpDir } from './helpers.js'
import { createNotifier, createPrefs } from '../hub/notify.js'

const S = 1000
const A = 'n/mobile', B = 'n/other'

function rig({ scopes = {}, config = {}, windowMs = 10 * S } = {}) {
  const r = { t: 1_000_000_000, sent: [], timers: [], config, scopes, active: false, muted: new Set() }
  r.n = createNotifier({
    now: () => r.t, windowMs,
    send: (phone, msg) => r.sent.push({ phone, ...msg }),
    scopeOf: p => r.scopes[p] ?? 'all',
    getConfig: () => r.config,
    ownerActive: () => r.active,
    isMuted: (phone, key) => r.muted.has(`${phone}|${key}`),
    setTimer: (fn, delay) => { const tm = { fn, delay, cleared: false, fired: false }; r.timers.push(tm); return tm },
    clearTimer: tm => { tm.cleared = true },
  })
  r.live = () => r.timers.filter(x => !x.cleared && !x.fired)
  r.fire = () => { for (const tm of r.live()) { tm.fired = true; tm.fn() } }
  r.fin = (key, o = {}) => r.n.status({ key, prev: 'busy', status: 'idle', busySince: r.t - 70 * S, phones: [A], lastText: () => 'all done', ...o })
  r.wait = (key, o = {}) => r.n.status({ key, prev: 'busy', status: 'waiting', label: 'input needed', phones: [A], ...o })
  r.mute = (phone, key) => r.muted.add(`${phone}|${key}`)
  return r
}

// ---- presence ----

test('presence: while the owner is typing in a terminal, a flush sends nothing and clears the queue', () => {
  const r = rig()
  r.fin('pc/dev'); r.wait('pc/web')
  assert.equal(r.n.pending(A), 2)
  r.active = true
  r.fire()
  assert.deepEqual(r.sent, [])
  assert.equal(r.n.pending(A), 0, 'the dropped events do not wait for a later window')
  r.active = false
  r.fin('pc/api')
  r.fire()
  assert.deepEqual(r.sent.map(s => s.title), ['Finished'], 'the next window is unaffected')
})

test('presence: a fully dropped flush does not consume the per-minute budget', () => {
  const r = rig()
  r.active = true
  for (let i = 0; i < 7; i++) { r.fin(`pc/s${i}`); r.fire() }
  assert.deepEqual(r.sent, [])
  r.active = false
  for (let i = 0; i < 5; i++) { r.fin(`pc/m${i}`); r.fire() }
  assert.equal(r.sent.length, 5, 'all five budgeted sends are still available')
})

test('presence is not consulted for a queue that is empty', () => {
  const r = rig()
  r.active = true
  r.n.flush()
  assert.deepEqual(r.sent, [])
})

// ---- per-session mute ----

test('mute: finished, needs you and message of a muted session are dropped; another session in the same window is sent', () => {
  const r = rig()
  r.mute(A, 'pc/dev')
  r.fin('pc/dev')
  r.wait('pc/dev')
  r.n.message({ phone: A, peer: 'pc/dev', text: 'hello', notify: true })
  r.fin('pc/web')
  assert.equal(r.n.pending(A), 4)
  r.fire()
  assert.equal(r.sent.length, 1)
  assert.deepEqual([r.sent[0].title, r.sent[0].body], ['Finished', 'web'])
})

test('mute: a report is filtered by its sender (the session), not by its report id', () => {
  const r = rig()
  r.mute(A, 'pc/dev')
  r.n.report({ id: 'rep-1', key: 'pc/dev', name: 'dev', title: 'T1', body: 'B1', phones: [A] })
  r.n.report({ id: 'rep-2', key: 'pc/web', name: 'web', title: 'T2', body: 'B2', phones: [A] })
  r.fire()
  assert.equal(r.sent.length, 1)
  assert.equal(r.sent[0].tag, 'report:rep-2')
})

test('mute: a muted phone does not affect another phone', () => {
  const r = rig()
  r.mute(A, 'pc/dev')
  r.fin('pc/dev', { phones: [A, B] })
  r.fire()
  assert.deepEqual(r.sent.map(s => s.phone), [B])
})

test('mute: a fully dropped flush does not consume the per-minute budget', () => {
  const r = rig()
  for (let i = 0; i < 6; i++) {
    r.mute(A, `pc/s${i}`)
    r.fin(`pc/s${i}`); r.fire()
  }
  assert.deepEqual(r.sent, [])
  for (let i = 0; i < 5; i++) { r.fin(`pc/m${i}`); r.fire() }
  assert.equal(r.sent.length, 5, 'all five sends of the minute are still available')
})

// ---- createPrefs: the muted list ----

test('createPrefs: muted keys persist across a reload; set() keeps them; an old-format file loads', () => {
  const dir = tmpDir('mesh-prefs-')
  const p = createPrefs({ dir })
  assert.deepEqual(p.muted(A), [])
  assert.equal(p.setMuted(A, 'pc/dev', true), true)
  assert.deepEqual(p.muted(A), ['pc/dev'])
  assert.equal(p.isMuted(A, 'pc/dev'), true)
  assert.equal(p.isMuted(A, 'pc/web'), false)
  assert.equal(p.set(A, 'mine'), true)
  assert.deepEqual(p.muted(A), ['pc/dev'], 'set() does not drop the muted list')
  assert.equal(p.scope(A), 'mine')

  const file = JSON.parse(fs.readFileSync(path.join(dir, 'push-prefs.json'), 'utf8'))
  assert.deepEqual(file.prefs[A], { scope: 'mine', muted: ['pc/dev'] })
  const q = createPrefs({ dir })
  assert.deepEqual(q.muted(A), ['pc/dev'])
  assert.equal(q.scope(A), 'mine')
  assert.equal(q.isMuted(A, 'pc/dev'), true)
})

test('createPrefs: an old file without muted loads; an entry with only muted loads and keeps the default scope', () => {
  const dir = tmpDir('mesh-prefs-')
  const file = path.join(dir, 'push-prefs.json')
  fs.writeFileSync(file, JSON.stringify({ prefs: { [A]: { scope: 'mine' }, [B]: { muted: ['pc/dev'] } } }))
  const p = createPrefs({ dir })
  assert.equal(p.scope(A), 'mine')
  assert.deepEqual(p.muted(A), [])
  assert.equal(p.scope(B), 'all')
  assert.deepEqual(p.muted(B), ['pc/dev'])
  assert.equal(p.isMuted(B, 'pc/dev'), true)
})

test('createPrefs: at most 50 muted keys per phone, deduped; removing always works; the phone cap applies', () => {
  const dir = tmpDir('mesh-prefs-')
  const p = createPrefs({ dir })
  for (let i = 0; i < 50; i++) assert.equal(p.setMuted(A, `pc/s${i}`, true), true)
  assert.equal(p.muted(A).length, 50)
  assert.equal(p.setMuted(A, 'pc/extra', true), false, 'the 51st key')
  assert.equal(p.setMuted(A, 'pc/s0', true), true, 'already muted: a no-op that succeeds')
  assert.equal(p.muted(A).length, 50)
  assert.equal(p.setMuted(A, 'pc/s0', false), true)
  assert.equal(p.muted(A).length, 49)
  assert.equal(p.setMuted(A, 'pc/extra', true), true)
  assert.equal(p.muted(A).length, 50)
  assert.equal(p.setMuted(B, 'pc/dev', false), true, 'removing from an unknown phone works')

  const q = createPrefs({ dir: tmpDir('mesh-prefs-') })
  for (let i = 0; i < 20; i++) q.set(`n/p${i}`, 'all')
  assert.equal(q.setMuted('n/new', 'pc/dev', true), false, 'the 21st phone')
  assert.equal(q.setMuted('n/p0', 'pc/dev', true), true, 'an existing phone can still mute')
})
