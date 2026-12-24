// Owner-approved default worker profile (`review`): posts a passkey-signed ask to the hub and,
// only on verified owner approval of the exact locally built profile digest and root, writes the
// fixed local template into agentd.json (backing up agentd.json first). Nothing from the hub or
// phone is ever copied into the profile.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { meshHome } from './util.js'
import { writeAtomic, oneLine } from './atomic-write.js'

export const PROFILE_ID = 'review'

const isPlain = v => v !== null && typeof v === 'object' && !Array.isArray(v)
const pad2 = n => String(n).padStart(2, '0')

function backupStamp(ms) {
  const d = new Date(ms)
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`
}

export function buildProfile({ root }) {
  return {
    root,
    permission_mode: 'plan',
    allowed_tools: ['Read', 'Grep', 'Glob'],
    model: 'sonnet',
  }
}

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(v => (v === undefined ? 'null' : canonicalJson(v))).join(',')}]`
  const keys = Object.keys(value).filter(k => value[k] !== undefined).sort()
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`
}

export function profileDigest(profile) {
  return crypto.createHash('sha256').update(canonicalJson(profile), 'utf8').digest('hex')
}

export const hubProject = p => String(p).replace(/\\/g, '/').replace(/\/+$/, '')

export function isHubSafeRoot(root) {
  if (typeof root !== 'string' || !root || root.length > 300) return false
  if (/[\u0000-\u001f\u007f]/.test(root)) return false
  if (root !== root.trim() || /\s{2,}/.test(root)) return false
  if (!/^(\/|[A-Za-z]:[\\/])/.test(root)) return false
  const norm = hubProject(root)
  if (!norm || /^[A-Za-z]:$/.test(norm)) return false
  if (root.split(/[\\/]/).some(s => s === '.' || s === '..')) return false
  return true
}

export function defaultRoot(cfgRaw, homedir = os.homedir()) {
  const roots = Array.isArray(cfgRaw?.roots) ? cfgRaw.roots : []
  for (const r of roots) {
    if (isHubSafeRoot(r)) return r
  }
  return path.join(homedir, 'Claude')
}

export function describeProfile({ node, profile }) {
  const tools = Array.isArray(profile?.allowed_tools) ? profile.allowed_tools.join('/') : 'none'
  const text = `Enable mesh worker on ${node}? Profile \`${PROFILE_ID}\`: read-only (permission_mode ${profile?.permission_mode}, tools ${tools}, model ${profile?.model}), root ${profile?.root}. Other agents can then run read-only jobs on this machine via worker_submit.`
  return text.slice(0, 4000)
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

function removeFile(file) {
  try { fs.unlinkSync(file) } catch (e) { if (e.code !== 'ENOENT') throw e }
}

export function createWorkerApproval({
  home = meshHome(),
  configFile = path.join(home, 'agentd.json'),
  hub,
  session,
  headers,
  getNode,
  now = Date.now,
  logger = () => {},
  setTimer = setInterval,
  clearTimer = clearInterval,
  homedir = os.homedir(),
  intervalMs = 600_000,
  retryMs = 24 * 3600 * 1000,
  maxAttempts = 3,
} = {}) {
  const stateFile = path.join(home, 'agentd', 'worker-approval.json')
  let timer = null
  let stopped = false
  let inFlight = false
  let lastErrMsg = null

  const say = m => { try { logger?.(oneLine(m)) } catch { /* diagnostics only */ } }
  const getHeaders = () => (typeof headers === 'function' ? headers() : (headers ?? {}))
  const currentNode = () => (typeof getNode === 'function' ? getNode() : getNode)

  function readConfigRaw() {
    let text
    try {
      text = fs.readFileSync(configFile, 'utf8')
    } catch (e) {
      if (e.code === 'ENOENT') return { ok: true, raw: {}, exists: false, mode: 0o600 }
      throw e
    }
    let mode = 0o600
    try { mode = fs.statSync(configFile).mode & 0o777 } catch { /* default */ }
    let raw
    try {
      raw = JSON.parse(text)
    } catch (e) {
      return { ok: false, error: `unparsable config ${configFile}: ${e.message}` }
    }
    if (!isPlain(raw)) {
      return { ok: false, error: `config ${configFile} must be a JSON object` }
    }
    return { ok: true, raw, exists: true, mode }
  }

  function logOnceError(msg) {
    const line = oneLine(msg)
    if (line !== lastErrMsg) {
      lastErrMsg = line
      say(`worker approval: ${line}`)
    }
  }

  function writeState(st) {
    writeAtomic(stateFile, JSON.stringify(st, null, 2))
  }

  function clearState() {
    removeFile(stateFile)
  }

  async function consumeBestEffort(askId) {
    try {
      await hub.call('POST', '/v1/asks/consume', { session, ask_id: askId }, { headers: getHeaders() })
    } catch { /* best effort */ }
  }

  function writeConfigWithBackup(nextCfg, exists, mode, t) {
    if (exists && fs.existsSync(configFile)) {
      fs.copyFileSync(configFile, `${configFile}.bak-${backupStamp(t)}`)
    }
    writeAtomic(configFile, JSON.stringify(nextCfg, null, 2) + '\n', { mode })
  }

  async function tick() {
    if (inFlight) return 'pending'
    inFlight = true
    try {
      const node = currentNode()
      if (!node) return 'no_node'

      // 1. Read agentd.json RAW
      const cfg = readConfigRaw()
      if (!cfg.ok) {
        logOnceError(cfg.error)
        return 'bad_config'
      }
      if (!cfg.exists) {
        return 'no_config'
      }
      if (isPlain(cfg.raw.worker_profiles) && Object.keys(cfg.raw.worker_profiles).length >= 1) {
        clearState()
        lastErrMsg = null
        return 'has_profiles'
      }
      if (cfg.raw.worker_profiles_declined_at) {
        clearState()
        lastErrMsg = null
        return 'declined'
      }
      if (cfg.raw.worker_profiles_enabled_at) {
        clearState()
        lastErrMsg = null
        return 'enabled_before'
      }

      // 2. Check existing open ask in state
      const state = readJson(stateFile)
      if (state && state.applied_at != null) {
        clearState()
        return 'ended'
      }
      if (state && typeof state.ask_id === 'string' && state.ask_id && state.ended_at == null) {
        let r
        try {
          r = await hub.call('GET', `/v1/asks/get?session=${encodeURIComponent(session)}&ask_id=${encodeURIComponent(state.ask_id)}`, undefined, { headers: getHeaders() })
        } catch (e) {
          if (e?.status === 404) {
            writeState({ ...state, ended_at: now() })
            logOnceError(`ask ${state.ask_id} not found on hub`)
            return 'ended'
          }
          logOnceError(e?.message ?? String(e))
          return 'error'
        }
        lastErrMsg = null
        const ask = r?.ask
        const status = ask?.status ?? r?.status
        if (!ask || !status) {
          logOnceError('hub returned invalid ask response')
          return 'error'
        }
        if (status === 'open') return 'pending'

        if (status === 'consumed') {
          clearState()
          return 'ended'
        }

        if (status === 'answered') {
          const localProfile = isHubSafeRoot(state.root) ? buildProfile({ root: state.root }) : null
          const localDigest = localProfile ? profileDigest(localProfile) : null
          const approved =
            ask.signed_verified === true &&
            ask.signed?.scope === 'worker' &&
            Number.isInteger(ask.signed?.approve) &&
            ask.answer_index === ask.signed.approve &&
            ask.signed?.target?.sha === state.digest &&
            typeof ask.signed?.target?.project === 'string' &&
            hubProject(ask.signed.target.project) === hubProject(state.root) &&
            localDigest !== null &&
            state.digest === localDigest

          if (approved) {
            const fresh = readConfigRaw()
            if (!fresh.ok) {
              logOnceError(fresh.error)
              return 'bad_config'
            }
            if (!fresh.exists) {
              return 'no_config'
            }
            if (isPlain(fresh.raw.worker_profiles) && Object.keys(fresh.raw.worker_profiles).length >= 1) {
              clearState()
              return 'has_profiles'
            }
            if (fresh.raw.worker_profiles_declined_at) {
              clearState()
              return 'declined'
            }
            if (fresh.raw.worker_profiles_enabled_at) {
              clearState()
              return 'enabled_before'
            }
            const t = now()
            const nextCfg = {
              ...fresh.raw,
              worker_profiles: {
                [PROFILE_ID]: localProfile,
              },
              worker_profiles_enabled_at: new Date(t).toISOString(),
            }
            writeConfigWithBackup(nextCfg, fresh.exists, fresh.mode, t)
            writeState({ ...state, applied_at: t })
            await consumeBestEffort(state.ask_id)
            clearState()
            say(`worker approval: enabled profile ${PROFILE_ID} on ${node} (root ${state.root})`)
            return 'approved'
          }

          if (Number.isInteger(ask.signed?.reject) && ask.answer_index === ask.signed.reject) {
            const fresh = readConfigRaw()
            if (!fresh.ok) {
              logOnceError(fresh.error)
              return 'bad_config'
            }
            if (!fresh.exists) {
              return 'no_config'
            }
            if (isPlain(fresh.raw.worker_profiles) && Object.keys(fresh.raw.worker_profiles).length >= 1) {
              clearState()
              return 'has_profiles'
            }
            const t = now()
            const nextCfg = {
              ...fresh.raw,
              worker_profiles_declined_at: new Date(t).toISOString(),
            }
            writeConfigWithBackup(nextCfg, fresh.exists, fresh.mode, t)
            writeState({ ...state, applied_at: t })
            await consumeBestEffort(state.ask_id)
            clearState()
            say(`worker approval: owner declined profile ${PROFILE_ID} on ${node}`)
            return 'declined'
          }

          await consumeBestEffort(state.ask_id)
          writeState({ ...state, ended_at: now() })
          say(`worker approval: ask ${state.ask_id} answered without verified approval; ignoring`)
          return 'unverified'
        }

        // expired, withdrawn, or any other non-open terminal status
        writeState({ ...state, ended_at: now() })
        return 'ended'
      }

      // 3. No state, or ended ask eligible for retry
      const t = now()
      const prevAttempts = Number.isInteger(state?.attempts) ? state.attempts : 0
      if (state && state.ended_at != null) {
        if (prevAttempts >= maxAttempts) return 'max_attempts'
        if (t - state.ended_at < retryMs) return 'ended'
      }

      const root = defaultRoot(cfg.raw, homedir)
      if (!isHubSafeRoot(root)) {
        logOnceError(`invalid default worker root: ${root}`)
        return 'bad_root'
      }
      const profile = buildProfile({ root })
      const digest = profileDigest(profile)
      const body = {
        session,
        question: `Enable mesh worker on ${node}?`,
        options: ['Approve', 'Not on this machine'],
        dedupe_key: `worker-profile-${node}`,
        priority: 'normal',
        blocking: false,
        signed: {
          scope: 'worker',
          target: { project: root, sha: digest },
          details: describeProfile({ node, profile }),
          approve: 0,
          reject: 1,
        },
      }
      const res = await hub.call('POST', '/v1/asks', body, { headers: getHeaders() })
      const askId = res?.ask_id ?? res?.ask?.ask_id
      if (typeof askId !== 'string' || !askId) throw new Error('hub returned no ask_id')
      writeState({
        ask_id: askId,
        digest,
        root,
        posted_at: t,
        attempts: prevAttempts + 1,
      })
      lastErrMsg = null
      say(`worker approval: asked the owner to enable profile ${PROFILE_ID} on ${node}`)
      return 'asked'
    } catch (e) {
      logOnceError(e?.message ?? String(e))
      return 'error'
    } finally {
      inFlight = false
    }
  }

  function start() {
    if (timer) return
    stopped = false
    if (currentNode()) void tick()
    timer = setTimer(() => {
      if (!stopped) void tick()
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

  return { start, stop, tick }
}
