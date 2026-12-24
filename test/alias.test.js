// POST /v1/chat/alias: a display name the phone gives a session, kept per conversation id; addresses do not change.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startHub, tmpDir } from './helpers.js'

const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'read-only' } }
const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })

async function register(h, node, session, extra = {}) {
  const r = await h.call(node, 'POST', '/v1/register', { session, session_id: `sid-${node}-${session}`, ...extra })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return { ...r.body, headers: hdr(r.body) }
}

test('a display name is stored per conversation, survives a restart, and changes no address', async () => {
  const dataDir = tmpDir()
  let h = await startHub({ nodes: NODES, dataDir })
  try {
    const dev = await register(h, 'pc', 'dev', { cwd: '/w/proj' })
    const phone = await register(h, 'phone', 'mobile', { chat: true, poll_wait_s: 0 })
    const rename = (peer, name) => h.call('phone', 'POST', '/v1/chat/alias', { session: 'mobile', peer, name }, phone.headers)
    const devRow = async () => (await h.call('phone', 'GET', '/v1/peers', undefined, phone.headers)).body.peers.find(p => p.address === 'pc/dev')
    assert.equal('display_name' in await devRow(), false)

    assert.equal((await h.call('phone', 'POST', '/v1/chat/alias', { session: 'mobile', peer: 'pc/dev', name: 'x' })).status, 401)
    for (const [peer, name, status, error] of [
      ['pc/dev', 'n'.repeat(41), 400, 'bad_name'],
      ['pc/dev', 7, 400, 'bad_name'],
      ['nope', 'x', 400, 'bad_peer'],
      ['pc/gone', 'x', 404, 'unknown_peer'],
    ]) {
      const r = await rename(peer, name)
      assert.deepEqual([r.status, r.body.error], [status, error], `${peer} ${name}`)
    }

    const set = await rename('pc/dev', '  Kitchen\u0000 \u202epi  ')
    assert.equal(set.status, 200, JSON.stringify(set.body))
    assert.equal(set.body.name, 'Kitchen pi')
    const row = await devRow()
    assert.deepEqual([row.display_name, row.session, row.peer, row.address], ['Kitchen pi', 'dev', 'pc/dev', 'pc/dev'])
    const found = await h.call('phone', 'GET', '/v1/chat/search?session=mobile&q=kitchen', undefined, phone.headers)
    assert.deepEqual(found.body.sessions, [{ peer: 'pc/dev', title: 'Kitchen pi', sub: 'pc · dev · /w/proj' }])
    const mac = await register(h, 'mac', 'm1')
    assert.equal((await h.call('mac', 'POST', '/v1/send', { to: 'pc/dev', text: 'hi' }, mac.headers)).status, 200)

    await h.stop()
    h = await startHub({ nodes: NODES, dataDir })
    const peers = (await h.call('phone', 'GET', '/v1/peers', undefined, phone.headers)).body.peers
    assert.equal(peers.find(p => p.address === 'pc/dev').display_name, 'Kitchen pi', 'kept over a restart')

    const clear = await h.call('phone', 'POST', '/v1/chat/alias', { session: 'mobile', peer: `pc/@${dev.conversation_id}`, name: '  ' }, phone.headers)
    assert.equal(clear.status, 200, JSON.stringify(clear.body))
    const after = (await h.call('phone', 'GET', '/v1/peers', undefined, phone.headers)).body.peers
    assert.equal('display_name' in after.find(p => p.address === 'pc/dev'), false, 'an empty name clears it')
  } finally { await h.stop() }
})
