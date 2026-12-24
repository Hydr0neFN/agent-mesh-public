#!/usr/bin/env node
// mesh-agentd: per-machine helper that starts and stops Claude Code sessions for the phone (docs/MOBILE.md,
// "Start and stop sessions"). Run at login by the task `--ensure` installs. Registers as <this node>/agentd, long-polls
// the hub for control requests and answers them from ~/.agent-mesh/agentd.json, whose roots and presets the hub
// and the phone can never change. One daemon per user: ~/.agent-mesh/agentd/agentd.pid.
//
//   mesh-agentd [run]                    the daemon (also answers `mesh start` from this machine through <home>/agentd/local)
//   mesh-agentd --ensure [--dry-run]     install / update: default config, login task, (re)start the daemon, `mesh` on PATH
//                                        (also `mesh-agentd ensure`); run after every pull
//   mesh-agentd dirs                     print the roots and presets as this machine resolves them
//   mesh-agentd run-session <id>         (internal) the process inside a session's terminal window
import crypto from 'node:crypto'
import { loadHubUrls, createHubClient, HubError } from '../lib/hubclient.js'
import { createAgent, hubAskStatus, loadConfig, checkPresets, configFile, runSession, SESSION_ID_RE, pruneRecords, agentdHome } from '../lib/agentd.js'
import { createWorkerRunner } from '../lib/worker.js'
import { ensure, codeRev, claimPidFile, releasePidFile } from '../lib/agentd-ensure.js'
import { log, meshHome } from '../lib/util.js'
import { spoolDir, prepareSpool, serveSpool } from '../lib/localstart.js'
import { createBalanceReporter, balanceEnabled } from '../lib/balance.js'
import { createSelfUpdate } from '../lib/selfupdate.js'
import { createWorkerApproval } from '../lib/worker-approval.js'
import { teeStderr } from '../lib/agentd-log.js'
import path from 'node:path'

const TAG = 'mesh-agentd'
const SESSION = 'agentd'
const POLL_WAIT_S = 25
const sleep = ms => new Promise(r => setTimeout(r, ms))

async function daemon() {
  if (process.platform === 'win32' && process.env.MESH_AGENTD_SUPERVISED === '1') teeStderr(path.join(agentdHome(), 'agentd.log'))
  const hub = createHubClient(loadHubUrls(), { logger: m => log(TAG, m) })
  const rev = codeRev()
  // Set before the claim: a signal with no listener ends the process at once, without 'exit', and leaves the pidfile. These two
  // cover the time until the full shutdown below takes over. The release does nothing while the pidfile is not ours.
  const quit = () => process.exit(0)
  process.on('exit', () => releasePidFile())
  process.on('SIGINT', quit)
  process.on('SIGTERM', quit)
  const claim = await claimPidFile({ rev })
  if (!claim.ok) {
    log(TAG, `another mesh-agentd is running${claim.pid ? ` (pid ${claim.pid})` : ''}; not starting a second one`)
    process.exitCode = 3      // not a failure: the Windows launcher must not try again
    return
  }
  const cfg = loadConfig()
  const { problems } = checkPresets(cfg)
  for (const p of [...cfg.problems, ...problems]) log(TAG, `config: ${p}`)
  log(TAG, `code ${rev}, pid ${process.pid}; roots ${cfg.roots.join(', ') || '(none)'}; ${cfg.dirs.length} preset${cfg.dirs.length === 1 ? '' : 's'} in ${configFile()}`)
  log(TAG, `sessions start ${cfg.mode}, permission mode ${cfg.permission_mode} unless a directory says otherwise`)
  pruneRecords(agentdHome())

  const sessionId = `agentd-${crypto.randomUUID()}`
  let token = null
  let nodeName = ''
  let stopping = false
  let restartRequested = false
  const abort = new AbortController()
  const headers = () => ({ 'x-mesh-token': token, 'x-mesh-session-id': sessionId })

  // A phone message for a conversation an interactive claude holds goes to it as a mesh message (the postman
  // wakes it, it shows in that terminal), found through the hub: a peer of this node with that Claude session id
  // that is online. The hub stamps it with this node's trust level, like any message from here.
  async function route({ claudeSession, text }) {
    let peers
    try { peers = (await hub.call('GET', '/v1/peers', undefined, { headers: headers(), signal: abort.signal })).peers ?? [] } catch (e) { return { ok: false, code: 'hub_unreachable', message: 'cannot reach the hub to deliver the message' } }
    const p = peers.find(x => x.self && x.session_id === claudeSession && x.online)
    if (!p) return { ok: false, code: 'session_busy', message: 'an interactive claude holds that session but its mesh connection is offline' }
    try {
      await hub.call('POST', '/v1/send', { to: p.address, text: `Message from the phone:

${text}`, from_session: SESSION }, { headers: headers(), signal: abort.signal })
    } catch (e) { return { ok: false, code: 'send_failed', message: `the hub refused the message (${e.message})` } }
    return { ok: true, address: p.address }
  }
  const worker = createWorkerRunner({
    home: agentdHome(),
    logger: m => log(TAG, m),
    report: async payload => {
      if (!token) return false
      await hub.call('POST', '/v1/worker/result', { session: SESSION, ...payload }, { headers: headers(), signal: abort.signal })
    },
  })
  const workerApproval = createWorkerApproval({
    home: meshHome(),
    configFile: configFile(),
    hub,
    session: SESSION,
    headers,
    getNode: () => nodeName,
    logger: m => log(TAG, m),
  })
  const agent = createAgent({ logger: m => log(TAG, m), router: route, askStatus: hubAskStatus({ call: (...a) => hub.call(...a), session: SESSION, headers, signal: abort.signal }), workerRunner: worker,
    fetchFile: ({ id, n, target, timeoutMs }) => hub.call('GET', `/v1/control/file?session=${SESSION}&id=${encodeURIComponent(id)}&n=${n}`, undefined, { headers: headers(), signal: abort.signal, saveTo: target, timeoutMs }) })

  async function register() {
    for (let wait = 2000; !stopping; wait = Math.min(wait * 2, 30_000)) {
      try {
        const r = await hub.call('POST', '/v1/register', { session: SESSION, session_id: sessionId, derived: false, poll_wait_s: POLL_WAIT_S }, { signal: abort.signal })
        token = r.token
        nodeName = String(r.address ?? '').split('/')[0]
        worker.setNode(nodeName)
        log(TAG, `registered as ${r.address} (hub ${hub.url})`)
        return
      } catch (e) {
        if (stopping) return
        log(TAG, `register failed: ${e.message}; retrying in ${wait / 1000}s`)
        await sleep(wait)
      }
    }
  }

  async function answer(req, receivedAt) {
    const deadline = receivedAt + Math.max(0, Number(req.expires_in_ms) || 0)
    const out = await agent.handle(req.action, req.params ?? {}, { deadline, request: req.id })
    const body = out.ok ? { ok: true, result: out.result } : { ok: false, denied: out.denied === true, code: out.code, message: out.message }
    try {
      await hub.call('POST', '/v1/control/result', { session: SESSION, id: req.id, ...body }, { headers: headers(), signal: abort.signal })
    } catch (e) {
      log(TAG, `result for ${req.action} ${req.id} not delivered: ${e.message}`)   // e.g. 409 expired: the phone already gave up
    }
  }

  // `mesh start` on this machine: requests dropped in an owner-only spool directory (lib/localstart.js)
  const spoolPath = spoolDir(agentdHome())
  try {
    const prep = prepareSpool(spoolPath)
    log(TAG, prep.ok ? `local start: listening in ${spoolPath}` : `local start: ${spoolPath} is not safe, requests are ignored: ${prep.problem}`)
  } catch (e) {
    log(TAG, `local start: cannot prepare ${spoolPath}: ${e.message}`)
  }
  const spool = serveSpool({ agent, dir: spoolPath, logger: m => log(TAG, m) })

  let balance = null
  let selfUpdate = null
  const shutdown = async () => {
    if (stopping) return
    stopping = true
    selfUpdate?.stop()
    workerApproval.stop()
    spool.stop()
    balance?.stop()
    abort.abort()
    log(TAG, 'stopping (window sessions keep running; headless runs in progress end with it)')
    await agent.shutdown().catch(() => {})
    if (token) await hub.call('POST', '/v1/unregister', { session: SESSION }, { timeoutMs: 2000, headers: headers() }).catch(() => {})
    releasePidFile()
    process.exit(restartRequested ? 75 : 0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  process.off('SIGINT', quit)
  process.off('SIGTERM', quit)
  selfUpdate = createSelfUpdate({
    home: meshHome(),
    startRev: rev,
    busy: () => worker.activeCount(),
    logger: m => log(TAG, m),
    onRestart: () => {
      if (stopping) return
      restartRequested = true
      shutdown()
    },
  })
  selfUpdate.start()

  await register()
  // provider balance for the phone: only on a machine with a key file (or MESH_BALANCE=1); the key never leaves lib/balance.js
  if (token && !stopping) {
    if (balanceEnabled()) {
      balance = createBalanceReporter({
        logger: m => log(TAG, m),
        post: async report => {
          if (!token) return false      // not registered (yet): skipped, retried later
          await hub.call('POST', '/v1/agentd/balance', { session: SESSION, ...report }, { headers: headers(), signal: abort.signal })
        },
        cacheFile: path.join(agentdHome(), 'balance.json'),
        triggerFile: path.join(agentdHome(), 'balance-refresh'),
      })
      balance.start()
      log(TAG, 'balance: reporting deepseek (every 30 min and after each run)')
    } else log(TAG, 'balance: no key file, not reporting')
  }
  // answers a previous agentd left waiting: settled now that the hub token exists (the ask-status check needs it)
  if (token && !stopping) { agent.recoverAnswers(); worker.flushReports(); workerApproval.start() }
  let failures = 0
  while (!stopping) {
    try {
      const r = await hub.call('GET', `/v1/control/poll?session=${SESSION}&wait=${POLL_WAIT_S}`, undefined, { headers: headers(), timeoutMs: (POLL_WAIT_S + 15) * 1000, signal: abort.signal })
      failures = 0
      const at = Date.now()
      for (const req of r.requests ?? []) {
        const done = answer(req, at)
        if (req.action !== 'start_files') await done      // a download must not hold up Stop and the other requests
      }
    } catch (e) {
      if (stopping) break
      if (e instanceof HubError && [401, 404, 409].includes(e.status)) { log(TAG, `hub forgot this session (${e.status}); registering again`); await register(); if (token && !stopping) { worker.flushReports(); workerApproval.start() } continue }
      failures++
      const wait = Math.min(30_000, 1000 * 2 ** Math.min(failures, 5))
      log(TAG, `poll failed: ${e.message}; retrying in ${wait / 1000}s`)
      await sleep(wait)
    }
  }
  if (restartRequested) process.exitCode = 75
}

function dirs() {
  const cfg = loadConfig()
  const { presets, problems } = checkPresets(cfg)
  console.log(`config: ${configFile()}`)
  console.log(`mode: ${cfg.mode}   permission_mode: ${cfg.permission_mode}`)
  for (const p of [...cfg.problems, ...problems]) console.log(`problem: ${p}`)
  console.log(`roots: ${cfg.roots.length ? '' : '(none: no directory is allowed)'}`)
  for (const r of cfg.roots) console.log(`  ${r === '*' ? '*  (any directory on this machine)' : r}`)
  console.log(`presets: ${presets.length ? '' : '(none)'}`)
  for (const { entry: d, real } of presets) {
    console.log(`  ${real ? 'ok     ' : 'MISSING'} ${d.path}${real && real !== d.path ? ` -> ${real}` : ''}${d.label !== (d.path.split(/[\\/]/).pop() || d.path) ? `  label=${d.label}` : ''}${d.model ? `  model=${d.model}` : ''}${d.permission_mode ? `  permission_mode=${d.permission_mode}` : ''}${d.allowed_tools ? `  allowed_tools=${d.allowed_tools.join(',')}` : ''}${d.prompt ? '  (default prompt)' : ''}`)
  }
}

async function install(args) {
  const unknown = args.filter(a => a !== '--dry-run')
  if (unknown.length) { console.error(`usage: mesh-agentd --ensure [--dry-run]`); return 2 }
  const { lines, code } = await ensure({ dryRun: args.includes('--dry-run') })
  for (const l of lines) console.log(l)
  return code
}

const [cmd = 'run', arg] = process.argv.slice(2)
try {
  if (cmd === 'run') await daemon()
  else if (cmd === '--ensure' || cmd === 'ensure') process.exitCode = await install(process.argv.slice(3))
  else if (cmd === 'dirs') dirs()
  else if (cmd === 'run-session' && SESSION_ID_RE.test(String(arg))) process.exitCode = await runSession(arg, { home: agentdHome() })
  else { console.error('usage: mesh-agentd [run | --ensure [--dry-run] | dirs]'); process.exitCode = 2 }
} catch (e) {
  log(TAG, e.message)
  process.exitCode = 1
}
