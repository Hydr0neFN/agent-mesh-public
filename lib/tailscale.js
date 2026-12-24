// Tailscale CLI helpers: identity lookup (whois) and tailnet IP discovery.
import fs from 'node:fs'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'

const execFileP = promisify(execFile)

const MAC_APP_CLI = '/Applications/Tailscale.app/Contents/MacOS/Tailscale'
const WIN_CLI = 'C:\\Program Files\\Tailscale\\tailscale.exe'

// The macOS GUI app does not put `tailscale` on PATH; Windows installs usually do.
export function resolveCli(configured) {
  if (configured) return configured
  if (process.platform === 'darwin' && fs.existsSync(MAC_APP_CLI)) return MAC_APP_CLI
  if (process.platform === 'win32' && fs.existsSync(WIN_CLI)) return WIN_CLI
  return 'tailscale'
}

export function discoverTailnetIp(cli) {
  const out = execFileSync(cli, ['ip', '-4'], { encoding: 'utf8', timeout: 5000, windowsHide: true })
  const ip = out.split(/\r?\n/).map(s => s.trim()).find(Boolean)
  if (!ip) throw new Error('`tailscale ip -4` returned nothing (is Tailscale connected?)')
  return ip
}

export function normalizeRemoteAddress(addr) {
  return String(addr ?? '').replace(/^::ffff:/i, '')
}

// Parse `tailscale whois --json` output into { node, user }.
export function parseWhois(json) {
  const n = json?.Node
  if (!n) return null
  const raw = n.ComputedName || n.Hostinfo?.Hostname || String(n.Name ?? '').split('.')[0]
  const node = String(raw).toLowerCase()
  if (!node) return null
  const tags = Array.isArray(n.Tags) ? n.Tags : []
  const user = json.UserProfile?.LoginName || (tags.length ? 'tagged-devices' : '')
  return { node, user }
}

// Returns async ({ address, port }) => { node, user } | null, cached per IP.
// `exec` is injectable for tests.
export function createTailscaleResolver({ cli, exec = execFileP, ttlMs = 60_000, failTtlMs = 5_000, now = Date.now } = {}) {
  const cache = new Map()   // ip -> { value, until }
  return async function identify({ address, port }) {
    const ip = normalizeRemoteAddress(address)
    const hit = cache.get(ip)
    if (hit && hit.until > now()) return hit.value
    let value = null
    try {
      const target = ip.includes(':') ? `[${ip}]:${port}` : `${ip}:${port}`
      const { stdout } = await exec(cli, ['whois', '--json', target], { timeout: 5000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 })
      value = parseWhois(JSON.parse(stdout))
    } catch {
      value = null    // not a tailnet address, tailscaled down, or unparsable output: treat as unknown
    }
    cache.set(ip, { value, until: now() + (value ? ttlMs : failTtlMs) })
    return value
  }
}

// True for a loopback peer address (127.0.0.0/8, ::1, ::ffff:127.x).
export function isLoopbackAddress(addr) {
  const a = normalizeRemoteAddress(addr)
  return a === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(a)
}
