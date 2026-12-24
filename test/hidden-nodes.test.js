// A node with `hidden: true` in hub.json is a debug-only node: absent from every phone view and push, present for terminal sessions.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startHub } from './helpers.js'
import { normalizeConfig } from '../hub/meshd.js'

const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' }, guest: { trust: 'read-only', hidden: true } }
const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })
async function reg(h, node, session, extra = {}) {
  const r = await h.call(node, 'POST', '/v1/register', { session, session_id: `sid-${node}-${session}`, ...extra })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return { ...r.body, headers: hdr(r.body) }
}

test('normalizeConfig: hidden is read from the node entry, default false, only literal true counts', () => {
  const c = normalizeConfig({ nodes: { a: { hidden: true }, b: {}, c: { hidden: 'yes' } } })
  assert.deepEqual([c.nodes.get('a').hidden, c.nodes.get('b').hidden, c.nodes.get('c').hidden], [true, false, false])
})

test('hidden node: absent from the phone views and push, still in the terminal peers list and reachable', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const dev = await reg(h, 'pc', 'dev', { project: '/work/a' })
    const guest = await reg(h, 'guest', 'work', { project: '/guest' })
    const p = await reg(h, 'phone', 'mobile', { chat: true, poll_wait_s: 0 })
    const phone = (m, path, body) => h.call('phone', m, path, body, p.headers)

    // terminal view (a non-phone node): both sessions listed, and the hidden one can be sent to
    const peers = await h.call('pc', 'GET', '/v1/peers', undefined, dev.headers)
    assert.ok(peers.body.peers.some(x => x.address === 'guest/work'), 'mesh_peers still lists the hidden node')
    const sent = await h.call('pc', 'POST', '/v1/send', { session: 'dev', to: 'guest/work', text: 'hello guest' }, dev.headers)
    assert.equal(sent.status, 200, JSON.stringify(sent.body))

    // phone views
    const ppeers = await phone('GET', '/v1/peers')
    assert.ok(ppeers.body.peers.some(x => x.address === 'pc/dev') && !ppeers.body.peers.some(x => x.node === 'guest'), 'phone peers hide the node')
    const sess = await phone('GET', '/v1/chat/sessions?session=mobile')
    assert.ok(!Object.keys(sess.body.sessions).some(k => k.startsWith('guest/')))
    for (const route of ['activity', 'agents', 'tasks']) {
      const r = await phone('GET', `/v1/chat/${route}?session=mobile&peer=guest/work`)
      assert.equal(r.status, 404, `${route} of a hidden peer`)
    }
    assert.equal((await phone('GET', '/v1/chat/thread?session=mobile&peer=guest/work')).status, 404)
    const find = await phone('GET', '/v1/chat/search?session=mobile&q=work')
    assert.ok(!JSON.stringify(find.body).includes('guest/'), 'search does not find the hidden session')

    // asks: the hidden node's ask is not on the phone and does not count; a visible one is
    const ask = await h.call('guest', 'POST', '/v1/asks', { session: 'work', question: 'secret?', dedupe_key: 'd1', options: ['a'], blocking: true }, guest.headers)
    assert.equal(ask.status, 200, JSON.stringify(ask.body))
    const ok = await h.call('pc', 'POST', '/v1/asks', { session: 'dev', question: 'visible?', dedupe_key: 'v1', options: ['a'] }, dev.headers)
    assert.equal(ok.status, 200, JSON.stringify(ok.body))
    const asks = await phone('GET', '/v1/chat/asks?session=mobile')
    assert.deepEqual(asks.body.asks.map(a => a.question), ['visible?'])
    assert.equal((await phone('GET', `/v1/chat/asks?session=mobile&ask=${ask.body.ask_id}`)).body.asks.some(a => a.ask_id === ask.body.ask_id), false, 'not even by id')
    assert.equal((await phone('GET', '/v1/chat/asks/count?session=mobile')).body.open, 1)
    // the hidden node still sees its own ask
    assert.equal((await h.call('guest', 'GET', `/v1/asks/get?session=work&ask_id=${ask.body.ask_id}`, undefined, guest.headers)).status, 200)

    // reports: kept, but not listed, counted, searched or readable by the phone
    const rep = await h.call('guest', 'POST', '/v1/reports', { session: 'work', title: 'Guest report', body: 'debug notes', project: '/guest' }, guest.headers)
    assert.equal(rep.status, 200, JSON.stringify(rep.body))
    const vis = await h.call('pc', 'POST', '/v1/reports', { session: 'dev', title: 'My report', body: 'debug notes', project: '/work/a' }, dev.headers)
    const list = await phone('GET', '/v1/chat/reports?session=mobile')
    assert.deepEqual(list.body.reports.map(r => r.title), ['My report'])
    assert.equal(list.body.counts.total, 1)
    assert.equal((await phone('GET', `/v1/chat/reports?session=mobile&report=${rep.body.report_id}`)).body.reports.length, 1, 'want= does not leak it')
    assert.equal((await phone('GET', `/v1/chat/reports/get?session=mobile&report_id=${rep.body.report_id}`)).status, 404)
    assert.equal((await phone('GET', `/v1/chat/reports/get?session=mobile&report_id=${vis.body.report_id}`)).status, 200)
    const rs = await phone('GET', '/v1/chat/search?session=mobile&q=debug')
    assert.deepEqual((rs.body.reports ?? []).map(r => r.title), ['My report'])
    // the poster can still edit its own report
    const upd = await h.call('guest', 'POST', '/v1/reports', { session: 'work', title: 'Guest report 2', body: 'debug notes', project: '/guest' }, guest.headers)
    assert.equal(upd.status, 200)
  } finally { await h.stop() }
})
