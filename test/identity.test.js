import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createTailscaleResolver, parseWhois, normalizeRemoteAddress } from '../lib/tailscale.js'

// Trimmed from real `tailscale whois --json` output.
const WHOIS = {
  Node: { Name: 'hub-2.tail1234.ts.net.', Hostinfo: { Hostname: 'hub-2' }, ComputedName: 'hub-2' },
  UserProfile: { LoginName: 'someone@example.com' },
}

test('parseWhois extracts node name and user login', () => {
  assert.deepEqual(parseWhois(WHOIS), { node: 'hub-2', user: 'someone@example.com' })
  assert.deepEqual(parseWhois({ Node: { Name: 'Box.tail.ts.net.' }, UserProfile: { LoginName: 'a@b' } }), { node: 'box', user: 'a@b' })
  assert.deepEqual(parseWhois({ Node: { ComputedName: 'srv', Tags: ['tag:server'] } }), { node: 'srv', user: 'tagged-devices' })
  assert.equal(parseWhois({}), null)
})

test('resolver calls `tailscale whois --json ip:port`, caches per IP, and negative-caches failures briefly', async () => {
  let t = 0
  const calls = []
  const exec = async (cli, args) => {
    calls.push([cli, ...args])
    if (args[2].startsWith('100.9.9.9')) throw new Error('no match')
    return { stdout: JSON.stringify(WHOIS) }
  }
  const identify = createTailscaleResolver({ cli: '/opt/ts', exec, now: () => t })

  assert.deepEqual(await identify({ address: '::ffff:100.1.1.1', port: 5000 }), { node: 'hub-2', user: 'someone@example.com' })
  assert.deepEqual(calls[0], ['/opt/ts', 'whois', '--json', '100.1.1.1:5000'])
  await identify({ address: '100.1.1.1', port: 5001 })       // same IP, other port: cached
  assert.equal(calls.length, 1)
  t += 61_000
  await identify({ address: '100.1.1.1', port: 5002 })       // cache expired
  assert.equal(calls.length, 2)

  assert.equal(await identify({ address: '100.9.9.9', port: 1 }), null)
  await identify({ address: '100.9.9.9', port: 2 })
  assert.equal(calls.length, 3)                              // failure cached for a few seconds
  t += 6_000
  await identify({ address: '100.9.9.9', port: 3 })
  assert.equal(calls.length, 4)

  await identify({ address: 'fd7a:115c:a1e0::1', port: 9 })
  assert.equal(calls.at(-1)[3], '[fd7a:115c:a1e0::1]:9')
})

test('resolver returns null on unparsable output', async () => {
  const identify = createTailscaleResolver({ cli: 'x', exec: async () => ({ stdout: 'garbage' }) })
  assert.equal(await identify({ address: '100.1.1.1', port: 1 }), null)
  assert.equal(normalizeRemoteAddress('::ffff:1.2.3.4'), '1.2.3.4')
})
