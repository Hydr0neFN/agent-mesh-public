// `mesh failover --to primary|standby` and `mesh rollback`: move the hub + the public pages hostname between
// hub-1 (primary) and the standby box (cold standby), or remove the deployment.
//
// planFailover / planRollback / mergeIngress are pure and produce the action list that
// `--dry-run` prints as JSON lines. executePlan runs it with an injected runner, so the mutating
// part (ssh + systemctl, `cf tunnels config get` -> merge -> `cf tunnels config update`, cf dns)
// is in one place. Cloudflare actions only ever touch the two hostnames this project owns (PAGES_HOST,
// and REMOTE_HOST: the phone UI behind the passkey login); other ingress rules are passed through
// unchanged (GET-merge-PUT).
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { cmdShimLine } from './util.js'

export const PAGES_HOST = 'pages.example.net'
export const ZONE = 'example.net'
export const UNIT = 'agent-mesh.service'
export const REPLICA_UNIT = 'agent-mesh-replica.service'
export const PAGES_SERVICE = 'http://localhost:7711'
export const REMOTE_HOST = 'remote.example.net'
export const REMOTE_SERVICE = 'http://127.0.0.1:7712'          // the hub's loopback listener for the phone (remote_host)
export const OUR_HOSTS = [PAGES_HOST, REMOTE_HOST]
export const ROLES = ['primary', 'standby']

export function siteConfig(env = process.env) {
  return {
    primary: { host: env.MESH_PRIMARY_HOST || env.PRIMARY_HOST || 'hub-1', tunnel: env.MESH_PRIMARY_TUNNEL_ID || env.PRIMARY_TUNNEL_ID || '' },
    standby: { host: env.MESH_STANDBY_HOST || env.STANDBY_HOST || 'hub-2', tunnel: env.MESH_STANDBY_TUNNEL_ID || env.STANDBY_TUNNEL_ID || '' },
    // the phone's public hostname moves with the hub; MESH_REMOTE_HOST= (empty) when remote access is not set up
    remote_host: env.MESH_REMOTE_HOST !== undefined ? env.MESH_REMOTE_HOST.trim() : REMOTE_HOST,
  }
}

// [{ hostname, service }] the failover moves: always pages, and the remote hostname unless it is switched off
export function movedHosts(sites) {
  const remote = sites.remote_host === undefined ? REMOTE_HOST : sites.remote_host
  return [{ hostname: PAGES_HOST, service: PAGES_SERVICE }, ...(remote ? [{ hostname: remote, service: REMOTE_SERVICE }] : [])]
}

const tunnelOf = (sites, role) => sites[role].tunnel || `<${role} tunnel id: set MESH_${role.toUpperCase()}_TUNNEL_ID>`

export function planFailover(to, sites) {
  if (!ROLES.includes(to)) throw new Error(`--to must be one of ${ROLES.join(', ')}`)
  const from = to === 'primary' ? 'standby' : 'primary'
  const sys = (role, action, unit = UNIT) => ({ kind: 'systemctl', role, host: sites[role].host, action, unit })
  const moved = movedHosts(sites)
  return [
    // 1. stop writes on the old site, 2. last replication pull, 3. start the new hub,
    // 4. move the pages hostname (add on the new tunnel, repoint DNS, then remove from the old one).
    { ...sys(from, 'stop'), optional: true },
    { ...sys(from, 'disable'), optional: true },
    { ...sys(to, 'start', REPLICA_UNIT), kind: 'sync', action: 'pull', source_role: from, source_host: sites[from].host, optional: true },
    sys(to, 'enable'),
    sys(to, 'start'),
    // The phone hostname moves exactly like pages: the new hub reads the replicated state (passkeys, sessions,
    // push keys) and serves the same hostname, so passkeys (bound to that name) and logins keep working.
    ...moved.map(h => ({ kind: 'cloudflare', role: to, action: 'add-ingress', tunnel: tunnelOf(sites, to), hostname: h.hostname, service: h.service })),
    ...moved.map(h => ({ kind: 'cloudflare', role: to, action: 'point-dns', zone: ZONE, hostname: h.hostname, target: `${tunnelOf(sites, to)}.cfargotunnel.com`, proxied: true })),
    ...moved.map(h => ({ kind: 'cloudflare', role: from, action: 'remove-ingress', tunnel: tunnelOf(sites, from), hostname: h.hostname })),
  ]
}

export function planRollback(sites) {
  const out = []
  for (const role of ROLES) {
    out.push({ kind: 'systemctl', role, host: sites[role].host, action: 'stop', unit: UNIT, optional: true })
    out.push({ kind: 'systemctl', role, host: sites[role].host, action: 'stop', unit: REPLICA_UNIT.replace('.service', '.timer'), optional: true })
    out.push({ kind: 'systemctl', role, host: sites[role].host, action: 'remove-units', units: [UNIT, REPLICA_UNIT, REPLICA_UNIT.replace('.service', '.timer')], optional: true })
  }
  const moved = movedHosts(sites)
  for (const h of moved) for (const role of ROLES) out.push({ kind: 'cloudflare', role, action: 'remove-ingress', tunnel: tunnelOf(sites, role), hostname: h.hostname })
  for (const h of moved) out.push({ kind: 'cloudflare', role: 'primary', action: 'delete-dns', zone: ZONE, hostname: h.hostname })
  return out
}

// ---- Cloudflare ingress merge (pure) ------------------------------------------------------------

// Find the tunnel config object (the one holding `ingress`) in `cf tunnels config get` output.
export function findTunnelConfig(obj) {
  if (!obj || typeof obj !== 'object') return null
  if (Array.isArray(obj.ingress)) return obj
  for (const v of Object.values(obj)) { const r = findTunnelConfig(v); if (r) return r }
  return null
}

// Returns a new ingress list. Rules for other hostnames keep their content and order; the
// catch-all (last rule, no hostname) stays last.
export function mergeIngress(ingress, action, { hostname = PAGES_HOST, service = PAGES_SERVICE } = {}) {
  const others = ingress.filter(r => r.hostname !== hostname)
  if (action === 'remove') return others
  const rule = { hostname, service }
  const existing = ingress.findIndex(r => r.hostname === hostname)
  if (existing >= 0) return ingress.map((r, i) => (i === existing ? rule : r)).filter((r, i) => i === existing || r.hostname !== hostname)
  const last = others[others.length - 1]
  if (last && !last.hostname) return [...others.slice(0, -1), rule, last]
  return [...others, rule, { service: 'http_status:404' }]
}

// ---- execution (side effects) -------------------------------------------------------------------

// Arguments are passed without a shell where possible. npm-installed CLIs on Windows are .cmd
// shims that need one; then the command line is escaped for cmd.exe (cmdShimLine), so JSON
// arguments with & | < > % ^ " reach the program unchanged.
function findOnWinPath(cmd) {
  const dirs = String(process.env.PATH ?? process.env.Path ?? '').split(';').filter(Boolean)
  for (const ext of ['.exe', '.cmd', '.bat']) {
    for (const d of dirs) { const c = path.join(d, cmd + ext); if (fs.existsSync(c)) return c }
  }
  return null
}

export function defaultRunner(cmd, args, { input } = {}) {
  const base = { encoding: 'utf8', input, windowsHide: true, timeout: 120_000 }
  let r
  const found = process.platform === 'win32' && cmd !== 'ssh' ? findOnWinPath(cmd) : null
  if (found && /\.(cmd|bat)$/i.test(found)) r = spawnSync(cmdShimLine(found, args), { ...base, shell: true })
  else r = spawnSync(found ?? cmd, args, base)
  if (r.error) throw new Error(`${cmd}: ${r.error.message}`)
  return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}

function must(r, what) {
  if (r.code !== 0) throw new Error(`${what} failed (exit ${r.code}): ${(r.stderr || r.stdout).trim().slice(0, 500)}`)
  return r.stdout
}

function parseJsonOutput(text, what) {
  const s = String(text)
  const start = s.search(/[[{]/)
  try { return JSON.parse(start > 0 ? s.slice(start) : s) } catch { throw new Error(`${what}: output is not JSON`) }
}

function findRecords(obj, hostname) {
  const out = []
  const walk = o => {
    if (Array.isArray(o)) return o.forEach(walk)
    if (!o || typeof o !== 'object') return
    if (typeof o.id === 'string' && o.name === hostname && typeof o.type === 'string') out.push(o)
    else Object.values(o).forEach(walk)
  }
  walk(obj)
  return out
}

const ssh = (run, host, remote) => must(run('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', host, remote]), `ssh ${host} ${remote}`)

export function executeAction(a, run = defaultRunner) {
  if (a.kind === 'systemctl' || a.kind === 'sync') {
    if (a.action === 'remove-units') {
      const files = a.units.map(u => `/etc/systemd/system/${u}`).join(' ')
      return ssh(run, a.host, `sudo systemctl disable --now ${a.units.join(' ')} ; sudo rm -f ${files} && sudo systemctl daemon-reload`)
    }
    const verb = a.kind === 'sync' ? 'start' : a.action
    if (!['start', 'stop', 'enable', 'disable'].includes(verb)) throw new Error(`unknown systemctl action ${verb}`)
    return ssh(run, a.host, `sudo systemctl ${verb} ${a.unit}`)
  }
  if (a.kind === 'cloudflare') {
    if (!OUR_HOSTS.includes(a.hostname) && !(a.hostname === process.env.MESH_REMOTE_HOST && a.hostname)) throw new Error(`refusing to touch ${a.hostname}`)
    if (a.action === 'add-ingress' || a.action === 'remove-ingress') {
      if (a.tunnel.startsWith('<')) throw new Error(`tunnel id for ${a.role} is not set (MESH_${a.role.toUpperCase()}_TUNNEL_ID)`)
      const got = parseJsonOutput(must(run('cf', ['tunnels', 'config', 'get', a.tunnel]), `cf tunnels config get ${a.tunnel}`), 'cf tunnels config get')
      const config = findTunnelConfig(got)
      if (!config) throw new Error('cf tunnels config get: no ingress in the output')
      const ingress = mergeIngress(config.ingress, a.action === 'add-ingress' ? 'add' : 'remove', { hostname: a.hostname, service: a.service })
      if (JSON.stringify(ingress) === JSON.stringify(config.ingress)) return 'unchanged'
      return must(run('cf', ['tunnels', 'config', 'update', a.tunnel, '--body', JSON.stringify({ config: { ...config, ingress } })]), `cf tunnels config update ${a.tunnel}`)
    }
    if (a.action === 'point-dns' || a.action === 'delete-dns') {
      const listed = parseJsonOutput(must(run('cf', ['dns', 'records', 'list', '-z', a.zone, '--name', a.hostname]), 'cf dns records list'), 'cf dns records list')
      const records = findRecords(listed, a.hostname)
      if (a.action === 'delete-dns') {
        for (const r of records) must(run('cf', ['dns', 'records', 'delete', r.id, '-z', a.zone]), `cf dns records delete ${r.id}`)
        return `deleted ${records.length}`
      }
      if (a.target.startsWith('<')) throw new Error(`tunnel id for ${a.role} is not set (MESH_${a.role.toUpperCase()}_TUNNEL_ID)`)
      const body = JSON.stringify({ type: 'CNAME', name: a.hostname, content: a.target, proxied: true, ttl: 1 })
      const cname = records.find(r => r.type === 'CNAME')
      if (cname) return must(run('cf', ['dns', 'records', 'edit', cname.id, '-z', a.zone, '--body', body]), 'cf dns records edit')
      if (records.length) throw new Error(`${a.hostname} has non-CNAME records; fix by hand`)
      return must(run('cf', ['dns', 'records', 'create', '-z', a.zone, '--body', body]), 'cf dns records create')
    }
  }
  throw new Error(`unknown action ${JSON.stringify(a)}`)
}

// Runs actions in order; an optional action may fail (e.g. the old site is already off).
export function executePlan(actions, { run = defaultRunner, log = () => {} } = {}) {
  for (const a of actions) {
    try {
      executeAction(a, run)
      log({ ...a, result: 'ok' })
    } catch (e) {
      log({ ...a, result: 'failed', error: e.message })
      if (!a.optional) throw e
    }
  }
}
