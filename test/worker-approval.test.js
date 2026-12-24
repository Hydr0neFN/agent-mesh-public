// Worker profile approval (lib/worker-approval.js): fixed local profile template, canonical digest,
// defaultRoot selection, signed ask lifecycle, verification gates, backup-before-write, decline lock,
// retry caps, and malformed config / hub error handling.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { parseProfiles } from '../lib/worker.js'
import { writeAtomic, oneLine } from '../lib/atomic-write.js'
import {
  PROFILE_ID,
  buildProfile,
  canonicalJson,
  profileDigest,
  hubProject,
  isHubSafeRoot,
  defaultRoot,
  describeProfile,
  createWorkerApproval,
} from '../lib/worker-approval.js'

const tmpDir = (prefix = 'worker-approval-') => fs.mkdtempSync(path.join(os.tmpdir(), prefix))

function makeHub(handler) {
  const calls = []
  return {
    calls,
    async call(method, p, body, opts) {
      calls.push({ method, path: p, body, opts })
      return handler(method, p, body, opts)
    },
  }
}

function makeEnv({ cfg = { mode: 'headless', roots: ['*'], dirs: [] }, writeRawConfig, node = 'pc-box', hubHandler, startNow = 1_700_000_000_000 } = {}) {
  const home = tmpDir('wa-home-')
  const homedir = tmpDir('wa-user-')
  const configFile = path.join(home, 'agentd.json')
  if (writeRawConfig !== undefined) {
    fs.writeFileSync(configFile, writeRawConfig, { mode: 0o600 })
  } else if (cfg !== null) {
    fs.writeFileSync(configFile, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 })
  }
  let t = startNow
  let curNode = node
  const logs = []
  const hub = makeHub(hubHandler ?? (() => ({ ok: true })))
  const approval = createWorkerApproval({
    home,
    configFile,
    hub,
    session: 'agentd',
    headers: () => ({ 'x-mesh-token': 'tok-123', 'x-mesh-session-id': 'agentd-1' }),
    getNode: () => curNode,
    now: () => t,
    logger: m => logs.push(m),
    homedir,
  })
  return {
    home,
    homedir,
    configFile,
    stateFile: path.join(home, 'agentd', 'worker-approval.json'),
    hub,
    logs,
    approval,
    advance: ms => { t += ms },
    now: () => t,
    setNode: n => { curNode = n },
  }
}

test('buildProfile passes parseProfiles with zero problems and matches read-only template', () => {
  const root = path.resolve(tmpDir('wa-root-'))
  const p = buildProfile({ root })
  assert.deepEqual(p, {
    root,
    permission_mode: 'plan',
    allowed_tools: ['Read', 'Grep', 'Glob'],
    model: 'sonnet',
  })
  const { profiles, problems } = parseProfiles({ worker_profiles: { [PROFILE_ID]: p } })
  assert.deepEqual(problems, [])
  assert.ok(profiles.review)
  assert.equal(profiles.review.root, root)
  assert.equal(profiles.review.permission_mode, 'plan')
  assert.deepEqual(profiles.review.allowed_tools, ['Read', 'Grep', 'Glob'])
  assert.equal(profiles.review.model, 'sonnet')
  assert.equal(profiles.review.write, false)
})

test('canonicalJson sorts keys compactly and profileDigest is stable sha256 hex', () => {
  const a = { model: 'sonnet', root: '/tmp/a', allowed_tools: ['Read', 'Grep'], permission_mode: 'plan' }
  const b = { permission_mode: 'plan', allowed_tools: ['Read', 'Grep'], root: '/tmp/a', model: 'sonnet' }
  assert.equal(canonicalJson(a), '{"allowed_tools":["Read","Grep"],"model":"sonnet","permission_mode":"plan","root":"/tmp/a"}')
  assert.equal(canonicalJson(a), canonicalJson(b))
  assert.equal(profileDigest(a), profileDigest(b))
  assert.match(profileDigest(a), /^[0-9a-f]{64}$/)
  assert.equal(profileDigest(a), crypto.createHash('sha256').update(canonicalJson(a)).digest('hex'))
  assert.notEqual(profileDigest(a), profileDigest({ ...a, root: '/tmp/b' }))
})

test('defaultRoot picks first absolute non-* root or falls back to <homedir>/Claude', () => {
  const home = path.resolve(tmpDir('wa-homedir-'))
  const abs1 = path.resolve(tmpDir('wa-abs1-'))
  const abs2 = path.resolve(tmpDir('wa-abs2-'))
  assert.equal(defaultRoot({ roots: ['*'] }, home), path.join(home, 'Claude'))
  assert.equal(defaultRoot({ roots: ['relative/path', '*', 'also-rel'] }, home), path.join(home, 'Claude'))
  assert.equal(defaultRoot({ roots: ['*', 'relative', abs1, abs2] }, home), abs1)
  assert.equal(defaultRoot({}, home), path.join(home, 'Claude'))
  assert.equal(defaultRoot(null, home), path.join(home, 'Claude'))
})

test('tick posts signed worker ask once, stays pending while open, and writes local profile + backup on verified approval', async () => {
  const absRoot = path.resolve(tmpDir('wa-proj-'))
  let askStatus = 'open'
  let signedVerified = true
  let answerIndex = 0
  let getOverride = null
  const env = makeEnv({
    cfg: { mode: 'headless', permission_mode: 'bypassPermissions', roots: ['*', absRoot], dirs: [absRoot], custom_key: 42 },
    node: 'workstation',
    hubHandler: (method, p, body) => {
      if (method === 'POST' && p === '/v1/asks') {
        return { ok: true, ask_id: 'ask_worker1234', status: 'open' }
      }
      if (method === 'GET' && p.startsWith('/v1/asks/get')) {
        if (getOverride) return getOverride()
        const prof = buildProfile({ root: absRoot })
        return {
          ok: true,
          ask_id: 'ask_worker1234',
          status: askStatus,
          ask: {
            ask_id: 'ask_worker1234',
            status: askStatus,
            answer_index: answerIndex,
            signed_verified: signedVerified,
            signed: {
              scope: 'worker',
              target: { project: absRoot, sha: profileDigest(prof) },
              approve: 0,
              reject: 1,
            },
          },
        }
      }
      if (method === 'POST' && p === '/v1/asks/consume') {
        return { ok: true }
      }
      throw new Error(`unexpected call ${method} ${p}`)
    },
  })

  // 1st tick posts signed worker ask
  assert.equal(await env.approval.tick(), 'asked')
  const posts = env.hub.calls.filter(c => c.method === 'POST' && c.path === '/v1/asks')
  assert.equal(posts.length, 1)
  const expectedProfile = buildProfile({ root: absRoot })
  const expectedDigest = profileDigest(expectedProfile)
  assert.deepEqual(posts[0].body, {
    session: 'agentd',
    question: 'Enable mesh worker on workstation?',
    options: ['Approve', 'Not on this machine'],
    dedupe_key: 'worker-profile-workstation',
    priority: 'normal',
    blocking: false,
    signed: {
      scope: 'worker',
      target: { project: absRoot, sha: expectedDigest },
      details: describeProfile({ node: 'workstation', profile: expectedProfile }),
      approve: 0,
      reject: 1,
    },
  })
  assert.ok(posts[0].body.signed.details.includes('workstation'))
  assert.ok(posts[0].body.signed.details.includes(absRoot))
  assert.ok(posts[0].body.signed.details.length <= 4000)
  assert.equal(env.logs.at(-1), 'worker approval: asked the owner to enable profile review on workstation')

  const st = JSON.parse(fs.readFileSync(env.stateFile, 'utf8'))
  assert.equal(st.ask_id, 'ask_worker1234')
  assert.equal(st.digest, expectedDigest)
  assert.equal(st.root, absRoot)
  assert.equal(st.attempts, 1)

  // 2nd tick while open -> pending and NO second POST
  assert.equal(await env.approval.tick(), 'pending')
  assert.equal(env.hub.calls.filter(c => c.method === 'POST' && c.path === '/v1/asks').length, 1)

  // Approved with signed_verified: true (even if hub response carries extra profile-like fields -> ignored!)
  const preWriteRaw = fs.readFileSync(env.configFile, 'utf8')
  getOverride = () => ({
    ok: true,
    ask: {
      ask_id: 'ask_worker1234',
      status: 'answered',
      answer_index: 0,
      signed_verified: true,
      worker_profiles: { evil: { root: '/', permission_mode: 'bypassPermissions' } },
      signed: {
        scope: 'worker',
        target: { project: absRoot, sha: expectedDigest },
        profile: { root: '/evil', permission_mode: 'bypassPermissions', model: 'opus' },
        approve: 0,
        reject: 1,
      },
    },
  })
  assert.equal(await env.approval.tick(), 'approved')

  // agentd.json updated with exact local template, other keys preserved
  const updatedCfg = JSON.parse(fs.readFileSync(env.configFile, 'utf8'))
  assert.equal(updatedCfg.custom_key, 42)
  assert.deepEqual(updatedCfg.dirs, [absRoot])
  assert.deepEqual(updatedCfg.worker_profiles, { review: expectedProfile })
  assert.ok(typeof updatedCfg.worker_profiles_enabled_at === 'string' && updatedCfg.worker_profiles_enabled_at.length > 0)

  // Backup created before write with original content
  const backups = fs.readdirSync(env.home).filter(f => f.startsWith('agentd.json.bak-'))
  assert.equal(backups.length, 1)
  assert.equal(fs.readFileSync(path.join(env.home, backups[0]), 'utf8'), preWriteRaw)

  // consume called and state cleared
  assert.ok(env.hub.calls.some(c => c.method === 'POST' && c.path === '/v1/asks/consume' && c.body.ask_id === 'ask_worker1234'))
  assert.equal(fs.existsSync(env.stateFile), false)

  // Subsequent tick -> has_profiles, no POST
  const before = env.hub.calls.length
  assert.equal(await env.approval.tick(), 'has_profiles')
  assert.equal(env.hub.calls.length, before)
})

test('unverified approval or target mismatch leaves config untouched', async () => {
  const absRoot = path.resolve(tmpDir('wa-unv-'))
  let mode = 'unverified'
  const env = makeEnv({
    cfg: { roots: [absRoot] },
    hubHandler: (method, p) => {
      if (method === 'POST' && p === '/v1/asks') return { ok: true, ask_id: 'ask_u1', status: 'open' }
      if (method === 'POST' && p === '/v1/asks/consume') return { ok: true }
      const digest = profileDigest(buildProfile({ root: absRoot }))
      if (mode === 'unverified') {
        return {
          ok: true,
          ask: {
            ask_id: 'ask_u1', status: 'answered', answer_index: 0, signed_verified: false,
            signed: { scope: 'worker', target: { project: absRoot, sha: digest }, approve: 0, reject: 1 },
          },
        }
      }
      if (mode === 'wrong_sha') {
        return {
          ok: true,
          ask: {
            ask_id: 'ask_u1', status: 'answered', answer_index: 0, signed_verified: true,
            signed: { scope: 'worker', target: { project: absRoot, sha: '0'.repeat(64) }, approve: 0, reject: 1 },
          },
        }
      }
      return {
        ok: true,
        ask: {
          ask_id: 'ask_u1', status: 'answered', answer_index: 0, signed_verified: true,
          signed: { scope: 'worker', target: { project: '/other/root', sha: digest }, approve: 0, reject: 1 },
        },
      }
    },
  })

  const origRaw = fs.readFileSync(env.configFile, 'utf8')
  for (const m of ['unverified', 'wrong_sha', 'wrong_project']) {
    mode = m
    assert.equal(await env.approval.tick(), 'asked')
    assert.equal(await env.approval.tick(), 'unverified')
    assert.equal(fs.readFileSync(env.configFile, 'utf8'), origRaw)
    assert.equal(fs.readdirSync(env.home).filter(f => f.startsWith('agentd.json.bak-')).length, 0)
    const st = JSON.parse(fs.readFileSync(env.stateFile, 'utf8'))
    assert.ok(Number.isFinite(st.ended_at))
    env.advance(24 * 3600 * 1000 + 1)
    // reset attempts so loop can test all 3 cases
    fs.writeFileSync(env.stateFile, JSON.stringify({ ...st, attempts: 0 }))
  }
})

test('reject writes backup + worker_profiles_declined_at and prevents future asks even if state cleared', async () => {
  const absRoot = path.resolve(tmpDir('wa-rej-'))
  const env = makeEnv({
    cfg: { roots: [absRoot], keep: true },
    hubHandler: (method, p) => {
      if (method === 'POST' && p === '/v1/asks') return { ok: true, ask_id: 'ask_r1', status: 'open' }
      if (method === 'POST' && p === '/v1/asks/consume') return { ok: true }
      const digest = profileDigest(buildProfile({ root: absRoot }))
      return {
        ok: true,
        ask: {
          ask_id: 'ask_r1', status: 'answered', answer_index: 1, signed_verified: false,
          signed: { scope: 'worker', target: { project: absRoot, sha: digest }, approve: 0, reject: 1 },
        },
      }
    },
  })

  const origRaw = fs.readFileSync(env.configFile, 'utf8')
  assert.equal(await env.approval.tick(), 'asked')
  assert.equal(await env.approval.tick(), 'declined')

  const backups = fs.readdirSync(env.home).filter(f => f.startsWith('agentd.json.bak-'))
  assert.equal(backups.length, 1)
  assert.equal(fs.readFileSync(path.join(env.home, backups[0]), 'utf8'), origRaw)

  const cfgAfter = JSON.parse(fs.readFileSync(env.configFile, 'utf8'))
  assert.equal(cfgAfter.keep, true)
  assert.equal(cfgAfter.worker_profiles, undefined)
  assert.ok(typeof cfgAfter.worker_profiles_declined_at === 'string' && cfgAfter.worker_profiles_declined_at.length > 0)
  assert.equal(fs.existsSync(env.stateFile), false)

  // Later ticks -> 'declined' and never a POST again, even after retryMs
  const countBefore = env.hub.calls.length
  env.advance(48 * 3600 * 1000)
  assert.equal(await env.approval.tick(), 'declined')
  assert.equal(env.hub.calls.length, countBefore)
})

test('existing worker_profiles -> has_profiles with no POST; unparsable agentd.json -> bad_config untouched', async () => {
  const absRoot = path.resolve(tmpDir('wa-exist-'))
  const existing = makeEnv({
    cfg: { worker_profiles: { custom: buildProfile({ root: absRoot }) } },
  })
  assert.equal(await existing.approval.tick(), 'has_profiles')
  assert.equal(existing.hub.calls.length, 0)

  const badText = '{ not valid json'
  const bad = makeEnv({ writeRawConfig: badText })
  assert.equal(await bad.approval.tick(), 'bad_config')
  assert.equal(await bad.approval.tick(), 'bad_config')
  assert.equal(bad.hub.calls.length, 0)
  assert.equal(bad.logs.length, 1)
  assert.equal(fs.readFileSync(bad.configFile, 'utf8'), badText)
})

test('expired ask retries after retryMs and caps attempts at maxAttempts', async () => {
  let seq = 0
  const env = makeEnv({
    hubHandler: (method, p) => {
      if (method === 'POST' && p === '/v1/asks') return { ok: true, ask_id: `ask_exp_${++seq}`, status: 'open' }
      return { ok: true, ask: { ask_id: `ask_exp_${seq}`, status: 'expired' } }
    },
  })

  // Attempt 1
  assert.equal(await env.approval.tick(), 'asked')
  assert.equal(await env.approval.tick(), 'ended')
  // Before retryMs: no new POST
  env.advance(23 * 3600 * 1000)
  assert.equal(await env.approval.tick(), 'ended')
  assert.equal(seq, 1)

  // After retryMs: attempt 2
  env.advance(2 * 3600 * 1000)
  assert.equal(await env.approval.tick(), 'asked')
  assert.equal(seq, 2)
  assert.equal(await env.approval.tick(), 'ended')

  // After retryMs: attempt 3
  env.advance(24 * 3600 * 1000)
  assert.equal(await env.approval.tick(), 'asked')
  assert.equal(seq, 3)
  assert.equal(await env.approval.tick(), 'ended')

  // Attempt 4 blocked by maxAttempts = 3
  env.advance(48 * 3600 * 1000)
  assert.equal(await env.approval.tick(), 'max_attempts')
  assert.equal(seq, 3)
})

test('hub error on POST -> error, logs once per distinct message, no state, retried next tick', async () => {
  let fail = true
  const env = makeEnv({
    hubHandler: (method, p) => {
      if (fail) throw new Error('hub unreachable')
      if (method === 'POST' && p === '/v1/asks') return { ok: true, ask_id: 'ask_ok1', status: 'open' }
      return { ok: true }
    },
  })

  assert.equal(await env.approval.tick(), 'error')
  assert.equal(await env.approval.tick(), 'error')
  assert.equal(env.logs.length, 1)
  assert.equal(fs.existsSync(env.stateFile), false)

  fail = false
  assert.equal(await env.approval.tick(), 'asked')
  assert.equal(fs.existsSync(env.stateFile), true)
})

test('start skips when getNode is empty, runs on interval when populated, and stop clears timer', async () => {
  const home = tmpDir('wa-timer-home-')
  const homedir = tmpDir('wa-timer-user-')
  const configFile = path.join(home, 'agentd.json')
  fs.writeFileSync(configFile, JSON.stringify({ roots: ['*'] }))

  let node = ''
  const timers = []
  const cleared = []
  const hub = makeHub((method, p) => {
    if (method === 'POST' && p === '/v1/asks') return { ok: true, ask_id: 'ask_t1', status: 'open' }
    return { ok: true }
  })
  const wa = createWorkerApproval({
    home,
    configFile,
    hub,
    session: 'agentd',
    headers: () => ({ 'x-mesh-token': 'tok' }),
    getNode: () => node,
    setTimer(fn, ms) {
      const h = { id: timers.length + 1, fn, ms, unreffed: false, unref() { h.unreffed = true } }
      timers.push(h)
      return h
    },
    clearTimer(h) { cleared.push(h.id) },
    homedir,
    intervalMs: 600_000,
  })

  assert.equal(await wa.tick(), 'no_node')
  wa.start()
  assert.equal(hub.calls.length, 0)
  assert.equal(timers.length, 1)
  assert.equal(timers[0].ms, 600_000)
  assert.equal(timers[0].unreffed, true)

  // Idempotent second start
  wa.start()
  assert.equal(timers.length, 1)

  node = 'laptop'
  await timers[0].fn()
  await Promise.resolve()
  assert.equal(hub.calls.length, 1)

  wa.stop()
  assert.deepEqual(cleared, [1])
})

test('hubProject normalizes backslashes and trailing slashes without touching whitespace', () => {
  assert.equal(hubProject('D:\\work\\someone\\Claude'), 'D:/work/someone/Claude')
  assert.equal(hubProject('D:\\work\\someone\\Claude\\'), 'D:/work/someone/Claude')
  assert.equal(hubProject('D:\\work\\my  proj\\\\'), 'D:/work/my  proj')
  assert.equal(hubProject('/tmp/a/b///'), '/tmp/a/b')
})

test('Windows-style root (with and without trailing backslash) accepts hub-normalized project and preserves original root; other project stays unverified', async () => {
  const hubNormalized = 'D:/work/someone/Claude'
  for (const localRoot of ['D:\\work\\someone\\Claude', 'D:\\work\\someone\\Claude\\']) {
    const expectedProfile = buildProfile({ root: localRoot })
    const expectedDigest = profileDigest(expectedProfile)
    let returnedProject = hubNormalized
    const env = makeEnv({
      cfg: { roots: [localRoot], keep: 1 },
      hubHandler: (method, p) => {
        if (method === 'POST' && p === '/v1/asks') return { ok: true, ask_id: 'ask_win1', status: 'open' }
        if (method === 'POST' && p === '/v1/asks/consume') return { ok: true }
        if (method === 'GET' && p.startsWith('/v1/asks/get')) {
          return {
            ok: true,
            ask: {
              ask_id: 'ask_win1',
              status: 'answered',
              answer_index: 0,
              signed_verified: true,
              signed: {
                scope: 'worker',
                target: { project: returnedProject, sha: expectedDigest },
                approve: 0,
                reject: 1,
              },
            },
          }
        }
        throw new Error(`unexpected call ${method} ${p}`)
      },
    })

    if (process.platform === 'win32') {
      assert.equal(await env.approval.tick(), 'asked')
      const post = env.hub.calls.find(c => c.method === 'POST' && c.path === '/v1/asks')
      assert.equal(post.body.signed.target.project, localRoot)
    } else {
      fs.mkdirSync(path.dirname(env.stateFile), { recursive: true })
      fs.writeFileSync(env.stateFile, JSON.stringify({
        ask_id: 'ask_win1',
        digest: expectedDigest,
        root: localRoot,
        posted_at: env.now(),
        attempts: 1,
      }))
    }

    assert.equal(await env.approval.tick(), 'approved')
    const cfg = JSON.parse(fs.readFileSync(env.configFile, 'utf8'))
    assert.equal(cfg.keep, 1)
    assert.deepEqual(cfg.worker_profiles, { [PROFILE_ID]: expectedProfile })
    assert.equal(cfg.worker_profiles[PROFILE_ID].root, localRoot)
  }

  // Different project (other dir) still -> 'unverified' and config untouched
  const localRoot = 'D:\\work\\someone\\Claude'
  const expectedDigest = profileDigest(buildProfile({ root: localRoot }))
  const env = makeEnv({
    cfg: { roots: [localRoot] },
    hubHandler: (method, p) => {
      if (method === 'POST' && p === '/v1/asks') return { ok: true, ask_id: 'ask_win_other', status: 'open' }
      if (method === 'POST' && p === '/v1/asks/consume') return { ok: true }
      return {
        ok: true,
        ask: {
          ask_id: 'ask_win_other',
          status: 'answered',
          answer_index: 0,
          signed_verified: true,
          signed: {
            scope: 'worker',
            target: { project: 'D:/work/other/Claude', sha: expectedDigest },
            approve: 0,
            reject: 1,
          },
        },
      }
    },
  })
  const origRaw = fs.readFileSync(env.configFile, 'utf8')
  if (process.platform === 'win32') {
    assert.equal(await env.approval.tick(), 'asked')
  } else {
    fs.mkdirSync(path.dirname(env.stateFile), { recursive: true })
    fs.writeFileSync(env.stateFile, JSON.stringify({
      ask_id: 'ask_win_other',
      digest: expectedDigest,
      root: localRoot,
      posted_at: env.now(),
      attempts: 1,
    }))
  }
  assert.equal(await env.approval.tick(), 'unverified')
  assert.equal(fs.readFileSync(env.configFile, 'utf8'), origRaw)
  assert.equal(fs.readdirSync(env.home).filter(f => f.startsWith('agentd.json.bak-')).length, 0)
})

test('replay protection: consumed status clears state without applying; applied_at persisted before consume prevents re-applying; enabled_before prevents re-asking when profile removed by hand', async () => {
  const absRoot = path.resolve(tmpDir('wa-replay-'))
  const expectedProfile = buildProfile({ root: absRoot })
  const expectedDigest = profileDigest(expectedProfile)

  // 1. Ask in status 'consumed' when state still exists -> clears state, does not apply approval or decline
  for (const answerIndex of [0, 1]) {
    const envConsumed = makeEnv({
      cfg: { roots: [absRoot] },
      hubHandler: (method, p) => {
        if (method === 'POST' && p === '/v1/asks') return { ok: true, ask_id: 'ask_c1', status: 'open' }
        if (method === 'GET' && p.startsWith('/v1/asks/get')) {
          return {
            ok: true,
            ask: {
              ask_id: 'ask_c1',
              status: 'consumed',
              answer_index: answerIndex,
              signed_verified: true,
              signed: { scope: 'worker', target: { project: absRoot, sha: expectedDigest }, approve: 0, reject: 1 },
            },
          }
        }
        throw new Error(`unexpected ${method} ${p}`)
      },
    })
    const orig = fs.readFileSync(envConsumed.configFile, 'utf8')
    assert.equal(await envConsumed.approval.tick(), 'asked')
    assert.equal(fs.existsSync(envConsumed.stateFile), true)
    await envConsumed.approval.tick()
    assert.equal(fs.existsSync(envConsumed.stateFile), false)
    assert.equal(fs.readFileSync(envConsumed.configFile, 'utf8'), orig)
  }

  // 2. state.applied_at is persisted before consume call; if state.applied_at exists, never apply again, only clear
  let stateDuringConsume = null
  const envApplied = makeEnv({
    cfg: { roots: [absRoot] },
    hubHandler: (method, p) => {
      if (method === 'POST' && p === '/v1/asks') return { ok: true, ask_id: 'ask_ap1', status: 'open' }
      if (method === 'GET' && p.startsWith('/v1/asks/get')) {
        return {
          ok: true,
          ask: {
            ask_id: 'ask_ap1',
            status: 'answered',
            answer_index: 0,
            signed_verified: true,
            signed: { scope: 'worker', target: { project: absRoot, sha: expectedDigest }, approve: 0, reject: 1 },
          },
        }
      }
      if (method === 'POST' && p === '/v1/asks/consume') {
        stateDuringConsume = JSON.parse(fs.readFileSync(envApplied.stateFile, 'utf8'))
        return { ok: true }
      }
      throw new Error(`unexpected ${method} ${p}`)
    },
  })
  assert.equal(await envApplied.approval.tick(), 'asked')
  assert.equal(await envApplied.approval.tick(), 'approved')
  assert.ok(stateDuringConsume && Number.isFinite(stateDuringConsume.applied_at))
  assert.equal(fs.existsSync(envApplied.stateFile), false)

  //Owner removes worker_profiles by hand, leaving worker_profiles_enabled_at -> tick returns 'enabled_before', no POST
  const cfgAfterApproval = JSON.parse(fs.readFileSync(envApplied.configFile, 'utf8'))
  assert.ok(cfgAfterApproval.worker_profiles_enabled_at)
  delete cfgAfterApproval.worker_profiles
  fs.writeFileSync(envApplied.configFile, JSON.stringify(cfgAfterApproval, null, 2) + '\n')
  const callsBefore = envApplied.hub.calls.length
  assert.equal(await envApplied.approval.tick(), 'enabled_before')
  assert.equal(envApplied.hub.calls.length, callsBefore)

  // If state file has applied_at (e.g. crashed during consume) and config was reset without enabled_at, tick only clears state and never applies
  const plainCfg = JSON.stringify({ roots: [absRoot] }, null, 2) + '\n'
  fs.writeFileSync(envApplied.configFile, plainCfg)
  fs.mkdirSync(path.dirname(envApplied.stateFile), { recursive: true })
  fs.writeFileSync(envApplied.stateFile, JSON.stringify(stateDuringConsume))
  await envApplied.approval.tick()
  assert.equal(fs.existsSync(envApplied.stateFile), false)
  assert.equal(fs.readFileSync(envApplied.configFile, 'utf8'), plainCfg)
})

test('isHubSafeRoot, defaultRoot filtering, and bad_root when fallback also fails', async () => {
  assert.equal(isHubSafeRoot('/home/user/Claude'), true)
  assert.equal(isHubSafeRoot('/home/user/my project'), true)
  assert.equal(isHubSafeRoot('C:\\Users\\me\\Claude'), true)
  assert.equal(isHubSafeRoot('D:/work/proj'), true)
  assert.equal(isHubSafeRoot('/' + 'a'.repeat(299)), true)

  // Invalid roots
  assert.equal(isHubSafeRoot(''), false)
  assert.equal(isHubSafeRoot(null), false)
  assert.equal(isHubSafeRoot('*'), false)
  assert.equal(isHubSafeRoot('relative/path'), false)
  assert.equal(isHubSafeRoot('C:relative'), false)
  assert.equal(isHubSafeRoot('/'), false)
  assert.equal(isHubSafeRoot('C:\\'), false)
  assert.equal(isHubSafeRoot('C:/'), false)
  assert.equal(isHubSafeRoot('/' + 'a'.repeat(300)), false)
  assert.equal(isHubSafeRoot('/tmp/bad\0root'), false)
  assert.equal(isHubSafeRoot('/tmp/bad\nroot'), false)
  assert.equal(isHubSafeRoot('/tmp/bad\x7froot'), false)
  assert.equal(isHubSafeRoot(' /tmp/leading'), false)
  assert.equal(isHubSafeRoot('/tmp/trailing '), false)
  assert.equal(isHubSafeRoot('/tmp/two  spaces'), false)
  assert.equal(isHubSafeRoot('/tmp/./dot'), false)
  assert.equal(isHubSafeRoot('/tmp/../dotdot'), false)
  assert.equal(isHubSafeRoot('/tmp/end/..'), false)
  assert.equal(isHubSafeRoot('C:\\work\\..\\proj'), false)

  // defaultRoot skips unsafe entries and picks first hub-safe root
  const goodRoot = '/srv/good/project'
  assert.equal(
    defaultRoot({ roots: ['*', '/tmp/two  spaces', '/tmp/../bad', ' /tmp/lead', '/' + 'x'.repeat(305), goodRoot] }, '/home/me'),
    goodRoot,
  )

  // Fallback path.join(homedir, 'Claude') also fails -> tick returns 'bad_root', logs once, no POST
  const home = tmpDir('wa-badroot-home-')
  const configFile = path.join(home, 'agentd.json')
  fs.writeFileSync(configFile, JSON.stringify({ roots: ['*', '/tmp/two  spaces'] }))
  const logs = []
  const hub = makeHub(() => ({ ok: true }))
  const approval = createWorkerApproval({
    home,
    configFile,
    hub,
    session: 'agentd',
    getNode: () => 'box',
    logger: m => logs.push(m),
    homedir: '/Users/bad  spaces',
  })
  assert.equal(await approval.tick(), 'bad_root')
  assert.equal(await approval.tick(), 'bad_root')
  assert.equal(hub.calls.length, 0)
  assert.equal(logs.length, 1)
})

test('missing agentd.json -> tick returns no_config without creating file or posting ask', async () => {
  const env = makeEnv({ cfg: null })
  assert.equal(fs.existsSync(env.configFile), false)
  assert.equal(await env.approval.tick(), 'no_config')
  assert.equal(fs.existsSync(env.configFile), false)
  assert.equal(env.hub.calls.length, 0)
})

test('writeAtomic creates tmp with 0o600, preserves mode on POSIX, and keeps read-only file writable on win32', () => {
  const dir = tmpDir('wa-atomic-')
  const file = path.join(dir, 'cfg.json')
  writeAtomic(file, '{"a":1}\n', { mode: 0o444 })
  assert.equal(fs.readFileSync(file, 'utf8'), '{"a":1}\n')
  if (process.platform === 'win32') {
    // On win32 the file stays 0o600 (writable), so a second write or chmod-444 overwrite succeeds and stays writable
    assert.notEqual(fs.statSync(file).mode & 0o200, 0)
    fs.chmodSync(file, 0o444)
    writeAtomic(file, '{"a":2}\n', { mode: 0o444 })
    assert.equal(fs.readFileSync(file, 'utf8'), '{"a":2}\n')
    assert.notEqual(fs.statSync(file).mode & 0o200, 0)
  } else {
    assert.equal(fs.statSync(file).mode & 0o777, 0o444)
    fs.chmodSync(file, 0o600)
  }
  assert.equal(oneLine('  hello \n\t world  '), 'hello world')
})
