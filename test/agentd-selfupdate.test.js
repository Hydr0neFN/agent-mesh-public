// agentd self-update watcher (lib/selfupdate.js): stability window, flapping rev, runsInProgress
// deferral, one-shot guard file (no restart loop), error deduplication, and timer lifecycle.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createSelfUpdate } from '../lib/selfupdate.js'

const tmpHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'selfupdate-test-'))

function fakeTimers() {
  const timers = []
  const cleared = []
  let nextId = 1
  return {
    timers,
    cleared,
    setTimer(fn, ms) {
      const h = { id: nextId++, fn, ms, unreffed: false, unref() { h.unreffed = true } }
      timers.push(h)
      return h
    },
    clearTimer(h) {
      cleared.push(h.id)
    },
  }
}

test('same rev -> same; changed once -> seen -> waiting -> restart with one log line and guard file', () => {
  const home = tmpHome()
  let t = 1_000_000
  let rev = 'rev1'
  let restarts = 0
  const logs = []
  const su = createSelfUpdate({
    home,
    startRev: 'rev1',
    codeRevImpl: () => rev,
    runsInProgressImpl: () => 0,
    supervised: true,
    now: () => t,
    logger: m => logs.push(m),
    onRestart: () => { restarts++ },
    stableMs: 30_000,
    guardMs: 6 * 3600 * 1000,
  })

  assert.equal(su.check(), 'same')
  assert.equal(restarts, 0)
  assert.equal(logs.length, 0)

  rev = 'rev2'
  assert.equal(su.check(), 'seen')
  assert.equal(restarts, 0)

  t += 29_999
  assert.equal(su.check(), 'waiting')
  assert.equal(restarts, 0)
  assert.equal(logs.length, 0)

  t += 1
  assert.equal(su.check(), 'restart')
  assert.equal(restarts, 1)
  assert.deepEqual(logs, ['self-update: code changed (rev1 -> rev2); restarting'])

  const guard = JSON.parse(fs.readFileSync(path.join(home, 'agentd', 'selfupdate.json'), 'utf8'))
  assert.deepEqual(guard, { from_rev: 'rev1', to_rev: 'rev2', at: t })
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.join(home, 'agentd', 'selfupdate.json')).mode & 0o777, 0o600)
  }

  // A check after restart does not call onRestart again (even if rev changes or guardMs passes)
  rev = 'rev3'
  t += 10 * 3600 * 1000
  su.check()
  assert.equal(restarts, 1)
})

test('flapping rev never restarts', () => {
  const home = tmpHome()
  let t = 1_000_000
  let rev = 'rev2'
  let restarts = 0
  const su = createSelfUpdate({
    home,
    startRev: 'rev1',
    codeRevImpl: () => rev,
    runsInProgressImpl: () => 0,
    supervised: true,
    now: () => t,
    onRestart: () => { restarts++ },
    stableMs: 30_000,
  })

  assert.equal(su.check(), 'seen')
  t += 20_000
  rev = 'rev3'
  assert.equal(su.check(), 'seen')
  t += 20_000
  rev = 'rev2'
  assert.equal(su.check(), 'seen')
  t += 40_000
  rev = 'rev3'
  assert.equal(su.check(), 'seen')
  assert.equal(restarts, 0)
  assert.equal(fs.existsSync(path.join(home, 'agentd', 'selfupdate.json')), false)
})

test('deferred while runsInProgress > 0 then restarts when 0', () => {
  const home = tmpHome()
  let t = 1_000_000
  let running = 2
  let restarts = 0
  const logs = []
  const aliveFn = () => true
  const seenAlive = []
  const su = createSelfUpdate({
    home,
    startRev: 'rev1',
    codeRevImpl: () => 'rev2',
    runsInProgressImpl: (h, a) => { seenAlive.push([h, a]); return running },
    supervised: true,
    alive: aliveFn,
    now: () => t,
    logger: m => logs.push(m),
    onRestart: () => { restarts++ },
    stableMs: 30_000,
  })

  assert.equal(su.check(), 'seen')
  t += 30_000
  assert.equal(su.check(), 'deferred')
  assert.equal(su.check(), 'deferred')
  assert.equal(restarts, 0)
  assert.deepEqual(seenAlive[0], [home, aliveFn])
  assert.deepEqual(logs, ['self-update: restart deferred, 2 run(s) in progress'])

  running = 0
  t += 1000
  assert.equal(su.check(), 'restart')
  assert.equal(restarts, 1)
  assert.deepEqual(logs, [
    'self-update: restart deferred, 2 run(s) in progress',
    'self-update: code changed (rev1 -> rev2); restarting',
  ])
})

test('guard file prevents restart loop within guardMs and allows restart after guardMs', () => {
  const home = tmpHome()
  let t = 1_000_000
  let restarts = 0
  const logs = []

  const su1 = createSelfUpdate({
    home,
    startRev: 'rev1',
    codeRevImpl: () => 'rev2',
    runsInProgressImpl: () => 0,
    supervised: true,
    now: () => t,
    logger: m => logs.push(m),
    onRestart: () => { restarts++ },
    stableMs: 30_000,
    guardMs: 6 * 3600 * 1000,
  })
  assert.equal(su1.check(), 'seen')
  t += 30_000
  assert.equal(su1.check(), 'restart')
  assert.equal(restarts, 1)

  // Fresh createSelfUpdate (simulates daemon restarted by scheduler still on old startRev vs disk rev2)
  t += 60_000
  const logs2 = []
  const su2 = createSelfUpdate({
    home,
    startRev: 'rev1',
    codeRevImpl: () => 'rev2',
    runsInProgressImpl: () => 0,
    supervised: true,
    now: () => t,
    logger: m => logs2.push(m),
    onRestart: () => { restarts++ },
    stableMs: 30_000,
    guardMs: 6 * 3600 * 1000,
  })
  assert.equal(su2.check(), 'seen')
  t += 30_000
  assert.equal(su2.check(), 'guarded')
  assert.equal(su2.check(), 'guarded')
  assert.equal(restarts, 1)
  assert.deepEqual(logs2, ['self-update: already restarted for code rev2; run mesh-agentd --ensure'])

  // After guardMs elapses -> restarts again
  t += 6 * 3600 * 1000
  assert.equal(su2.check(), 'restart')
  assert.equal(restarts, 2)
})

test('codeRevImpl throws -> error and logs once per distinct message', () => {
  const home = tmpHome()
  let err = new Error('ENOENT: missing lib/foo.js')
  const logs = []
  const su = createSelfUpdate({
    home,
    startRev: 'rev1',
    codeRevImpl: () => { if (err) throw err; return 'rev1' },
    logger: m => logs.push(m),
  })

  assert.equal(su.check(), 'error')
  assert.equal(su.check(), 'error')
  assert.equal(logs.length, 1)
  assert.match(logs[0], /ENOENT: missing lib\/foo\.js/)

  err = new Error('EACCES: locked')
  assert.equal(su.check(), 'error')
  assert.equal(logs.length, 2)
  assert.match(logs[1], /EACCES: locked/)

  err = null
  assert.equal(su.check(), 'same')
})

test('start runs check immediately, schedules unreffed interval, and stop clears timer', () => {
  const home = tmpHome()
  let t = 1_000_000
  let rev = 'rev1'
  let restarts = 0
  const ft = fakeTimers()
  const su = createSelfUpdate({
    home,
    startRev: 'rev1',
    codeRevImpl: () => rev,
    runsInProgressImpl: () => 0,
    supervised: true,
    now: () => t,
    setTimer: ft.setTimer,
    clearTimer: ft.clearTimer,
    onRestart: () => { restarts++ },
    intervalMs: 300_000,
    stableMs: 30_000,
  })

  su.start()
  assert.equal(ft.timers.length, 1)
  assert.equal(ft.timers[0].ms, 300_000)
  assert.equal(ft.timers[0].unreffed, true)

  rev = 'rev2'
  t += 300_000
  ft.timers[0].fn()
  assert.equal(restarts, 0)

  t += 300_000
  ft.timers[0].fn()
  assert.equal(restarts, 1)

  su.stop()
  assert.deepEqual(ft.cleared, [ft.timers[0].id])
})

test('unsupervised daemon logs once per rev, does not write guard file or call onRestart, and returns unsupervised', () => {
  const home = tmpHome()
  let t = 1_000_000
  let rev = 'rev2'
  let restarts = 0
  const logs = []
  const savedEnv = process.env.MESH_AGENTD_SUPERVISED
  delete process.env.MESH_AGENTD_SUPERVISED
  try {
    const su = createSelfUpdate({
      home,
      startRev: 'rev1',
      codeRevImpl: () => rev,
      runsInProgressImpl: () => 0,
      now: () => t,
      logger: m => logs.push(m),
      onRestart: () => { restarts++ },
      stableMs: 30_000,
    })

    assert.equal(su.check(), 'seen')
    t += 30_000
    assert.equal(su.check(), 'unsupervised')
    assert.equal(su.check(), 'unsupervised')
    assert.equal(restarts, 0)
    assert.equal(fs.existsSync(path.join(home, 'agentd', 'selfupdate.json')), false)
    assert.deepEqual(logs, [
      'self-update: code changed (rev1 -> rev2) but this daemon is not run by the login task; run mesh-agentd --ensure',
    ])

    // Another rev logs once more for the new rev
    rev = 'rev3'
    assert.equal(su.check(), 'seen')
    t += 30_000
    assert.equal(su.check(), 'unsupervised')
    assert.equal(su.check(), 'unsupervised')
    assert.equal(restarts, 0)
    assert.equal(logs.length, 2)
    assert.equal(logs[1], 'self-update: code changed (rev1 -> rev3) but this daemon is not run by the login task; run mesh-agentd --ensure')
  } finally {
    if (savedEnv === undefined) delete process.env.MESH_AGENTD_SUPERVISED
    else process.env.MESH_AGENTD_SUPERVISED = savedEnv
  }
})

test('deferred while busy() > 0 then restarts when busy() drops to 0', () => {
  const home = tmpHome()
  let t = 1_000_000
  let busyJobs = 2
  let restarts = 0
  const logs = []
  const su = createSelfUpdate({
    home,
    startRev: 'rev1',
    codeRevImpl: () => 'rev2',
    runsInProgressImpl: () => 1,
    busy: () => busyJobs,
    supervised: true,
    now: () => t,
    logger: m => logs.push(m),
    onRestart: () => { restarts++ },
    stableMs: 30_000,
  })

  assert.equal(su.check(), 'seen')
  t += 30_000
  assert.equal(su.check(), 'deferred')
  assert.deepEqual(logs, ['self-update: restart deferred, 3 run(s) in progress'])

  // Even when runsInProgressImpl is 0, busy() > 0 still defers
  const logsOnlyBusy = []
  const suBusy = createSelfUpdate({
    home,
    startRev: 'rev1',
    codeRevImpl: () => 'rev2',
    runsInProgressImpl: () => 0,
    busy: () => busyJobs,
    supervised: true,
    now: () => t,
    logger: m => logsOnlyBusy.push(m),
    onRestart: () => { restarts++ },
    stableMs: 30_000,
  })
  assert.equal(suBusy.check(), 'seen')
  t += 30_000
  assert.equal(suBusy.check(), 'deferred')
  assert.equal(suBusy.check(), 'deferred')
  assert.equal(restarts, 0)
  assert.deepEqual(logsOnlyBusy, ['self-update: restart deferred, 2 run(s) in progress'])

  busyJobs = 0
  t += 1000
  assert.equal(suBusy.check(), 'restart')
  assert.equal(restarts, 1)
})
