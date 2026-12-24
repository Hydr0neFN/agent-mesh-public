// agentd worker runner (lib/worker.js + lib/agentd.js worker_* actions): profile validation,
// symlink/junction root resolution, gate matrix, argv/env/stdin isolation, timeout kill,
// result bounding & redaction, concurrency & rate limiting, idempotency, cancel, restart recovery,
// 7-day pruning, audit log, and hub result reporting.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { tmpDir } from './helpers.js'
import { createAgent, loadConfig } from '../lib/agentd.js'
import {
  parseProfiles,
  assertSafeArgv,
  buildArgv,
  boundResult,
  pruneWorkerRecords,
  createWorkerRunner,
  READ_TOOLS,
  DISALLOWED_TOOLS,
  MAX_WORKER_RESULT_CHARS,
  KEEP_WORKER_MS,
} from '../lib/worker.js'

const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until(fn, what = 'condition', ms = 8000) {
  const end = Date.now() + ms
  for (;;) {
    let v
    try { v = await fn() } catch { v = false }
    if (v) return v
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`)
    await sleep(40)
  }
}

const jid = n => `wj_${String(n).padStart(16, '0')}`

function layout() {
  const root = fs.realpathSync.native(tmpDir('worker-'))
  const work = path.join(root, 'work')
  const outside = path.join(root, 'outside')
  fs.mkdirSync(work, { recursive: true })
  fs.mkdirSync(outside, { recursive: true })
  fs.writeFileSync(path.join(root, 'file.txt'), 'x')
  let link = null
  try {
    fs.symlinkSync(outside, path.join(root, 'link'), 'junction')
    link = path.join(root, 'link')
  } catch { /* no symlink/junction permission on this host */ }
  return { root, work, outside, link }
}

function fakeClaude() {
  const dir = tmpDir('worker-fake-')
  const log = path.join(dir, 'calls.jsonl')
  const script = path.join(dir, 'fake-claude.cjs')
  fs.writeFileSync(script, `
const fs = require('node:fs')
const args = process.argv.slice(2)
let input = ''
process.stdin.on('data', d => { input += d }).on('end', () => {
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({
    args,
    cwd: process.cwd(),
    input,
    pid: process.pid,
    env: {
      MESH_WORKER_JOB: process.env.MESH_WORKER_JOB ?? null,
      CLAUDE_CODE_SESSION_ID: process.env.CLAUDE_CODE_SESSION_ID ?? null,
      MESH_SESSION: process.env.MESH_SESSION ?? null,
      MESH_AGENTD_RUN: process.env.MESH_AGENTD_RUN ?? null,
    },
  }) + '\\n')
  const sid = args[args.indexOf('--session-id') + 1]
  const finish = () => {
    if (input.startsWith('LONG:')) {
      const n = Number(input.slice(5)) || 9000
      console.log(JSON.stringify({ type: 'result', is_error: false, result: 'a'.repeat(n), session_id: sid }))
      return
    }
    if (input.startsWith('EMOJI_CUT:')) {
      const n = Number(input.slice(10)) || 8191
      console.log(JSON.stringify({ type: 'result', is_error: false, result: 'a'.repeat(n) + '\\u{1F600}' + 'z'.repeat(1000), session_id: sid }))
      return
    }
    if (input.includes('SECRET')) {
      console.error('stderr password=supersecretvalue')
      console.log(JSON.stringify({ type: 'result', is_error: false, result: 'found Bearer secret_token_12345678 in log', session_id: sid }))
      return
    }
    if (input.includes('FAIL')) {
      console.error('bad stderr line')
      console.log(JSON.stringify({ type: 'result', is_error: true, result: 'worker failed badly', session_id: sid }))
      process.exit(1)
    }
    if (input.includes('CRASH')) {
      console.error('fatal crash')
      process.exit(2)
    }
    console.log(JSON.stringify({ type: 'result', is_error: false, result: 'ok: ' + input.trim(), session_id: sid }))
  }
  if (input.includes('SLOW')) {
    const t = setTimeout(finish, 60_000)
    process.on('SIGTERM', () => { clearTimeout(t); process.exit(143) })
  } else {
    finish()
  }
})
`)
  return {
    script,
    calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : []),
  }
}

function makeEnv(L, { profiles, extra = {} } = {}) {
  const fc = fakeClaude()
  const meshHome = tmpDir('worker-meshhome-')
  const home = path.join(meshHome, 'agentd')
  const reports = []
  let curProfiles = profiles ?? {
    ro: { root: L.work, permission_mode: 'plan', model: 'sonnet', label: 'Review' },
    rw: { root: L.work, permission_mode: 'acceptEdits', model: 'sonnet', max_turns: 10, timeout_s: 60, allowed_tools: ['Read', 'Edit'], label: 'Edit' },
  }
  const cfgObj = () => ({
    dirs: [],
    roots: [L.work], // deliberately narrow agentd roots: worker profiles are NOT limited by agentd roots
    problems: [],
    max_sessions: 5,
    claude_bin: fc.script,
    terminal: 'auto',
    mode: 'headless',
    permission_mode: 'bypassPermissions',
    worker_profiles: curProfiles,
  })
  const agent = createAgent({
    home,
    loadConfigImpl: cfgObj,
    env: { ...process.env, CLAUDE_CODE_SESSION_ID: 'leaked-cid', MESH_SESSION: 'leaked-ms', MESH_AGENTD_RUN: 'leaked-run' },
    registryDir: path.join(meshHome, 'registry'),
    stopGraceMs: 300,
    workerNode: 'worker-box',
    workerReport: async payload => { reports.push(payload) },
    ...extra,
  })
  return {
    agent,
    home,
    fc,
    reports,
    setProfiles: next => { curProfiles = next },
  }
}

test('profile validation: bypassPermissions rejected, required fields, ranges/defaults, READ_TOOLS write classification, loadConfig integration', () => {
  const L = layout()
  const { profiles, problems } = parseProfiles({
    worker_profiles: {
      'Bad Id!': { root: L.work, permission_mode: 'plan', model: 'sonnet' },
      bypassed: { root: L.work, permission_mode: 'bypassPermissions', model: 'sonnet' },
      nomode: { root: L.work, model: 'sonnet' },
      badmode: { root: L.work, permission_mode: 'yolo', model: 'sonnet' },
      nomodel: { root: L.work, permission_mode: 'plan' },
      badmodel: { root: L.work, permission_mode: 'plan', model: 'sonnet; rm -rf' },
      starroot: { root: '*', permission_mode: 'plan', model: 'sonnet' },
      relroot: { root: 'relative/dir', permission_mode: 'plan', model: 'sonnet' },
      ro_plan: { root: L.work, permission_mode: 'plan', model: 'sonnet', allowed_tools: ['Bash'] },
      ro_dontask: { root: L.work, permission_mode: 'dontAsk', model: 'haiku', allowed_tools: [...READ_TOOLS] },
      rw_dontask_empty: { root: L.work, permission_mode: 'dontAsk', model: 'sonnet' },
      rw_dontask_write: { root: L.work, permission_mode: 'dontAsk', model: 'sonnet', allowed_tools: ['Read', 'Edit'] },
      rw_accept: { root: L.work, permission_mode: 'acceptEdits', model: 'sonnet', allowed_tools: ['Read', 'bad;tool'] },
      rw_default: { root: L.work, permission_mode: 'default', model: 'opus', max_turns: 0, timeout_s: 99999, max_concurrent: 99, rate_per_hour: 0 },
      rw_auto: { root: L.work, permission_mode: 'auto', model: 'sonnet', max_turns: 5, timeout_s: 30, max_concurrent: 1, rate_per_hour: 50, label: 'Auto' },
    },
  })

  assert.equal(profiles['Bad Id!'], undefined)
  assert.equal(profiles.bypassed, undefined)
  assert.equal(profiles.nomode, undefined)
  assert.equal(profiles.badmode, undefined)
  assert.equal(profiles.nomodel, undefined)
  assert.equal(profiles.badmodel, undefined)
  assert.equal(profiles.starroot, undefined)
  assert.equal(profiles.relroot, undefined)

  assert.equal(profiles.ro_plan.write, false)
  assert.equal(profiles.ro_dontask.write, false)
  assert.equal(profiles.rw_dontask_empty.write, true)
  assert.equal(profiles.rw_dontask_write.write, true)
  assert.equal(profiles.rw_accept.write, true)
  assert.deepEqual(profiles.rw_accept.allowed_tools, ['Read'])
  assert.equal(profiles.rw_default.write, true)
  assert.deepEqual(
    [profiles.rw_default.max_turns, profiles.rw_default.timeout_s, profiles.rw_default.max_concurrent, profiles.rw_default.rate_per_hour],
    [20, 600, 2, 20],
  )
  assert.equal(profiles.rw_auto.write, true)
  assert.deepEqual(
    [profiles.rw_auto.max_turns, profiles.rw_auto.timeout_s, profiles.rw_auto.max_concurrent, profiles.rw_auto.rate_per_hour, profiles.rw_auto.label],
    [5, 30, 1, 50, 'Auto'],
  )
  assert.ok(problems.some(p => /bypassPermissions/.test(p)))
  assert.ok(problems.length >= 10)

  // loadConfig integration reports worker_profiles problems in cfg.problems
  const cfgFile = path.join(tmpDir('worker-cfg-'), 'agentd.json')
  fs.writeFileSync(cfgFile, JSON.stringify({
    worker_profiles: {
      bad: { root: '*', permission_mode: 'bypassPermissions', model: 'sonnet' },
      good: { root: L.work, permission_mode: 'plan', model: 'sonnet' },
    },
  }))
  const loaded = loadConfig(cfgFile)
  assert.ok(loaded.worker_profiles.good)
  assert.equal(loaded.worker_profiles.bad, undefined)
  assert.ok(loaded.problems.some(p => /worker_profiles\.bad/.test(p)))
})

test('parseProfiles: dirs keeps absolute and ~ entries, drops "*"/relative/NUL/long entries, caps at 20 and ignores non-lists', () => {
  const L = layout()
  const { profiles, problems } = parseProfiles({
    worker_profiles: {
      good: {
        root: L.work, permission_mode: 'plan', model: 'sonnet',
        dirs: [L.outside, '~/x', '~', '*', 'relative/dir', `${L.work}\0x`, 'x'.repeat(1025), 42],
      },
      many: {
        root: L.work, permission_mode: 'plan', model: 'sonnet',
        dirs: Array.from({ length: 21 }, () => L.outside),
      },
      badlist: { root: L.work, permission_mode: 'plan', model: 'sonnet', dirs: 'not-a-list' },
      none: { root: L.work, permission_mode: 'plan', model: 'sonnet' },
    },
  })

  assert.deepEqual(profiles.good.dirs, [L.outside, os.homedir() + '/x', os.homedir()])
  assert.ok(problems.some(p => /worker_profiles\.good: dirs entry ignored/.test(p)))
  assert.equal(profiles.many.dirs.length, 20)
  assert.ok(problems.some(p => /worker_profiles\.many: dirs entry ignored \(more than 20 entries\)/.test(p)))
  assert.deepEqual(profiles.badlist.dirs, [])
  assert.ok(problems.some(p => /worker_profiles\.badlist: dirs ignored/.test(p)))
  assert.deepEqual(profiles.none.dirs, [])
})

test('symlink/junction root resolves to real path on every submit; missing root -> profile_unavailable', async t => {
  const L = layout()
  const missingDir = path.join(L.root, 'missing')
  const { agent, fc } = makeEnv(L, {
    profiles: {
      missing: { root: missingDir, permission_mode: 'plan', model: 'sonnet' },
      ...(L.link ? { linked: { root: L.link, permission_mode: 'plan', model: 'sonnet' } } : {}),
    },
  })

  const miss = await agent.handle('worker_submit', {
    job_id: jid(1), profile: 'missing', task: 'check', caller: { node: 'mac', session: 'dev' }, trust: 'auto', approved: null,
  })
  assert.deepEqual([miss.ok, miss.code], [false, 'profile_unavailable'])
  assert.equal(fc.calls().length, 0)

  if (!L.link) return t.skip('symlink/junction creation is not permitted on this host')
  const ok = await agent.handle('worker_submit', {
    job_id: jid(2), profile: 'linked', task: 'check link', caller: { node: 'mac', session: 'dev' }, trust: 'auto', approved: null,
  })
  assert.equal(ok.ok, true, JSON.stringify(ok))
  assert.equal(ok.result.profile.root, L.outside)
  await until(() => fc.calls().length === 1, 'linked run')
  assert.equal(fs.realpathSync.native(fc.calls()[0].cwd), L.outside)
})

test('submit dir: root, subfolder and a dirs entry run there; outside, ../, symlink, missing and relative are rejected', async t => {
  const L = layout()
  const sub = path.join(L.work, 'sub')
  const dotdotSub = path.join(L.work, '..dotdot')
  const extra = path.join(L.outside, 'extra')
  const other = path.join(L.root, 'other')
  fs.mkdirSync(sub, { recursive: true })
  fs.mkdirSync(dotdotSub, { recursive: true })
  fs.mkdirSync(extra, { recursive: true })
  fs.mkdirSync(other, { recursive: true })
  let escape = null
  if (process.platform !== 'win32') {
    try {
      escape = path.join(L.work, 'escape-link')
      fs.symlinkSync(other, escape, 'dir')
    } catch { escape = null }
  }
  const { agent, fc } = makeEnv(L, {
    profiles: { ro: { root: L.work, permission_mode: 'plan', model: 'sonnet', max_concurrent: 10, dirs: [L.outside] } },
  })
  const caller = { node: 'mac', session: 'dirs' }
  const submit = (id, task, dir) => agent.handle('worker_submit', {
    job_id: jid(id), profile: 'ro', task, caller, trust: 'auto', approved: null,
    ...(dir !== undefined ? { dir } : {}),
  })

  // no dir: unchanged, cwd = root and no dir in the record
  assert.equal((await submit(40, 'plain')).ok, true)
  await until(() => fc.calls().length === 1, 'plain run')
  assert.equal(fs.realpathSync.native(fc.calls()[0].cwd), L.work)
  assert.equal((await agent.handle('worker_status', { job_id: jid(40) })).result.dir, undefined)

  // dir == root
  assert.equal((await submit(41, 'at root', L.work)).ok, true)
  await until(() => fc.calls().length === 2, 'root run')
  assert.equal(fs.realpathSync.native(fc.calls()[1].cwd), L.work)
  assert.equal((await agent.handle('worker_status', { job_id: jid(41) })).result.dir, L.work)

  // subfolder of root
  assert.equal((await submit(42, 'in sub', sub)).ok, true)
  await until(() => fc.calls().length === 3, 'sub run')
  assert.equal(fs.realpathSync.native(fc.calls()[2].cwd), sub)
  assert.equal((await agent.handle('worker_status', { job_id: jid(42) })).result.dir, sub)

  // inside a configured dirs entry
  assert.equal((await submit(43, 'in extra', extra)).ok, true)
  await until(() => fc.calls().length === 4, 'extra run')
  assert.equal(fs.realpathSync.native(fc.calls()[3].cwd), extra)
  assert.equal((await agent.handle('worker_status', { job_id: jid(43) })).result.dir, extra)

  // Two leading dots in a folder name are not a parent traversal.
  assert.equal((await submit(52, 'in ..dotdot', dotdotSub)).ok, true)
  await until(() => fc.calls().length === 5, 'dotdot subfolder run')
  assert.equal(fs.realpathSync.native(fc.calls()[4].cwd), dotdotSub)

  // outside every base
  const outside = await submit(44, 'outside', L.root)
  assert.deepEqual([outside.ok, outside.denied, outside.code], [false, true, 'dir_not_allowed'])

  // ../ escape
  const dotdot = await submit(45, 'escape', [L.work, '..', 'other'].join(path.sep))
  assert.deepEqual([dotdot.ok, dotdot.denied, dotdot.code], [false, true, 'dir_not_allowed'])

  // symlink inside root pointing outside: realpath makes it outside
  if (!escape) {
    t.diagnostic('symlink creation is not permitted on this host; symlink dir check skipped')
  } else {
    const linked = await submit(46, 'symlink', escape)
    assert.deepEqual([linked.ok, linked.denied, linked.code], [false, true, 'dir_not_allowed'])
  }

  // missing directory
  const missing = await submit(47, 'missing', path.join(L.work, 'missing'))
  assert.deepEqual([missing.ok, missing.code], [false, 'dir_unavailable'])

  // relative / invalid values
  assert.deepEqual([(await submit(48, 'relative', 'relative/dir')).code], ['bad_dir'])
  assert.deepEqual([(await submit(49, 'long', 'x'.repeat(513))).code], ['bad_dir'])
  assert.deepEqual([(await submit(50, 'nul', 'a\0b')).code], ['bad_dir'])
  assert.deepEqual([(await submit(51, 'number', 42)).code], ['bad_dir'])
  assert.equal(fc.calls().length, 5)
})

test('gate matrix: read-only+auto runs, write needs approval, trust read-only denied, approved auto on write denied', async () => {
  const L = layout()
  const { agent, fc, reports } = makeEnv(L)

  // unknown profile
  assert.equal((await agent.handle('worker_submit', {
    job_id: jid(10), profile: 'nope', task: 'hi', caller: { node: 'mac', session: 's1' }, trust: 'auto', approved: null,
  })).code, 'unknown_profile')

  // expired deadline
  assert.equal((await agent.handle('worker_submit', {
    job_id: jid(11), profile: 'ro', task: 'hi', caller: { node: 'mac', session: 's1' }, trust: 'auto', approved: null,
  }, { deadline: Date.now() - 1 })).code, 'expired')

  // write + approved:null -> pending_approval, nothing spawned
  const pendingWrite = await agent.handle('worker_submit', {
    job_id: jid(12), profile: 'rw', task: 'edit file', caller: { node: 'mac', session: 's1' }, trust: 'auto', approved: null,
  })
  assert.equal(pendingWrite.ok, true)
  assert.equal(pendingWrite.result.status, 'pending_approval')
  assert.equal(pendingWrite.result.profile.write, true)
  assert.equal(pendingWrite.result.profile.root, L.work)

  // read-only + ask-human + approved:null -> pending_approval
  const pendingAsk = await agent.handle('worker_submit', {
    job_id: jid(13), profile: 'ro', task: 'review', caller: { node: 'pc', session: 's1' }, trust: 'ask-human', approved: null,
  })
  assert.equal(pendingAsk.ok, true)
  assert.equal(pendingAsk.result.status, 'pending_approval')
  assert.equal(pendingAsk.result.profile.write, false)

  // trust read-only denied regardless of approved
  for (const approved of [null, 'auto', 'grant', 'ask']) {
    const r = await agent.handle('worker_submit', {
      job_id: jid(14), profile: 'ro', task: 'review', caller: { node: 'pi', session: 's1' }, trust: 'read-only', approved,
    })
    assert.deepEqual([r.ok, r.denied, r.code], [false, true, 'trust_read_only'])
  }

  // approved:'auto' on write profile denied
  const autoWrite = await agent.handle('worker_submit', {
    job_id: jid(15), profile: 'rw', task: 'edit', caller: { node: 'mac', session: 's1' }, trust: 'auto', approved: 'auto',
  })
  assert.deepEqual([autoWrite.ok, autoWrite.denied, autoWrite.code], [false, true, 'approval_invalid'])

  // approved:'auto' on read-only with ask-human trust denied
  const autoAsk = await agent.handle('worker_submit', {
    job_id: jid(16), profile: 'ro', task: 'review', caller: { node: 'pc', session: 's1' }, trust: 'ask-human', approved: 'auto',
  })
  assert.deepEqual([autoAsk.ok, autoAsk.denied, autoAsk.code], [false, true, 'approval_invalid'])
  assert.equal(fc.calls().length, 0)

  // read-only + trust:auto + approved:null -> runs!
  const runAuto = await agent.handle('worker_submit', {
    job_id: jid(17), profile: 'ro', task: 'inspect code', caller: { node: 'mac', session: 's1' }, trust: 'auto', approved: null,
  })
  assert.equal(runAuto.ok, true, JSON.stringify(runAuto))
  assert.equal(runAuto.result.status, 'running')
  assert.equal(runAuto.result.approval, 'auto')
  await until(() => reports.length === 1, 'auto report')
  assert.equal(reports[0].status, 'done')

  // write + approved:'grant' -> runs!
  const runGrant = await agent.handle('worker_submit', {
    job_id: jid(18), profile: 'rw', task: 'apply patch', caller: { node: 'pc', session: 's1' }, trust: 'ask-human', approved: 'grant',
  })
  assert.equal(runGrant.ok, true, JSON.stringify(runGrant))
  assert.equal(runGrant.result.status, 'running')
  await until(() => reports.length === 2, 'grant report')
  assert.equal(reports[1].status, 'done')
})

test('argv assertions, empty mcp config, no bypass, task on stdin only, env stripping, cwd, audit log, and report payload', async () => {
  const L = layout()
  const { agent, home, fc, reports } = makeEnv(L)
  const task = 'CONFIDENTIAL_PROMPT_TEXT_DO_NOT_LOG --dangerously-skip-permissions'
  const r = await agent.handle('worker_submit', {
    job_id: jid(20), profile: 'rw', task, caller: { node: 'pc', session: 'dev' }, trust: 'ask-human', approved: 'ask', approval_ref: 'ask_12345678',
  })
  assert.equal(r.ok, true, JSON.stringify(r))
  await until(() => reports.length === 1, 'report')

  const [call] = fc.calls()
  assert.equal(call.input, task)
  assert.equal(fs.realpathSync.native(call.cwd), L.work)
  assert.equal(call.env.MESH_WORKER_JOB, jid(20))
  assert.equal(call.env.CLAUDE_CODE_SESSION_ID, null)
  assert.equal(call.env.MESH_SESSION, null)
  assert.equal(call.env.MESH_AGENTD_RUN, null)

  assert.equal(call.args.includes('-p'), true)
  assert.equal(call.args.includes('--strict-mcp-config'), true)
  const mcpIdx = call.args.indexOf('--mcp-config')
  assert.ok(mcpIdx >= 0)
  const mcpPath = call.args[mcpIdx + 1]
  assert.equal(mcpPath, path.join(home, 'worker', 'empty-mcp.json'))
  assert.deepEqual(JSON.parse(fs.readFileSync(mcpPath, 'utf8')), { mcpServers: {} })

  const disIdx = call.args.indexOf('--disallowedTools')
  assert.ok(disIdx >= 0)
  const disList = call.args[disIdx + 1].split(',')
  for (const t of DISALLOWED_TOOLS) assert.ok(disList.includes(t), `missing disallowed tool ${t}`)
  assert.ok(disList.includes('mcp__mesh__worker_submit'))
  assert.ok(disList.includes('mcp__mesh__mesh_send'))

  const allowIdx = call.args.indexOf('--allowedTools')
  assert.equal(call.args[allowIdx + 1], 'Read,Edit')
  assert.equal(call.args.includes('bypassPermissions'), false)
  assert.equal(call.args.includes('--dangerously-skip-permissions'), false)
  assert.equal(call.args.some(a => a.includes('CONFIDENTIAL_PROMPT_TEXT_DO_NOT_LOG')), false)

  // buildArgv directly throws if bypassPermissions or --dangerously-skip-permissions is present
  assert.throws(() => buildArgv({ permission_mode: 'bypassPermissions', model: 'sonnet', max_turns: 5 }, { mcpConfigPath: mcpPath, sessionId: 'sid' }))
  assert.throws(() => buildArgv({ permission_mode: 'plan', model: '--dangerously-skip-permissions', max_turns: 5 }, { mcpConfigPath: mcpPath, sessionId: 'sid' }))

  // assertSafeArgv throws for both bypass strings (in array or shimmed command line)
  assert.throws(() => assertSafeArgv(['-p', '--permission-mode', 'bypassPermissions']), /argv_refused/)
  assert.throws(() => assertSafeArgv(['-p', '--dangerously-skip-permissions']), /argv_refused/)
  assert.throws(() => assertSafeArgv(['^"claude.cmd^" ^"--dangerously-skip-permissions^"']), /argv_refused/)
  assert.doesNotThrow(() => assertSafeArgv(['claude', '-p', '--permission-mode', 'plan', '--model', 'sonnet']))

  // audit log line: prompt_sha256 present, NO prompt text
  const auditRaw = fs.readFileSync(path.join(home, 'worker', 'audit.log'), 'utf8')
  assert.equal(auditRaw.includes('CONFIDENTIAL_PROMPT_TEXT_DO_NOT_LOG'), false)
  const audit = JSON.parse(auditRaw.trim())
  assert.equal(audit.job_id, jid(20))
  assert.equal(audit.caller, 'pc/dev')
  assert.equal(audit.target, 'worker-box')
  assert.equal(audit.profile, 'rw')
  assert.equal(audit.prompt_sha256, crypto.createHash('sha256').update(task, 'utf8').digest('hex'))
  assert.equal(audit.approval, 'ask:ask_12345678')
  assert.equal(audit.status, 'done')
  assert.equal(audit.exit, 0)

  // report payload called once
  assert.equal(reports.length, 1)
  assert.equal(reports[0].job_id, jid(20))
  assert.equal(reports[0].status, 'done')
  assert.equal(reports[0].exit, 0)
  assert.equal(reports[0].log_path, path.join(home, 'worker', `${jid(20)}.log`))
  assert.match(reports[0].result, /^ok: CONFIDENTIAL_PROMPT_TEXT_DO_NOT_LOG/)

  // worker_status does not leak prompt text
  const st = await agent.handle('worker_status', { job_id: jid(20) })
  assert.equal(st.ok, true)
  assert.equal(st.result.status, 'done')
  assert.equal(st.result.log_path, reports[0].log_path)
})

test('result bounding at 8192 chars on a code point boundary and redaction in result + log', async () => {
  const L = layout()
  const { agent, home, reports } = makeEnv(L)

  // exact 8192 is not truncated
  await agent.handle('worker_submit', {
    job_id: jid(30), profile: 'ro', task: 'LONG:8192', caller: { node: 'mac', session: 's' }, trust: 'auto', approved: null,
  })
  await until(() => reports.length === 1, 'exact 8192')
  assert.equal(reports[0].result.length, 8192)
  assert.equal(reports[0].result.includes('[truncated'), false)

  // >8192 truncated with log path note; total (text + note) <= 8192 and ends with note
  await agent.handle('worker_submit', {
    job_id: jid(31), profile: 'ro', task: 'LONG:9000', caller: { node: 'mac', session: 's' }, trust: 'auto', approved: null,
  })
  await until(() => reports.length === 2, 'over 8192')
  const note31 = `\n[truncated, full log: ${reports[1].log_path}]`
  assert.ok(reports[1].result.length <= MAX_WORKER_RESULT_CHARS)
  assert.ok(reports[1].result.endsWith(note31))
  assert.ok(reports[1].result.startsWith('a'.repeat(MAX_WORKER_RESULT_CHARS - note31.length)))

  // surrogate pair straddling cut boundary (8192 - note.length) is backed up (no broken surrogate)
  const lp32 = path.join(home, 'worker', `${jid(32)}.log`)
  const note32 = `\n[truncated, full log: ${lp32}]`
  const cut32 = MAX_WORKER_RESULT_CHARS - note32.length
  await agent.handle('worker_submit', {
    job_id: jid(32), profile: 'ro', task: `EMOJI_CUT:${cut32 - 1}`, caller: { node: 'mac', session: 's' }, trust: 'auto', approved: null,
  })
  await until(() => reports.length === 3, 'emoji cut')
  assert.ok(reports[2].result.length <= MAX_WORKER_RESULT_CHARS)
  assert.equal(reports[2].result, 'a'.repeat(cut32 - 1) + note32)
  const directNote = '\n[truncated, full log: /tmp/x.log]'
  const directCut = MAX_WORKER_RESULT_CHARS - directNote.length
  const boundedDirect = boundResult('a'.repeat(directCut - 1) + '\u{1F600}' + 'z'.repeat(100), '/tmp/x.log')
  assert.ok(boundedDirect.length <= MAX_WORKER_RESULT_CHARS)
  assert.equal(boundedDirect, 'a'.repeat(directCut - 1) + directNote)

  // redaction applied to both result and <job_id>.log
  await agent.handle('worker_submit', {
    job_id: jid(33), profile: 'ro', task: 'SECRET check', caller: { node: 'mac', session: 's' }, trust: 'auto', approved: null,
  })
  await until(() => reports.length === 4, 'redacted report')
  assert.equal(reports[3].result, 'found [redacted] in log')
  const logBody = fs.readFileSync(reports[3].log_path, 'utf8')
  assert.equal(logBody.includes('supersecretvalue'), false)
  assert.equal(logBody.includes('secret_token_12345678'), false)
  assert.ok(logBody.includes('[redacted]'))
})

test('timeout kill sets status timeout and stops process', async () => {
  const L = layout()
  const { agent, reports } = makeEnv(L, {
    profiles: {
      fast: { root: L.work, permission_mode: 'plan', model: 'sonnet', timeout_s: 30 },
    },
    extra: {
      // speed up timer in test: fire the 30s timeout after 150ms
      setTimer: (fn, ms) => setTimeout(fn, ms >= 30_000 ? 150 : ms),
    },
  })
  const r = await agent.handle('worker_submit', {
    job_id: jid(40), profile: 'fast', task: 'SLOW work', caller: { node: 'mac', session: 's' }, trust: 'auto', approved: null,
  })
  assert.equal(r.ok, true)
  await until(() => reports.length === 1, 'timeout report')
  assert.equal(reports[0].status, 'timeout')
  const st = await agent.handle('worker_status', { job_id: jid(40) })
  assert.equal(st.result.status, 'timeout')
})

test('concurrency busy, rate_limited, and idempotent job_id', async () => {
  const L = layout()
  const { agent, fc, reports } = makeEnv(L, {
    profiles: {
      limited: { root: L.work, permission_mode: 'plan', model: 'sonnet', max_concurrent: 1, rate_per_hour: 2 },
    },
  })

  // Start 1st job (SLOW)
  const r1 = await agent.handle('worker_submit', {
    job_id: jid(50), profile: 'limited', task: 'SLOW 1', caller: { node: 'mac', session: 'c1' }, trust: 'auto', approved: null,
  })
  assert.equal(r1.ok, true)
  await until(() => fc.calls().length === 1, 'first started')

  // Idempotent re-submit of same job_id returns current status without starting or hitting busy!
  const dup = await agent.handle('worker_submit', {
    job_id: jid(50), profile: 'limited', task: 'SLOW 1', caller: { node: 'mac', session: 'c1' }, trust: 'auto', approved: null,
  })
  assert.equal(dup.ok, true)
  assert.equal(dup.result.status, 'running')
  assert.equal(fc.calls().length, 1)

  // Concurrent job on same profile -> busy
  const busy = await agent.handle('worker_submit', {
    job_id: jid(51), profile: 'limited', task: 'quick 2', caller: { node: 'mac', session: 'c1' }, trust: 'auto', approved: null,
  })
  assert.deepEqual([busy.ok, busy.code], [false, 'busy'])

  // Cancel 1st job to free slot
  await agent.handle('worker_cancel', { job_id: jid(50) })
  await until(() => reports.length === 1, 'cancel report')

  // 2nd accepted job from c1 succeeds (uses rate 2/2)
  const r2 = await agent.handle('worker_submit', {
    job_id: jid(52), profile: 'limited', task: 'quick 2', caller: { node: 'mac', session: 'c1' }, trust: 'auto', approved: null,
  })
  assert.equal(r2.ok, true)
  await until(() => reports.length === 2, 'second report')

  // 3rd job from c1 -> rate_limited
  const rl = await agent.handle('worker_submit', {
    job_id: jid(53), profile: 'limited', task: 'quick 3', caller: { node: 'mac', session: 'c1' }, trust: 'auto', approved: null,
  })
  assert.deepEqual([rl.ok, rl.code], [false, 'rate_limited'])

  // Different caller session c2 is NOT rate-limited
  const rOther = await agent.handle('worker_submit', {
    job_id: jid(54), profile: 'limited', task: 'quick c2', caller: { node: 'mac', session: 'c2' }, trust: 'auto', approved: null,
  })
  assert.equal(rOther.ok, true)
  await until(() => reports.length === 3, 'c2 report')
})

test('cancel kills running job (win32 taskkill /T /F and posix process group) and is idempotent on terminal jobs', async () => {
  const L = layout()

  // win32 mock execFile
  const winCalls = []
  const winEnv = makeEnv(L, {
    extra: {
      platform: 'win32',
      execFileImpl: (cmd, args, opts, cb) => { winCalls.push([cmd, ...args]); cb(null) },
      spawnImpl: () => ({
        pid: 4321,
        stdin: { on() {}, end() {} },
        stdout: { on() {} },
        stderr: { on() {} },
        once() {},
      }),
    },
  })
  await winEnv.agent.handle('worker_submit', {
    job_id: jid(60), profile: 'ro', task: 'SLOW', caller: { node: 'mac', session: 's' }, trust: 'auto', approved: null,
  })
  const cWin = await winEnv.agent.handle('worker_cancel', { job_id: jid(60) })
  assert.equal(cWin.ok, true)
  assert.equal(cWin.result.status, 'cancelled')
  assert.deepEqual(winCalls, [['taskkill', '/PID', '4321', '/T', '/F']])
  // Already terminal returns unchanged
  const cWin2 = await winEnv.agent.handle('worker_cancel', { job_id: jid(60) })
  assert.equal(cWin2.ok, true)
  assert.equal(cWin2.result.status, 'cancelled')

  // posix mock killImpl signals process group (-pid)
  const posixKills = []
  const posixEnv = makeEnv(L, {
    extra: {
      platform: 'linux',
      alive: () => false,
      killImpl: (pid, sig) => { posixKills.push([pid, sig]) },
      spawnImpl: () => ({
        pid: 9876,
        stdin: { on() {}, end() {} },
        stdout: { on() {} },
        stderr: { on() {} },
        once() {},
      }),
    },
  })
  await posixEnv.agent.handle('worker_submit', {
    job_id: jid(61), profile: 'ro', task: 'SLOW', caller: { node: 'mac', session: 's' }, trust: 'auto', approved: null,
  })
  const cPosix = await posixEnv.agent.handle('worker_cancel', { job_id: jid(61) })
  assert.equal(cPosix.result.status, 'cancelled')
  assert.deepEqual(posixKills, [[-9876, 'SIGTERM']])
  assert.equal((await posixEnv.agent.handle('worker_status', { job_id: jid(999) })).code, 'unknown_job')
})

test('restart recovery (agentd_restarted), 7-day pruning, and unreported records re-reported at start with 404/409 stop', async () => {
  const home = tmpDir('worker-recover-')
  const workerDir = path.join(home, 'worker')
  fs.mkdirSync(workerDir, { recursive: true })
  const nowMs = Date.now()

  // 1. Old record (> 7 days) to be pruned, plus non-wj_ file (audit.log) that must stay
  const oldId = jid(70)
  fs.writeFileSync(path.join(workerDir, `${oldId}.json`), JSON.stringify({
    job_id: oldId, status: 'done', ended_at: nowMs - KEEP_WORKER_MS - 1000, started_at: nowMs - KEEP_WORKER_MS - 2000, reported: true,
  }))
  fs.writeFileSync(path.join(workerDir, `${oldId}.log`), 'old log')
  fs.writeFileSync(path.join(workerDir, 'audit.log'), '{"keep":true}\n')

  // 2. Dead running record -> becomes failed: agentd_restarted and queued for report
  const deadId = jid(71)
  fs.writeFileSync(path.join(workerDir, `${deadId}.json`), JSON.stringify({
    job_id: deadId,
    profile: { id: 'ro' },
    caller: { node: 'mac', session: 's' },
    approval: 'auto',
    prompt_sha256: 'abc',
    pid: 2 ** 22 + 555,
    status: 'running',
    started_at: nowMs - 5000,
    reported: false,
  }))

  // 2b. Live-pid running record -> ALSO becomes failed: agentd_restarted and NEVER killed
  const liveId = jid(73)
  const livePid = 99999
  fs.writeFileSync(path.join(workerDir, `${liveId}.json`), JSON.stringify({
    job_id: liveId,
    profile: { id: 'ro' },
    caller: { node: 'mac', session: 's' },
    approval: 'auto',
    prompt_sha256: 'xyz',
    pid: livePid,
    status: 'running',
    started_at: nowMs - 4500,
    reported: false,
  }))

  // 3. Unreported terminal record -> re-reported at start (409 stops retry and marks reported)
  const unrepId = jid(72)
  fs.writeFileSync(path.join(workerDir, `${unrepId}.json`), JSON.stringify({
    job_id: unrepId,
    profile: { id: 'ro' },
    caller: { node: 'mac', session: 's' },
    approval: 'auto',
    prompt_sha256: 'def',
    status: 'done',
    exit: 0,
    started_at: nowMs - 4000,
    ended_at: nowMs - 3000,
    result: 'finished earlier',
    log_path: path.join(workerDir, `${unrepId}.log`),
    reported: false,
  }))

  const delivered = []
  const kills = []
  const runner = createWorkerRunner({
    home,
    alive: pid => pid === livePid,
    killImpl: (pid, sig) => kills.push(['kill', pid, sig]),
    execFileImpl: (cmd, args, _opts, cb) => { kills.push([cmd, ...args]); cb?.(null) },
    report: async payload => {
      delivered.push(payload)
      if (payload.job_id === unrepId) {
        throw Object.assign(new Error('already terminal'), { status: 409 })
      }
    },
  })

  assert.equal(fs.existsSync(path.join(workerDir, `${oldId}.json`)), false)
  assert.equal(fs.existsSync(path.join(workerDir, `${oldId}.log`)), false)
  assert.equal(fs.existsSync(path.join(workerDir, 'audit.log')), true)

  const deadSt = runner.status({ job_id: deadId })
  assert.equal(deadSt.result.status, 'failed')
  assert.equal(deadSt.result.error, 'agentd_restarted')

  const liveSt = runner.status({ job_id: liveId })
  assert.equal(liveSt.result.status, 'failed')
  assert.equal(liveSt.result.error, 'agentd_restarted')

  // Cancelling a record recovered from disk returns its terminal status and never kills its pid
  const cancelRecovered = await runner.cancel({ job_id: liveId })
  assert.equal(cancelRecovered.ok, true)
  assert.equal(cancelRecovered.result.status, 'failed')
  assert.equal(cancelRecovered.result.error, 'agentd_restarted')
  assert.equal(kills.length, 0)

  await until(() => delivered.length === 3, 'all unreported records delivered at start')
  const deadAfter = JSON.parse(fs.readFileSync(path.join(workerDir, `${deadId}.json`), 'utf8'))
  const liveAfter = JSON.parse(fs.readFileSync(path.join(workerDir, `${liveId}.json`), 'utf8'))
  const unrepAfter = JSON.parse(fs.readFileSync(path.join(workerDir, `${unrepId}.json`), 'utf8'))
  assert.equal(deadAfter.reported, true)
  assert.equal(deadAfter.pid, null)
  assert.equal(liveAfter.reported, true)
  assert.equal(liveAfter.pid, null)
  assert.equal(liveAfter.status, 'failed')
  assert.equal(liveAfter.error, 'agentd_restarted')
  assert.equal(unrepAfter.reported, true)
  assert.equal(kills.length, 0)
  await runner.shutdown()
})

test('pruneWorkerRecords deletes only wj_* files older than 7 days', () => {
  const home = tmpDir('worker-prune-')
  const dir = path.join(home, 'worker')
  fs.mkdirSync(dir, { recursive: true })
  const t = 1_700_000_000_000
  const old = path.join(dir, `${jid(80)}.json`)
  const recent = path.join(dir, `${jid(81)}.json`)
  const other = path.join(dir, 'empty-mcp.json')
  fs.writeFileSync(old, JSON.stringify({ job_id: jid(80), status: 'done', ended_at: t - KEEP_WORKER_MS - 1 }))
  fs.writeFileSync(recent, JSON.stringify({ job_id: jid(81), status: 'done', ended_at: t - 1000 }))
  fs.writeFileSync(other, '{}')
  const count = pruneWorkerRecords(home, { now: () => t })
  assert.equal(count, 1)
  assert.equal(fs.existsSync(old), false)
  assert.equal(fs.existsSync(recent), true)
  assert.equal(fs.existsSync(other), true)
})

test('profiles reread on every request, failed runs capture one-line error, and report retries with backoff', async () => {
  const L = layout()
  let attempts = 0
  const delivered = []
  const { agent, setProfiles } = makeEnv(L, {
    extra: {
      // Only shorten report-backoff delays (<30s); keep the run timeout (default 600s) normal.
      setTimer: (fn, ms) => setTimeout(fn, ms < 30_000 ? 50 : ms),
      workerReport: async payload => {
        attempts += 1
        if (attempts === 1) throw new Error('hub temporarily down')
        delivered.push(payload)
      },
    },
  })

  // Dynamic profile added without restart
  setProfiles({
    added: { root: L.work, permission_mode: 'plan', model: 'haiku' },
  })
  const r = await agent.handle('worker_submit', {
    job_id: jid(90), profile: 'added', task: 'FAIL run', caller: { node: 'mac', session: 's' }, trust: 'auto', approved: null,
  })
  assert.equal(r.ok, true)
  await until(() => delivered.length === 1, 'retried report delivered')
  assert.equal(attempts, 2)
  assert.equal(delivered[0].status, 'failed')
  assert.equal(delivered[0].exit, 1)
  assert.equal(delivered[0].error, 'worker failed badly')
  await agent.shutdown()
})

test('createWorkerRunner uses backoffTimer only for report retry and refuses unsafe final argv before spawn', async () => {
  const L = layout()
  const fc = fakeClaude()
  const home = path.join(tmpDir('worker-backoff-'), 'agentd')
  const timerMs = []
  const backoffMs = []
  let attempts = 0
  const reports = []
  let bin = fc.script

  const runner = createWorkerRunner({
    home,
    loadConfigImpl: () => ({
      claude_bin: bin,
      worker_profiles: {
        ro: { root: L.work, permission_mode: 'plan', model: 'haiku', timeout_s: 60 },
      },
    }),
    setTimer: (fn, ms) => { timerMs.push(ms); return setTimeout(fn, ms) },
    backoffTimer: (fn, ms) => { backoffMs.push(ms); return setTimeout(fn, 50) },
    report: async payload => {
      attempts += 1
      if (attempts === 1) throw new Error('transient')
      reports.push(payload)
    },
  })

  const r1 = await runner.submit({
    job_id: jid(91), profile: 'ro', task: 'FAIL run', caller: { node: 'mac', session: 's' }, trust: 'auto', approved: null,
  })
  assert.equal(r1.ok, true)
  await until(() => reports.length === 1, 'backoffTimer retried report')
  assert.deepEqual(timerMs, [60_000])
  assert.deepEqual(backoffMs, [5000])
  assert.equal(reports[0].status, 'failed')

  // Unsafe final command fails before spawn with argv_refused
  bin = 'claude --dangerously-skip-permissions'
  const r2 = await runner.submit({
    job_id: jid(92), profile: 'ro', task: 'hello', caller: { node: 'mac', session: 's' }, trust: 'auto', approved: null,
  })
  assert.equal(r2.ok, true)
  await until(() => reports.length === 2, 'argv_refused report')
  assert.equal(reports[1].status, 'failed')
  assert.equal(reports[1].error, 'argv_refused')
  await runner.shutdown()
})
