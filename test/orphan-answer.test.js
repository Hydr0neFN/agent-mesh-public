// Orphan answers: the owner picks a live session of the same node + project when the asking session has ended.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import path from 'node:path'
import fs from 'node:fs'
import { startHub, tmpDir } from './helpers.js'
import { createAskStore, parseAsk, AskError } from '../hub/asks.js'
import { orphanPush } from '../hub/notify.js'
import { decryptPayload } from '../hub/push.js'

const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'auto' } }
const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })

const fields = (o = {}) => parseAsk({ question: 'Which branch?', dedupe_key: 'k1', options: ['main', 'next'], project: '/work/a', ...o })
const who = (session, epoch = `sid-${session}`) => ({ node: 'pc', session, epoch })
const code = fn => { try { fn() } catch (e) { return e instanceof AskError ? `${e.status} ${e.code}` : `other ${e.message}` } return 'no error' }

async function reg(h, node, session, extra = {}) {
  const r = await h.call(node, 'POST', '/v1/register', { session, session_id: `sid-${node}-${session}`, ...extra })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return { ...r.body, headers: hdr(r.body) }
}
async function setup(opts = {}) {
  const h = await startHub({ nodes: NODES, ...opts, config: { asks_orphan_grace_s: 0, ...(opts.config ?? {}) } })
  const p = await reg(h, 'phone', 'mobile', { chat: true, poll_wait_s: 0 })
  const sessions = {}
  const add = async (name, project = '/work/a', node = 'pc') => (sessions[name] = await reg(h, node, name, project ? { project } : {}))
  const post = (name, body = {}) => h.call('pc', 'POST', '/v1/asks', { session: name, question: 'Which branch?', dedupe_key: 'k1', options: ['main', 'next'], project: '/work/a', ...body }, sessions[name].headers)
  const get = (name, id) => h.call('pc', 'GET', `/v1/asks/get?session=${name}&ask_id=${id}&project=%2Fwork%2Fa`, undefined, sessions[name].headers)
  const wait = (name, id) => h.call('pc', 'GET', `/v1/asks/wait?session=${name}&ask_id=${id}&timeout=2&project=%2Fwork%2Fa`, undefined, sessions[name].headers)
  const phoneList = () => h.call('phone', 'GET', '/v1/chat/asks?session=mobile', undefined, p.headers)
  const view = async id => (await h.call('phone', 'GET', `/v1/chat/asks?session=mobile&ask=${id}`, undefined, p.headers)).body.asks.find(a => a.ask_id === id)
  const answer = (id, body) => h.call('phone', 'POST', '/v1/chat/asks/answer', { session: 'mobile', ask_id: id, ...body }, p.headers)
  const deliver = (id, to) => h.call('phone', 'POST', '/v1/chat/asks/deliver', { session: 'mobile', ask_id: id, to }, p.headers)
  const unreg = (name, body = {}, node = 'pc') => h.call(node, 'POST', '/v1/unregister', { session: name, ...body }, sessions[name].headers)
  return { h, p, add, post, get, wait, phoneList, view, answer, deliver, unreg, sessions }
}
async function withHub(fn, opts) {
  const x = await setup(opts)
  try { await fn(x) } finally { await x.h.stop() }
}

const sleepMs = ms => new Promise(r => setTimeout(r, ms))
async function untilValue(fn, ms = 3000) {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) throw new Error('timeout')
    await sleepMs(20)
  }
}
const pointersOf = (x, name = 'live') => x.h.call('pc', 'GET', `/v1/pointers?session=${name}`, undefined, x.sessions[name].headers).then(r => r.body.pointers)
const messageText = async (x, ptr, name = 'live') => (await x.h.call('pc', 'POST', '/v1/read', { session: name, msg_id: ptr.msg_id }, x.sessions[name].headers)).body.message.text

test('hub: ended run holds orphan answer with orphan_wait.targets (no auto pointer), deliver sends pick text and reading consumes', async () => {
  await withHub(async x => {
    await x.add('keep', '/work/a')
    const plainId = (await x.post('keep', { dedupe_key: 'plain' })).body.ask_id
    assert.equal((await x.answer(plainId, { option: 0 })).status, 200)
    const keepPtrs = await untilValue(async () => {
      const p = await pointersOf(x, 'keep')
      return p.length ? p : null
    })
    await messageText(x, keepPtrs[0], 'keep')

    await x.add('run', '/work/a')
    await x.add('live', '/work/a')
    await x.add('other', '/work/b')
    const id = (await x.post('run')).body.ask_id
    assert.equal((await x.unreg('run')).status, 200)
    const ans = await x.answer(id, { option: 0 })
    assert.equal(ans.status, 200)

    // No automatic delivery to peer: held for owner pick
    await sleepMs(80)
    assert.deepEqual(await pointersOf(x, 'live'), [])
    assert.deepEqual(await pointersOf(x, 'other'), [])

    const listRes = await x.phoneList()
    assert.equal(listRes.body.counts.orphan, 1)
    assert.equal(listRes.body.counts.badge, 1)
    const answeredIds = listRes.body.asks.filter(a => a.group === 'answered').map(a => a.ask_id)
    assert.equal(answeredIds[0], id, 'waiting orphans sort first inside answered')

    const v = await x.view(id)
    assert.ok(v.orphan_wait, 'phoneAsk includes orphan_wait while held')
    assert.equal(v.orphan_wait.project, '/work/a')
    assert.deepEqual(new Set(v.orphan_wait.targets.map(t => t.key)), new Set(['pc/live', 'pc/keep']))

    const liveProj = await x.h.call('pc', 'GET', '/v1/asks?session=live&scope=project&project=%2Fwork%2Fa', undefined, x.sessions.live.headers)
    assert.equal(liveProj.status, 200)
    const listed = liveProj.body.asks.find(a => a.ask_id === id)
    assert.ok(listed, 'orphan ask is listed under scope=project')
    assert.equal(listed.orphan, true)

    const liveSess = await x.h.call('pc', 'GET', '/v1/asks?session=live&scope=session', undefined, x.sessions.live.headers)
    assert.equal(liveSess.body.asks.some(a => a.ask_id === id), false)

    const otherProj = await x.h.call('pc', 'GET', '/v1/asks?session=other&scope=project&project=%2Fwork%2Fb', undefined, x.sessions.other.headers)
    assert.equal(otherProj.body.asks.some(a => a.ask_id === id), false)

    // Owner picks pc/live
    const del = await x.deliver(id, 'pc/live')
    assert.equal(del.status, 200, JSON.stringify(del.body))
    assert.equal(del.body.ask.orphan_wait, undefined)
    assert.equal(del.body.ask.orphan_to, 'pc/live')
    assert.equal(del.body.counts.orphan, undefined)
    assert.equal(del.body.counts.badge, 0)

    const ptrs = await untilValue(async () => {
      const p = await pointersOf(x, 'live')
      return p.length ? p : null
    })
    assert.equal(ptrs.length, 1)
    assert.deepEqual(await pointersOf(x, 'other'), [])

    const text = await messageText(x, ptrs[0], 'live')
    assert.ok(text.startsWith(`Answer from the owner's phone to ask ${id} of the ended session pc/run (project "/work/a"). That session cannot read it any more, so the owner picked you, a live session of the same machine and project, to receive it: The owner picked A (main)`), text)
    assert.ok(text.includes(`The asker's question was: "Which branch?"`), text)
    assert.ok(text.includes(`The owner chose this session for it: act on it if the work belongs to this project; else tell the owner in your next reply. ask_get ${id} shows the full ask.`), text)
    assert.equal(text.includes('Your question was'), false, text)
    assert.equal(text.includes('to your ask'), false, text)

    const afterRead = await x.view(id)
    assert.equal(afterRead.status, 'consumed')
    assert.equal(afterRead.orphan_to, 'pc/live')
  })
})

test('hub: deliver errors on not_found, not_waiting (asker alive), and bad_target (other project, offline, other node, unknown key)', async () => {
  await withHub(async x => {
    await x.add('alive', '/work/a')
    await x.add('run', '/work/a')
    await x.add('live', '/work/a')
    await x.add('off', '/work/a')
    await x.add('other', '/work/b')
    await x.add('macsess', '/work/a', 'mac')

    assert.equal((await x.deliver('ask_000000000000', 'pc/live')).status, 404)

    const aliveId = (await x.post('alive', { dedupe_key: 'alive1' })).body.ask_id
    assert.equal((await x.answer(aliveId, { option: 0 })).status, 200)
    const nw = await x.deliver(aliveId, 'pc/live')
    assert.equal(nw.status, 409)
    assert.equal(nw.body.error, 'not_waiting')
    assert.equal(nw.body.ask.ask_id, aliveId)
    assert.equal(nw.body.ask.orphan_wait, undefined)
    assert.equal(nw.body.counts.answered, 1)

    const id = (await x.post('run', { dedupe_key: 'orph1' })).body.ask_id
    assert.equal((await x.unreg('run')).status, 200)
    assert.equal((await x.unreg('off')).status, 200)
    assert.equal((await x.answer(id, { option: 0 })).status, 200)

    for (const bad of ['pc/other', 'pc/off', 'pc/run', 'mac/macsess', 'pc/nope', '']) {
      const r = await x.deliver(id, bad)
      assert.equal(r.status, 409, `expected 409 for target ${bad}, got ${r.status}`)
      assert.equal(r.body.error, 'bad_target')
      assert.equal(r.body.ask.ask_id, id)
      assert.ok(r.body.ask.orphan_wait.targets.some(t => t.key === 'pc/live'))
      assert.equal(r.body.counts.orphan, 1)
    }
  })
})

test('hub: deliver returns 503 not_sent and keeps orphan_wait when the target queue is full', async () => {
  await withHub(async x => {
    await x.add('run', '/work/a')
    await x.add('live', '/work/a')
    const id = (await x.post('run')).body.ask_id
    assert.equal((await x.unreg('run')).status, 200)
    assert.equal((await x.answer(id, { option: 0 })).status, 200)

    for (let i = 0; i < 500; i += 25) {
      const rs = await Promise.all(Array.from({ length: 25 }, () => x.h.call('pc', 'POST', '/v1/send', { to: 'pc/live', text: 'fill' })))
      for (const r of rs) assert.equal(r.status, 200)
    }

    const del = await x.deliver(id, 'pc/live')
    assert.equal(del.status, 503)
    assert.equal(del.body.error, 'not_sent')
    assert.equal(del.body.message, 'the answer could not be queued')
    const v = await x.view(id)
    assert.ok(v.orphan_wait, 'ask remains waiting when deliver could not queue')
    assert.equal(v.orphan_to, undefined)
  })
})

test('hub: orphan answer has empty targets when no matching session is online, lists session when one registers, and waits for pick', async () => {
  await withHub(async x => {
    await x.add('run', '/work/a')
    await x.add('other', '/work/b')
    const id = (await x.post('run')).body.ask_id
    assert.equal((await x.unreg('run')).status, 200)
    assert.equal((await x.answer(id, { option: 1 })).status, 200)

    const v1 = await x.view(id)
    assert.ok(v1.orphan_wait)
    assert.deepEqual(v1.orphan_wait.targets, [])
    assert.deepEqual(await pointersOf(x, 'other'), [])

    await x.add('late', '/work/a')
    await sleepMs(80)
    assert.deepEqual(await pointersOf(x, 'late'), [], 'register does not auto-deliver')

    const v2 = await x.view(id)
    assert.ok(v2.orphan_wait)
    assert.deepEqual(v2.orphan_wait.targets.map(t => t.key), ['pc/late'])

    const del = await x.deliver(id, 'pc/late')
    assert.equal(del.status, 200)
    const ptrs = await untilValue(async () => {
      const p = await pointersOf(x, 'late')
      return p.length ? p : null
    })
    const text = await messageText(x, ptrs[0], 'late')
    assert.ok(text.startsWith(`Answer from the owner's phone to ask ${id} of the ended session pc/run (project "/work/a")`), text)
  })
})

test('hub: orphan grace period holds off orphan_wait even across sweep', async () => {
  await withHub(async x => {
    await x.add('run', '/work/a')
    await x.add('live', '/work/a')
    const id = (await x.post('run')).body.ask_id
    assert.equal((await x.unreg('run')).status, 200)
    assert.equal((await x.answer(id, { option: 0 })).status, 200)

    await sleepMs(100)
    assert.equal((await x.view(id)).orphan_wait, undefined)
    x.h.hub.sweep()
    assert.equal((await x.view(id)).orphan_wait, undefined)
    assert.deepEqual(await pointersOf(x, 'live'), [])
  }, { config: { asks_orphan_grace_s: 3600 } })
})

test('hub: running lease delivers to the asking session, not held as orphan', async () => {
  await withHub(async x => {
    await x.add('run', '/work/a')
    await x.add('live', '/work/a')
    const id = (await x.post('run')).body.ask_id
    assert.equal((await x.answer(id, { option: 0 })).status, 200)
    assert.equal((await x.view(id)).orphan_wait, undefined)

    const ptrs = await untilValue(async () => {
      const p = await pointersOf(x, 'run')
      return p.length ? p : null
    })
    assert.equal(ptrs.length, 1)
    assert.deepEqual(await pointersOf(x, 'live'), [])
    const text = await messageText(x, ptrs[0], 'run')
    assert.ok(text.startsWith(`Answer from the owner's phone to your ask ${id}:`), text)
  })
})

test('hub: consume accepts peer of same node+project for orphan answer and rejects other node or project with 404', async () => {
  await withHub(async x => {
    await x.add('run', '/work/a')
    await x.add('live', '/work/a')
    await x.add('other', '/work/b')
    await x.add('macsess', '/work/a', 'mac')
    const id1 = (await x.post('run', { dedupe_key: 'c1' })).body.ask_id
    assert.equal((await x.unreg('run')).status, 200)
    assert.equal((await x.answer(id1, { option: 0 })).status, 200)

    const ok = await x.h.call('pc', 'POST', '/v1/asks/consume', { session: 'live', ask_id: id1 }, x.sessions.live.headers)
    assert.equal(ok.status, 200, JSON.stringify(ok.body))
    assert.equal(ok.body.status, 'consumed')

    await x.add('run2', '/work/a')
    const id2 = (await x.post('run2', { dedupe_key: 'c2' })).body.ask_id
    assert.equal((await x.unreg('run2')).status, 200)
    assert.equal((await x.answer(id2, { option: 0 })).status, 200)

    const deniedProj = await x.h.call('pc', 'POST', '/v1/asks/consume', { session: 'other', ask_id: id2 }, x.sessions.other.headers)
    assert.equal(deniedProj.status, 404)
    const deniedNode = await x.h.call('mac', 'POST', '/v1/asks/consume', { session: 'macsess', ask_id: id2 }, x.sessions.macsess.headers)
    assert.equal(deniedNode.status, 404)
  })
})

test('hub: a changed answer after a pick reaches the picked session automatically (not held again)', async () => {
  await withHub(async x => {
    await x.add('run', '/work/a')
    await x.add('live', '/work/a')
    const id = (await x.post('run')).body.ask_id
    assert.equal((await x.unreg('run')).status, 200)
    assert.equal((await x.answer(id, { option: 0 })).status, 200)
    assert.equal((await x.deliver(id, 'pc/live')).status, 200)
    await untilValue(async () => (await pointersOf(x, 'live')).length === 1)

    const re = await x.h.call('phone', 'POST', '/v1/chat/asks/reanswer', { session: 'mobile', ask_id: id, option: 1 }, x.p.headers)
    assert.equal(re.status, 200, JSON.stringify(re.body))
    assert.equal(re.body.ask.orphan_wait, undefined)
    assert.equal(re.body.ask.orphan_to, 'pc/live')
    const ptrs = await untilValue(async () => {
      const p = await pointersOf(x, 'live')
      return p.length === 1 ? p : null
    })
    const text = await messageText(x, ptrs[0], 'live')
    assert.ok(text.includes('The owner picked B (next)'), text)
    assert.ok(text.includes('CHANGED'), text)
    x.h.hub.sweep()
    assert.equal((await x.view(id)).status, 'consumed')
  })
})

test('hub: no cap on owner picks (4th pick works when previous picked sessions end)', async () => {
  await withHub(async x => {
    await x.add('run', '/work/a')
    const id = (await x.post('run')).body.ask_id
    assert.equal((await x.unreg('run')).status, 200)
    assert.equal((await x.answer(id, { option: 0 })).status, 200)

    let lastPtrs = null
    for (let i = 1; i <= 4; i++) {
      const name = `s${i}`
      await x.add(name, '/work/a')
      x.h.hub.sweep()
      const v = await x.view(id)
      assert.ok(v.orphan_wait, `pick ${i}: ask is waiting`)
      assert.ok(v.orphan_wait.targets.some(t => t.key === `pc/${name}`))
      const del = await x.deliver(id, `pc/${name}`)
      assert.equal(del.status, 200, `pick ${i} succeeded`)
      lastPtrs = await untilValue(async () => {
        const p = await pointersOf(x, name)
        return p.length ? p : null
      })
      if (i < 4) assert.equal((await x.unreg(name)).status, 200)
    }
    const text = await messageText(x, lastPtrs[0], 's4')
    assert.ok(text.includes('The owner picked A (main)'), text)
    assert.equal((await x.view(id)).status, 'consumed')
  })
})

test('hub: push once per hold with orphanPush text, not repeated across sweeps', async () => {
  assert.deepEqual(orphanPush({ name: 'run-12345678', about: 'step 1', question: 'Which branch?', askId: 'ask_1' }), {
    title: 'Session ended: pick a session: step 1',
    body: 'run',
    tag: 'ask:ask_1',
    url: '/chat#/asks/ask_1',
  })

  const pushed = []
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys()
  const keys = { priv: ecdh.getPrivateKey(), p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') }
  await withHub(async x => {
    const sub = await x.h.call('phone', 'POST', '/v1/chat/push/subscribe', {
      session: 'mobile',
      subscription: { endpoint: 'http://127.0.0.1:9/push/one', keys: { p256dh: keys.p256dh, auth: keys.auth } },
    }, x.p.headers)
    assert.equal(sub.status, 200)

    await x.add('run', '/work/a')
    const id = (await x.post('run', { about: 'step 1' })).body.ask_id
    assert.equal((await x.unreg('run')).status, 200)
    assert.equal((await x.answer(id, { option: 0 })).status, 200)

    await untilValue(() => pushed.length === 1)
    const msg = JSON.parse(decryptPayload(pushed[0], keys.priv, keys.p256dh, keys.auth).toString())
    assert.equal(msg.title, 'Session ended: pick a session: step 1')
    assert.equal(msg.body, 'run')
    assert.equal(msg.tag, `ask:${id}`)
    assert.equal(msg.url, `/chat#/asks/${id}`)
    assert.equal(msg.badge, 1)

    x.h.hub.sweep()
    await sleepMs(60)
    assert.equal(pushed.length, 1, 'push is sent only once per hold')
  }, {
    hubOptions: {
      pushOptions: {
        allowInsecure: true,
        fetchImpl: async (_url, init) => { pushed.push(Buffer.from(init.body)); return new Response('', { status: 201 }) },
      },
    },
  })
})

test('hub: a same-name successor of the ended asker gets the answer; not held for pick', async () => {
  await withHub(async x => {
    await x.add('run', '/work/a')
    await x.add('live', '/work/a')
    const id = (await x.post('run')).body.ask_id
    assert.equal((await x.unreg('run')).status, 200)
    x.sessions.run = await reg(x.h, 'pc', 'run', { project: '/work/a', session_id: 'sid-pc-run-2' })
    assert.equal((await x.answer(id, { option: 0 })).status, 200)
    const ptrs = await untilValue(async () => {
      const p = await pointersOf(x, 'run')
      return p.length ? p : null
    })
    assert.equal(ptrs.length, 1)
    x.h.hub.sweep()
    await sleepMs(100)
    assert.equal((await x.view(id)).orphan_wait, undefined)
    assert.deepEqual(await pointersOf(x, 'live'), [])
    const text = await messageText(x, ptrs[0], 'run')
    assert.ok(text.startsWith(`Answer from the owner's phone to your ask ${id}:`), text)
  })
})

test('hub: signed ask is excluded from orphan hold and pick', async () => {
  await withHub(async x => {
    await x.add('run', '/work/a')
    await x.add('live', '/work/a')
    const id = (await x.post('run', {
      signed: { scope: 'deploy', target: { project: '/work/a', sha: 'a'.repeat(40) }, details: 'deploy test', approve: 0, reject: 1 },
    })).body.ask_id
    assert.equal((await x.unreg('run')).status, 200)
    assert.equal((await x.answer(id, { option: 1 })).status, 200)
    x.h.hub.sweep()
    assert.equal((await x.view(id)).orphan_wait, undefined)
    assert.equal((await x.deliver(id, 'pc/live')).status, 409)
  })
})

test('hub: no hold while the agentd fast path is still delivering the answer', async () => {
  await withHub(async x => {
    const agentd = await reg(x.h, 'pc', 'agentd')
    assert.equal((await x.h.call('pc', 'GET', '/v1/control/poll?session=agentd&wait=0', undefined, agentd.headers)).status, 200)
    await x.add('run', '/work/a')
    await x.add('live', '/work/a')
    const id = (await x.post('run')).body.ask_id
    assert.equal((await x.unreg('run')).status, 200)
    assert.equal((await x.answer(id, { option: 0 })).status, 200)
    await sleepMs(100)
    x.h.hub.sweep()
    await x.add('late', '/work/a')
    await sleepMs(200)
    assert.equal((await x.view(id)).orphan_wait, undefined)
    assert.deepEqual(await pointersOf(x, 'live'), [])
    assert.deepEqual(await pointersOf(x, 'late'), [])
    const listed = await x.h.call('pc', 'GET', '/v1/asks?session=live&scope=project&project=%2Fwork%2Fa', undefined, x.sessions.live.headers)
    assert.equal(listed.body.asks.some(a => a.ask_id === id), false, 'not an orphan while the agentd delivers it')
  })
})

test('store: attachOrphanMsg, consumeOrphan, markOrphanHeld and persistence across asks.jsonl reload', () => {
  const file = path.join(tmpDir(), 'asks.jsonl')
  const clock = { t: 1_800_000_000_000 }
  const mk = () => createAskStore({ file, now: () => clock.t })
  const s1 = mk()
  const a1 = s1.post(who('run'), fields({ dedupe_key: 'o1' })).ask
  const a2 = s1.post(who('run'), fields({ dedupe_key: 'o2' })).ask
  assert.equal(code(() => s1.consumeOrphan(a1.ask_id, 'pc/live')), '409 not_answered')

  s1.answer(a1.ask_id, { answer: 'main', index: 0, picked: true })
  s1.answer(a2.ask_id, { answer: 'next', index: 1, picked: true })

  s1.markOrphanHeld(a1, clock.t)
  const heldAt = a1.orphan_held_at
  assert.equal(heldAt, clock.t)
  clock.t += 5000
  s1.markOrphanHeld(a1, clock.t)
  assert.equal(a1.orphan_held_at, heldAt, 'markOrphanHeld is idempotent')

  s1.attachOrphanMsg(a2, 'm1', { from_session: 'run', from_conv: null, to: 'pc/live', to_conv: 'c2', at: clock.t, old_msg_id: null })
  assert.equal(a2.delivered_via, 'orphan')
  assert.equal(a2.orphan.count, 1)
  s1.attachOrphanMsg(a2, 'm2', { from_session: 'run', from_conv: null, to: 'pc/live2', to_conv: 'c3', at: clock.t + 1, old_msg_id: 'm1' })
  assert.equal(a2.orphan.count, 2)

  s1.consumeOrphan(a2.ask_id, 'pc/live2')
  assert.equal(a2.status, 'consumed')
  assert.equal(a2.consumed_by, 'pc/live2')

  const s2 = mk()
  assert.equal(s2.get(a1.ask_id).orphan_held_at, heldAt)
  assert.equal(s2.get(a2.ask_id).delivered_via, 'orphan')
  assert.equal(s2.get(a2.ask_id).orphan.count, 2)
  assert.equal(s2.get(a2.ask_id).status, 'consumed')
  assert.equal(s2.get(a2.ask_id).consumed_by, 'pc/live2')
  assert.ok(fs.existsSync(file))
})
