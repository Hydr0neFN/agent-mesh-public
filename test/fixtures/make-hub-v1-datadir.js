// Generates the golden v1 hub data dir (test/fixtures/hub-v1-datadir/) with the hub exactly as it was BEFORE the
// Identity B1 change (commit 137f2d9). Run ONCE, on that commit, before any B1 implementation change:
//   node test/fixtures/make-hub-v1-datadir.js
// The output is committed byte for byte and never regenerated (the migration and rollback tests depend on it being
// what the OLD hub wrote). The script refuses to overwrite an existing output dir.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startHub } from '../helpers.js'

const OUT = process.argv[2] ? path.resolve(process.argv[2]) : path.join(path.dirname(fileURLToPath(import.meta.url)), 'hub-v1-datadir')
const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' }, mac: { trust: 'auto' } }
const T0F = Date.parse('2026-10-20T10:00:00Z')

if (fs.existsSync(OUT)) { console.error(`refusing to regenerate: ${OUT} exists`); process.exit(1) }
fs.mkdirSync(OUT, { recursive: true })

let t = T0F
const step = () => { t += 1000 }
const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })
const h = await startHub({ nodes: NODES, dataDir: OUT, now: () => t, ttl_seconds: 88200 })
const must = (r, what) => { if (r.status !== 200) throw new Error(`${what}: ${r.status} ${JSON.stringify(r.body)}`); return r.body }
const call = async (...a) => { step(); return h.call(...a) }
const sessions = {}
try {
  const register = async (key, node, session, session_id, extra = {}) => {
    const b = must(await call(node, 'POST', '/v1/register', { session, session_id, ...extra }), `register ${key}`)
    sessions[key] = { session_id, token: b.token, node, session, headers: hdr({ token: b.token, session_id }) }
  }
  await register('dev', 'pc', 'dev', 'sid-dev-1')
  await register('ops', 'pc', 'ops', 'sid-ops-1')
  await register('src', 'mac', 'src', 'sid-src-1')
  await register('mobile', 'phone', 'mobile', 'web-phone', { chat: true, poll_wait_s: 0 })

  const msgs = {}
  const send = async (key, from, to, text) => {
    const s = sessions[from]
    msgs[key] = must(await call(s.node, 'POST', '/v1/send', { to, text, from_session: s.session }, s.headers), `send ${key}`).msg_id
  }
  const pointers = async name => must(await call('pc', 'GET', `/v1/pointers?session=${name}&wait=0`, undefined, sessions[name].headers), 'pointers').pointers
  await send('m1', 'src', 'pc/dev', 'm1 queued for dev')
  await send('m2', 'src', 'pc/dev', 'm2 notified for dev')
  const ptr2 = (await pointers('dev')).find(p => p.msg_id === msgs.m2)
  if (!ptr2) throw new Error('no pointer for m2')
  must(await call('pc', 'POST', '/v1/pointers/ack', { session: 'dev', msg_id: msgs.m2, kind: 'message', ok: true }, sessions.dev.headers), 'ack m2')
  await send('m3', 'src', 'pc/dev', 'm3 read by dev')
  must(await call('pc', 'POST', '/v1/read', { session: 'dev', msg_id: msgs.m3 }, sessions.dev.headers), 'read m3')
  await send('m4', 'src', 'pc/ops', 'm4 queued for ops')
  await send('m5', 'mobile', 'pc/dev', 'm5 from the phone')

  const asks = {}
  const post = async (key, name, n) => {
    asks[key] = must(await call('pc', 'POST', '/v1/asks', { session: name, question: `question ${key}?`, dedupe_key: key, options: ['x', 'y'], project: '/work/a' }, sessions[name].headers), `ask ${key}`).ask_id
  }
  const answer = async key => must(await call('phone', 'POST', '/v1/chat/asks/answer', { session: 'mobile', ask_id: asks[key], option: 0 }, sessions.mobile.headers), `answer ${key}`)
  await post('a1', 'dev')
  await post('a2', 'dev'); await answer('a2')
  await post('a3', 'dev'); await answer('a3')
  must(await call('pc', 'POST', '/v1/asks/consume', { session: 'dev', ask_id: asks.a3 }, sessions.dev.headers), 'consume a3')
  await post('a4', 'ops')
  must(await call('pc', 'POST', '/v1/asks/withdraw', { session: 'ops', ask_id: asks.a4 }, sessions.ops.headers), 'withdraw a4')

  await h.stop()

  const lines = f => { const p = path.join(OUT, f); return fs.existsSync(p) ? fs.readFileSync(p, 'utf8').split('\n').filter(Boolean) : [] }
  // distinct ids of the creating records: op 'msg' -> msg.id, op 'ask' -> ask.ask_id (later 'set' / 'del' ops patch them)
  const created = (f, op, pick) => new Set(lines(f).flatMap(l => { try { const o = JSON.parse(l); return o.op === op ? [pick(o)] : [] } catch { return [] } })).size
  const sj = JSON.parse(fs.readFileSync(path.join(OUT, 'sessions.json'), 'utf8'))
  const counts = {
    sessions: Array.isArray(sj) ? sj.length : Array.isArray(sj.sessions) ? sj.sessions.length : Object.keys(sj.sessions ?? sj).length,
    messages: created('messages.jsonl', 'msg', o => o.msg.id),
    asks: created('asks.jsonl', 'ask', o => o.ask.ask_id),
    chat: lines('chat.jsonl').length,
  }
  const manifest = {
    T0F,
    sessions: Object.fromEntries(Object.entries(sessions).map(([k, s]) => [k, { session_id: s.session_id, token: s.token }])),
    msgs, asks, counts,
  }
  fs.writeFileSync(path.join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
  console.log(JSON.stringify(manifest, null, 2))
} catch (e) {
  await h.stop().catch(() => {})
  throw e
}
