// The --json envelope of the agent-facing CLI (docs/cli-json.md): one object on stdout, a fixed exit-code map.
import { HubError, HubUnreachable } from './hubclient.js'

export const EXIT = { ok: 0, other: 1, usage: 2, config: 3, network: 4, auth: 5, notFound: 6 }

export const envelope = (ok, code, message, data = {}) => ({ ok, code, message, data })

// An Error -> { code, exit, message, data } for the envelope. Anything unknown is INTERNAL / exit 1.
export function classify(e, { usage = false } = {}) {
  const message = String(e?.message ?? e)
  if (usage) return { code: 'USAGE', exit: EXIT.usage, message, data: {} }
  if (e?.code === 'NO_HUB_CONFIGURED' || e?.code === 'BAD_HUB_URL') return { code: e.code, exit: EXIT.config, message, data: {} }
  if (e instanceof HubUnreachable) return { code: 'HUB_UNREACHABLE', exit: EXIT.network, message, data: {} }
  if (e instanceof HubError) {
    const data = { status: e.status, hub_code: e.code }
    if (e.status === 401 || e.status === 403) return { code: 'AUTH_FAILED', exit: EXIT.auth, message, data }
    if (e.status === 404) return { code: 'NOT_FOUND', exit: EXIT.notFound, message, data }
    return { code: `HUB_${String(e.code || 'error').toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`, exit: EXIT.other, message, data }
  }
  if (e?.code === 'ENOENT') return { code: 'NOT_FOUND', exit: EXIT.notFound, message, data: {} }
  return { code: 'INTERNAL', exit: EXIT.other, message, data: {} }
}
