// E2E-1: auth bootstrap at the API level (enrollment code, passkey login, cookie, re-auth freshness, logout,
// the tailnet listener never serving a phone route) and E2E-2: the phone home list's "Needs attention" group
// fed by four registered sessions (an open blocking ask, a waiting activity status, a blocked task, and one
// quiet session that must stay out of the group).
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { startE2E, until, closeBrowser } from './harness.js'
import { createAuthenticator } from '../software-authenticator.js'

const HOST = 'phone.test'
const ORIGIN = `https://${HOST}`

// the rows of the home list's "Needs attention" group (hub/chat.js renderList: an <h2> "Needs attention n", then rows until the
// next <h2>); null when the group is absent. Returns { heading, rows: [{ peer, chips }] }
async function attentionRows(page) {
  return page.evaluate(() => {
    const h = [...document.querySelectorAll('h2')].find(x => /^Needs attention/.test(x.textContent || ''))
    if (!h) return null
    const out = []
    for (let el = h.nextElementSibling; el && el.tagName !== 'H2'; el = el.nextElementSibling) {
      const rows = el.matches('button.row[data-peer]') ? [el] : [...el.querySelectorAll('button.row[data-peer]')]
      for (const r of rows) out.push({ peer: r.getAttribute('data-peer'), chips: [...r.querySelectorAll('.chip.need')].map(c => c.textContent.trim()) })
    }
    return { heading: h.textContent.trim(), rows: out }
  })
}
const peersOf = g => (g?.rows ?? []).map(r => r.peer).sort()

after(closeBrowser)

test('E2E-1 auth bootstrap: enroll code, passkey login, cookie, re-auth freshness, logout, tailnet 404', async () => {
  const x = await startE2E({ clock: true })
  try {
    const rq = x.remote.request
    const auth = createAuthenticator()

    // (a) no passkey session: every phone route is a 401 before any handler; the login page still gets a challenge
    const anon = await rq('GET', '/v1/chat/threads?session=mobile')
    assert.equal(anon.status, 401)
    assert.equal(anon.json.error, 'login_required')
    const lo0 = await rq('POST', '/chat/login/options', { body: {} })
    assert.equal(lo0.status, 200)
    assert.ok(lo0.json.challenge_id && lo0.json.options.challenge)

    // (b) a new authenticator enrols with a code minted on the tailnet side, single use
    const minted = await x.hub.call('phone', 'POST', '/v1/remote/enroll-code', {})
    assert.equal(minted.status, 200, JSON.stringify(minted.body))
    const code = minted.body.code
    assert.ok(typeof code === 'string' && code.length > 0)
    const eo = await rq('POST', '/chat/enroll/options', { body: { code } })
    assert.equal(eo.status, 200, eo.text)
    const reg = auth.create({ challenge: eo.json.options.challenge, origin: ORIGIN, rpId: HOST })
    const ev = await rq('POST', '/chat/enroll/verify', { body: { code, challenge_id: eo.json.challenge_id, name: 'e2e passkey', response: reg.response } })
    assert.equal(ev.status, 200, ev.text)
    const reuse = await rq('POST', '/chat/enroll/options', { body: { code } })
    assert.equal(reuse.status, 403)
    assert.equal(reuse.json.error, 'bad_code')

    // an authenticator this hub never enrolled cannot sign in, and the refusal sets no cookie
    const stranger = createAuthenticator()
    const lo1 = await rq('POST', '/chat/login/options', { body: {} })
    const bad = stranger.get({ challenge: lo1.json.options.challenge, origin: ORIGIN, rpId: HOST })
    const lvBad = await rq('POST', '/chat/login/verify', { body: { challenge_id: lo1.json.challenge_id, response: { id: bad.id, ...bad.response } } })
    assert.equal(lvBad.status, 401)
    assert.equal(lvBad.json.error, 'login_failed')
    assert.equal(lvBad.headers['set-cookie'], undefined)

    // the enrolled one signs in; the cookie registers the chat session and opens the thread list
    const lo2 = await rq('POST', '/chat/login/options', { body: {} })
    const ok = auth.get({ challenge: lo2.json.options.challenge, origin: ORIGIN, rpId: HOST })
    const lv = await rq('POST', '/chat/login/verify', { body: { challenge_id: lo2.json.challenge_id, response: { id: ok.id, ...ok.response } } })
    assert.equal(lv.status, 200, lv.text)
    const cookie = [].concat(lv.headers['set-cookie'])[0].split(';')[0]
    assert.match(cookie, /=./)
    const reg2 = await rq('POST', '/v1/register', { cookie, body: { session: 'mobile-e2e', session_id: 'web-mobile-e2e', chat: true, poll_wait_s: 0 } })
    assert.equal(reg2.status, 200, reg2.text)
    assert.ok(reg2.json.token)
    const creds = { 'x-mesh-token': reg2.json.token, 'x-mesh-session-id': 'web-mobile-e2e' }
    const threads = await rq('GET', '/v1/chat/threads?session=mobile-e2e', { cookie, headers: creds })
    assert.equal(threads.status, 200, threads.text)
    assert.ok(Array.isArray(threads.json.threads))

    // (c) start / stop need a fresh assertion: the login's assertion ages out (injected hub clock)
    x.advance(6 * 60_000)
    const startBody = { node: 'pc', dir: '/tmp/e2e-project' }
    const stale = await rq('POST', '/v1/agentd/start', { cookie, body: startBody })
    assert.equal(stale.status, 403)
    assert.equal(stale.json.error, 'fresh_assertion_required')
    // /chat/reauth is a new assertion for the same session (options, then verify)
    const ro = await rq('POST', '/chat/reauth', { cookie, body: {} })
    assert.equal(ro.status, 200, ro.text)
    const re = auth.get({ challenge: ro.json.options.challenge, origin: ORIGIN, rpId: HOST })
    const rv = await rq('POST', '/chat/reauth', { cookie, body: { challenge_id: ro.json.challenge_id, response: { id: re.id, ...re.response } } })
    assert.equal(rv.status, 200, rv.text)
    const fresh = await rq('POST', '/v1/agentd/start', { cookie, body: startBody })
    assert.notEqual(fresh.status, 403, 'a fresh assertion passes the freshness gate')
    assert.equal(fresh.status, 503)                           // no agentd is connected
    assert.equal(fresh.json.error, 'agentd_offline')

    // (d) logout: the old cookie is dead
    const out = await rq('POST', '/chat/logout', { cookie, body: {} })
    assert.equal(out.status, 200, out.text)
    const gone = await rq('GET', '/v1/chat/threads?session=mobile-e2e', { cookie, headers: creds })
    assert.equal(gone.status, 401)
    assert.equal(gone.json.error, 'login_required')

    // the tailnet listener serves no phone routes, even for the phone node
    for (const p of ['/v1/chat/threads?session=mobile', '/chat']) {
      const r = await fetch(x.hub.url + p, { headers: { 'x-test-node': 'phone' } })      // not h.call(): that routes /v1/chat/* to the passkey origin
      assert.equal(r.status, 404, `GET ${p} must not exist on the tailnet listener`)
    }
  } finally { await x.stop() }
})

test('E2E-2 needs attention: dev (ask), web2 (waiting), api (blocked task); quiet stays out (API and browser)', async () => {
  const x = await startE2E({ phoneSession: 'mobile-api' })
  try {
    const dev = await x.session('dev')
    const api = await x.session('api')
    await x.session('quiet')
    const web2 = await x.rawSession('web2')

    const ask = await dev.ok('ask_post', { question: 'Ship the E2E build?', options: ['yes', 'no'], blocking: true, dedupe_key: 'e2e-2-ship' })
    assert.equal(ask.status, 'open')
    await api.ok('task_add', { title: 'blocked on the owner', status: 'blocked' })
    const act = await web2.call('POST', '/v1/activity', { session: 'web2', events: [], status: 'waiting' })
    assert.equal(act.status, 200, JSON.stringify(act.body))

    // API: one source per kind of "needs you"
    const sessions = await x.phone.get('/v1/chat/sessions')
    assert.equal(sessions.status, 200)
    assert.equal(sessions.body.sessions['pc/web2'].status, 'waiting')
    assert.equal(sessions.body.sessions['pc/api'].tasks_blocked, 1)
    assert.equal(sessions.body.sessions['pc/quiet']?.status, undefined)
    const asks = await x.phone.get('/v1/chat/asks')
    assert.equal(asks.status, 200)
    const open = asks.body.asks.find(a => a.ask_id === ask.ask_id)
    assert.ok(open, 'the dev ask is listed')
    assert.equal(open.status, 'open')
    assert.equal(open.from, 'pc/dev')
    assert.equal(open.group, 'blocking')
    assert.deepEqual(open.options, ['yes', 'no'])
    // a message makes a thread, and the thread list shows the peer
    const sent = await x.phone.post('/v1/send', { to: 'pc/quiet', text: 'ping', from_session: 'mobile-api' })
    assert.equal(sent.status, 200, JSON.stringify(sent.body))
    const threads = await x.phone.get('/v1/chat/threads')
    assert.ok(threads.body.threads.some(t => t.peer === 'pc/quiet'), JSON.stringify(threads.body))

    // browser: the group lists dev / web2 / api with their chips, never quiet
    const page = await x.openPage()
    const g = await until(async () => { const v = await attentionRows(page); return peersOf(v).length >= 3 ? v : null }, 'the Needs attention group to list dev, web2 and api', 15000, 150)
      .catch(async e => { throw new Error(`${e.message}; page: ${(await page.evaluate(() => document.body.innerText)).slice(0, 600)}`) })
    assert.equal(g.heading, 'Needs attention 3')
    assert.deepEqual(peersOf(g), ['pc/api', 'pc/dev', 'pc/web2'])
    const chips = Object.fromEntries(g.rows.map(r => [r.peer, r.chips]))
    assert.deepEqual(chips['pc/dev'], ['1 ask'])
    assert.deepEqual(chips['pc/web2'], ['needs you'])
    assert.deepEqual(chips['pc/api'], ['1 blocked'])
    assert.equal(g.rows[0].peer, 'pc/dev', 'a blocking ask sorts first')

    // answering dev's ask takes dev out of the group on the next refresh
    const ans = await x.phone.post('/v1/chat/asks/answer', { ask_id: ask.ask_id, option: 0 })
    assert.equal(ans.status, 200, JSON.stringify(ans.body))
    await until(async () => !peersOf(await attentionRows(page)).includes('pc/dev'), 'dev to leave the Needs attention group', 15000, 150)
    assert.deepEqual(peersOf(await attentionRows(page)), ['pc/api', 'pc/web2'])
    assert.deepEqual(page.errors, [])
  } finally { await x.stop() }
})
