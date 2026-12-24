// Self-update watcher for mesh-agentd: watches codeRev() on a timer, waits for changes to stabilize,
// defers while headless runs are in progress, writes a one-shot guard file, and triggers an orderly
// non-zero exit (75) so the OS login task restarts the daemon with the new code.
import fs from 'node:fs'
import path from 'node:path'
import { codeRev, runsInProgress } from './agentd-ensure.js'
import { writeAtomic, oneLine } from './atomic-write.js'

const defaultAlive = pid => {
  try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

export function createSelfUpdate({
  home,
  startRev,
  codeRevImpl = codeRev,
  runsInProgressImpl = runsInProgress,
  busy = () => 0,
  supervised = process.env.MESH_AGENTD_SUPERVISED === '1',
  alive = defaultAlive,
  now = Date.now,
  setTimer = setInterval,
  clearTimer = clearInterval,
  logger = () => {},
  onRestart = () => {},
  intervalMs = 300_000,
  stableMs = 30_000,
  guardMs = 6 * 3600 * 1000,
} = {}) {
  const guardFile = path.join(home, 'agentd', 'selfupdate.json')
  let candidate = null
  let timer = null
  let stopped = false
  let restarted = false
  let lastErrMsg = null
  let deferredRev = null
  let guardedRev = null
  let unsupervisedRev = null

  const say = m => { try { logger?.(oneLine(m)) } catch { /* diagnostics only */ } }

  function check() {
    if (restarted) return 'guarded'

    let rev
    try {
      rev = codeRevImpl()
      lastErrMsg = null
    } catch (e) {
      const msg = oneLine(e?.message ?? e)
      if (msg !== lastErrMsg) {
        lastErrMsg = msg
        say(`self-update: code check failed: ${msg}`)
      }
      return 'error'
    }

    if (rev === startRev) {
      candidate = null
      deferredRev = null
      guardedRev = null
      unsupervisedRev = null
      return 'same'
    }

    const t = now()
    if (!candidate || candidate.rev !== rev) {
      candidate = { rev, at: t }
      deferredRev = null
      guardedRev = null
      unsupervisedRev = null
      return 'seen'
    }

    if (t - candidate.at < stableMs) return 'waiting'

    const running = runsInProgressImpl(home, alive) + busy()
    if (running > 0) {
      if (deferredRev !== rev) {
        deferredRev = rev
        say(`self-update: restart deferred, ${running} run(s) in progress`)
      }
      return 'deferred'
    }

    const guard = readJson(guardFile)
    if (guard && guard.to_rev === rev && Number.isFinite(guard.at) && t - guard.at < guardMs) {
      if (guardedRev !== rev) {
        guardedRev = rev
        say(`self-update: already restarted for code ${rev}; run mesh-agentd --ensure`)
      }
      return 'guarded'
    }

    if (!supervised) {
      if (unsupervisedRev !== rev) {
        unsupervisedRev = rev
        say(`self-update: code changed (${startRev} -> ${rev}) but this daemon is not run by the login task; run mesh-agentd --ensure`)
      }
      return 'unsupervised'
    }

    try {
      writeAtomic(guardFile, JSON.stringify({ from_rev: startRev, to_rev: rev, at: t }, null, 2))
    } catch (e) {
      const msg = oneLine(e?.message ?? e)
      if (msg !== lastErrMsg) {
        lastErrMsg = msg
        say(`self-update: failed to write guard file: ${msg}`)
      }
      return 'error'
    }

    restarted = true
    say(`self-update: code changed (${startRev} -> ${rev}); restarting`)
    onRestart()
    return 'restart'
  }

  function start() {
    if (timer || restarted) return
    stopped = false
    check()
    if (stopped || restarted) return
    timer = setTimer(() => {
      if (!stopped && !restarted) check()
    }, intervalMs)
    timer?.unref?.()
  }

  function stop() {
    stopped = true
    if (timer) {
      clearTimer(timer)
      timer = null
    }
  }

  return { start, stop, check }
}
