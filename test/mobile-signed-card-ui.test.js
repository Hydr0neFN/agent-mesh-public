// A signed ask on the phone (spec approve-in-card section 7): the card holds the question, the option buttons and ONE folded
// "Details" section (plain summary first, then the diff). The digest is precomputed at render, the Approve option stays disabled until it
// matches the hub's challenge, and the tap calls navigator.credentials.get synchronously inside the click. The page script runs against
// a DOM shim, a scripted fake hub and a fake navigator.credentials; nothing here talks to a real hub or a real authenticator.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import crypto from 'node:crypto'
import { chatAppJs } from '../hub/chat.js'
import { challengeFor } from '../hub/configapproval.js'

const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until(fn, what = 'condition', ms = 3000) {
  const end = Date.now() + ms
  for (;;) {
    let v
    try { v = fn() } catch { v = false }
    if (v) return v
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`)
    await sleep(10)
  }
}

class El {
  constructor(id) { Object.assign(this, { id, innerHTML: '', textContent: '', className: '', hidden: false, value: '', disabled: false, title: '', style: {}, scrollTop: 0, scrollHeight: 0, clientHeight: 0, listeners: {} }) }
  addEventListener(t, f) { (this.listeners[t] ??= []).push(f) }
  fire(t, ev = {}) { for (const f of this.listeners[t] ?? []) f({ preventDefault() {}, ...ev }); return ev }
  focus() {}
  click() { this.fire('click') }
}
const tap = (attr, value) => ({ target: { closest: sel => (sel === `[${attr}]` ? { getAttribute: () => value } : null) } })
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function clock() {
  let id = 0
  const timers = []
  return {
    timers,
    set: (fn, ms) => { const t = { id: ++id, fn, src: String(fn), ms, cleared: false, ran: false }; timers.push(t); return t.id },
    clear: n => { const t = timers.find(x => x.id === n); if (t) t.cleared = true },
    fire: sub => {
      const t = timers.filter(x => x.src.includes(sub) && !x.cleared && !x.ran).pop()
      assert.ok(t, `a pending timer matching ${sub}`)
      t.ran = true; t.fn()
    },
    has: sub => timers.some(x => x.src.includes(sub) && !x.cleared && !x.ran),
  }
}

function openPage({ routes, ctxExtra = {} }) {
  const ids = ['view', 'input', 'composer', 'back', 'title', 'conn', 'toast', 'send', 'staged', 'camera', 'attach', 'photo', 'pick', 'bell', 'scope', 'logout', 'ptr', 'filter', 'agentchips']
  const els = Object.fromEntries(ids.map(id => [id, new El(id)]))
  els.composer.hidden = true
  els.agentchips.hidden = true
  const win = new El('window')
  win.matchMedia = () => ({ matches: false })
  const location = {}
  let hash = '#/asks'
  Object.defineProperty(location, 'hash', { get: () => hash, set: v => { hash = v.startsWith('#') || v === '' ? v : '#' + v; win.fire('hashchange') } })
  const calls = []
  const store = {}
  const ctx = vm.createContext({
    document: { getElementById: id => els[id], title: 'Mesh chat', body: { appendChild() {}, removeChild() {} }, createElement: () => ({}) },
    window: win, location, console, innerHeight: 800, crypto: globalThis.crypto, atob: globalThis.atob, btoa: globalThis.btoa,
    localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v) } },
    AbortController, TextDecoder, TextEncoder, Blob, Uint8Array, DataView, Promise,
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
    setInterval: () => 1, setTimeout: () => 0, clearTimeout: () => {}, ...ctxExtra,
    fetch: async (p, init = {}) => {
      const [pathname, qs = ''] = p.split('?')
      const call = { method: init.method ?? 'GET', path: pathname, query: new URLSearchParams(qs), body: init.body ? JSON.parse(init.body) : undefined }
      calls.push(call)
      return (await routes(pathname, call)) ?? json(404, { error: 'not_found' })
    },
  })
  vm.runInContext(chatAppJs(), ctx)
  return { els, win, calls, ctx, run: c => vm.runInContext(c, ctx), text: () => els.view.innerHTML, toast: () => els.toast.textContent }
}
const posts = (page, path) => page.calls.filter(c => c.method === 'POST' && c.path === path)

const phoneAsk = (o = {}) => ({
  ask_id: 'ask_1', kind: 'ask', group: 'open', status: 'open', from: 'pc/dev', from_node: 'pc', from_session: 'dev', from_agent: null, from_role: 'main',
  project: '/work/a', question: 'Which branch?', options: [], allow_free_text: false, blocking: true, priority: 'high', context: [],
  answer: null, answered_by: null, answered_at: null, created_at: 1790000000000, expires_at: 1790086400000, ...o,
})
const countsOf = asks => {
  const c = { blocking: 0, open: 0, info: 0, answered: 0 }
  for (const a of asks) c[a.group] += 1
  return { ...c, badge: c.blocking + c.open }
}

// ---- a proposal and its challenge (non-ASCII on purpose: the phone and the hub must hash the same bytes) ----
const META = { id: 'cfg_abcd1234', tier: 2, summary: 'Hook für Größe: 日本語 ✓', created_at: 1790000000, files: ['settings.json'] }
const PATCH = [
  '--- a/settings.json', '+++ b/settings.json', '@@ -1,2 +1,3 @@', ' {', '+  "hook": "echo größe 日本語 ✓",', ' }', '',
].join('\n')
const CHALLENGE = challengeFor(PATCH, META)
const b64u = buf => Buffer.from(buf).toString('base64url')

// the section-2 digest for deploy / merge, written again here independently of the page
function refDigest(askId, s) {
  const t = s.target
  const f = ['MESH-SIGNED-ASK-V1', askId, s.scope, t.project, t.sha, s.scope === 'merge' ? t.branch : '', s.details ?? '', s.nonce]
  const h = crypto.createHash('sha256')
  for (const x of f) { const b = Buffer.from(x, 'utf8'), n = Buffer.alloc(4); n.writeUInt32BE(b.length); h.update(n); h.update(b) }
  return h.digest()
}

const cfgSigned = (o = {}) => ({ scope: 'config', target: META.id, approve: 0, reject: 1, nonce: 'a'.repeat(32), challenge: CHALLENGE, rp_id: 'hub.example', ...o })
const cfgAsk = (o = {}, sg = {}) => phoneAsk({ ask_id: 'ask_cfg', question: 'Config change (tier 2): ' + META.summary, options: ['Approve with passkey', 'Reject'], signed: cfgSigned(sg), signed_verified: false, ...o })
function depSigned(o = {}) {
  const s = { scope: 'deploy', target: { project: '/work/a', sha: 'abc1234def' }, details: 'Deploy 3 files\nservice restart: größe', approve: 0, reject: 1, nonce: 'b'.repeat(32), rp_id: 'hub.example', ...o }
  s.challenge = o.challenge ?? b64u(refDigest('ask_dep', s))
  return s
}
const depAsk = (o = {}, sg = {}) => phoneAsk({ ask_id: 'ask_dep', question: 'Deploy abc1234?', options: ['Approve with passkey', 'Reject'], signed: depSigned(sg), signed_verified: false, ...o })

// the fake hub; `s.proposal` answers GET /v1/config/get (null -> 404), `s.gate` can hold it back, `s.answerReply` scripts the answer route
function hubOf(state = {}) {
  const s = { asks: [], proposal: { id: META.id, status: 'pending', meta: META, patch: PATCH, expires_at: 1790000600, challenge: CHALLENGE }, gate: null, answerReply: null, ...state }
  s.counts = () => countsOf(s.asks)
  const routes = async (path, call) => {
    switch (path) {
      case '/v1/register': return json(200, { token: 't', node: 'phone' })
      case '/v1/peers': return json(200, { you: { node: 'phone' }, peers: [] })
      case '/v1/chat/threads': return json(200, { threads: [] })
      case '/v1/chat/sessions': return json(200, { sessions: {} })
      case '/v1/agentd/machines': return json(200, { machines: [] })
      case '/v1/agentd/sessions': return json(200, { ok: true, sessions: [] })
      case '/v1/chat/asks': return json(200, { asks: s.asks, counts: s.counts() })
      case '/v1/chat/asks/count': return json(200, s.counts())
      case '/v1/config/get':
        if (s.gate) await s.gate
        return s.proposal ? json(200, s.proposal) : json(404, { error: 'not_found' })
      case '/v1/chat/asks/answer': {
        const body = call.body
        if (s.answerReply) return s.answerReply(body)
        const a = s.asks.find(x => x.ask_id === body.ask_id)
        if (!a) return json(404, { error: 'not_found' })
        const idx = body.option ?? null
        Object.assign(a, { group: 'answered', status: 'answered', answer: a.options[idx], answer_index: idx, answer_picked: true, answer_letter: String.fromCharCode(65 + idx), answer_option: a.options[idx], signed_verified: !!body.assertion })
        return json(200, { ok: true, ask: a, counts: s.counts() })
      }
      default: return undefined
    }
  }
  return { s, routes }
}

// a fake navigator.credentials: get() records its argument and settles as the test scripts
function fakeCreds(mode = 'ok') {
  const f = { calls: [], mode }
  f.credentials = {
    get(opts) {
      f.calls.push(opts)
      if (f.mode === 'throw') throw new DOMException('no credentials', 'NotSupportedError')
      if (f.mode === 'denied') return Promise.reject(new DOMException('cancelled', 'NotAllowedError'))
      const u = n => new Uint8Array([n, n + 1, 250, 251]).buffer
      return Promise.resolve({ id: 'cred-1', response: { clientDataJSON: u(1), authenticatorData: u(5), signature: u(9) } })
    },
  }
  return f
}
async function signedPage(asks, { creds = fakeCreds(), clk = clock(), hub = {} } = {}) {
  const { s, routes } = hubOf({ asks, ...hub })
  const page = openPage({ routes, ctxExtra: { setTimeout: clk.set, clearTimeout: clk.clear, navigator: { credentials: creds.credentials } } })
  await until(() => page.text().includes('data-askcard='), 'cards')
  return { s, page, creds, clk }
}
const cardOf = (page, id) => { const t = page.text(), i = t.indexOf(`data-askcard="${id}"`); const j = t.indexOf('data-askcard=', i + 10); return t.slice(i, j < 0 ? undefined : j) }
const optBtn = (card, id, i) => new RegExp(`<button[^>]*data-askopt="${id}\\|${i}"[^>]*>`).exec(card)?.[0] ?? ''
const isReady = (page, id = 'ask_cfg') => page.run(`(asks.sg[${JSON.stringify(id)}] || {}).state`) === 'ready'

// ---------- A) the folded Details ----------

test('details: one folded Details button, closed by default, opens on tap and stays open across a poll redraw', async () => {
  const { page } = await signedPage([cfgAsk()])
  await until(() => isReady(page), 'digest ready')
  const card = cardOf(page, 'ask_cfg')
  assert.equal((card.match(/data-askdet="/g) || []).length, 1, 'exactly one Details button')
  assert.match(card, /data-askopt="ask_cfg\|0"/)
  assert.match(card, /data-askopt="ask_cfg\|1"/)
  assert.doesNotMatch(card, /data-askdetb=|<pre>/, 'folded by default')
  page.els.view.fire('click', tap('data-askdet', 'ask_cfg'))
  assert.match(cardOf(page, 'ask_cfg'), /data-askdetb="ask_cfg"/, 'open after a tap')
  await page.run('loadAsks(true)')
  await sleep(30)
  assert.match(cardOf(page, 'ask_cfg'), /data-askdetb="ask_cfg"/, 'still open after the list was read again')
  page.els.view.fire('click', tap('data-askdet', 'ask_cfg'))
  assert.doesNotMatch(cardOf(page, 'ask_cfg'), /data-askdetb=/, 'folds again')
})

test('details: config shows the plain summary first, then the files, added lines and the full diff in <pre>, and the approval-page link', async () => {
  const { page } = await signedPage([cfgAsk()])
  await until(() => isReady(page), 'digest ready')
  page.els.view.fire('click', tap('data-askdet', 'ask_cfg'))
  const t = cardOf(page, 'ask_cfg')
  const iSum = t.indexOf('Hook für Größe: 日本語 ✓'), iFiles = t.indexOf('settings.json: +1 / -0'), iAdded = t.indexOf('<pre>'), iDiff = t.indexOf('--- a/settings.json')
  assert.ok(iSum > 0 && iFiles > iSum && iAdded > iFiles && iDiff > iAdded, `order summary < files < added < diff: ${[iSum, iFiles, iAdded, iDiff]}`)
  assert.match(t, /<pre>  &quot;hook&quot;: &quot;echo größe 日本語 ✓&quot;,<\/pre>/, 'added lines, escaped')
  assert.match(t, /<pre>--- a\/settings\.json\n\+\+\+ b\/settings\.json\n@@ -1,2 \+1,3 @@/, 'full diff per file')
  assert.match(t, /<a href="\/chat\/config\?id=cfg_abcd1234">Open the full approval page<\/a>/)
  assert.ok(t.indexOf('Open the full approval page') > t.indexOf('data-askdetb='), 'the link is inside Details')
})

test('details: deploy and merge show project, sha, branch and the details text from the ask itself (no fetch)', async () => {
  const merge = depAsk({ ask_id: 'ask_mrg' }, { scope: 'merge', target: { project: '/work/a', sha: '1234abc', branch: 'feat/x' }, details: 'diffstat: 2 files' })
  merge.signed.challenge = b64u(refDigest('ask_mrg', merge.signed))
  const { page } = await signedPage([depAsk(), merge])
  await until(() => isReady(page, 'ask_dep') && isReady(page, 'ask_mrg'), 'both digests')
  page.els.view.fire('click', tap('data-askdet', 'ask_dep'))
  page.els.view.fire('click', tap('data-askdet', 'ask_mrg'))
  const d = cardOf(page, 'ask_dep'), m = cardOf(page, 'ask_mrg')
  assert.match(d, /Project: \/work\/a/)
  assert.match(d, /Commit: abc1234def/)
  assert.match(d, /<pre>Deploy 3 files\nservice restart: größe<\/pre>/)
  assert.doesNotMatch(d, /Branch:/)
  assert.match(m, /Branch: feat\/x/)
  assert.match(m, /<pre>diffstat: 2 files<\/pre>/)
  assert.ok(d.indexOf('Summary') < d.indexOf('<pre>'), 'summary before the details text')
  assert.equal(page.calls.filter(c => c.path === '/v1/config/get').length, 0, 'deploy / merge never fetch a proposal')
})

// ---------- B) the digest gates the Approve option ----------

test('digest: Approve is disabled until the digest is ready (config fetch held back), then enabled; Reject is enabled throughout', async () => {
  let open
  const gate = new Promise(r => { open = r })
  const { page } = await signedPage([cfgAsk()], { hub: { gate } })
  let card = cardOf(page, 'ask_cfg')
  assert.match(optBtn(card, 'ask_cfg', 0), /disabled/, 'Approve disabled while loading')
  assert.doesNotMatch(optBtn(card, 'ask_cfg', 1), /disabled/, 'Reject is not gated')
  assert.equal(page.run("asks.sg['ask_cfg'].state"), 'loading')
  open()
  await until(() => isReady(page), 'ready')
  card = cardOf(page, 'ask_cfg')
  assert.doesNotMatch(optBtn(card, 'ask_cfg', 0), /disabled/, 'Approve enabled when ready')
  assert.equal(page.calls.filter(c => c.path === '/v1/config/get').length, 1, 'fetched once, not on every redraw')
})

test('digest: a challenge that does not match what is shown keeps Approve disabled and says so', async () => {
  const { page, creds } = await signedPage([cfgAsk({}, { challenge: 'A'.repeat(43) })])
  await until(() => page.run("(asks.sg['ask_cfg'] || {}).state") === 'mismatch', 'mismatch')
  const card = cardOf(page, 'ask_cfg')
  assert.match(optBtn(card, 'ask_cfg', 0), /disabled/)
  assert.match(card, /The challenge does not match what is shown\. Not signing\./)
  page.els.view.fire('click', tap('data-askopt', 'ask_cfg|0'))
  assert.equal(creds.calls.length, 0, 'no passkey prompt on a mismatch')
  // the same for a proposal that changed under the card
  const alt = await signedPage([cfgAsk()], { hub: { proposal: { id: META.id, status: 'pending', meta: { ...META, summary: 'other' }, patch: PATCH, expires_at: 1790000600, challenge: CHALLENGE } } })
  await until(() => alt.page.run("(asks.sg['ask_cfg'] || {}).state") === 'mismatch', 'mismatch 2')
})

test('digest: an unreadable proposal (404) is an error state, Approve stays disabled', async () => {
  const { page } = await signedPage([cfgAsk()], { hub: { proposal: null } })
  await until(() => page.run("(asks.sg['ask_cfg'] || {}).state") === 'err', 'err')
  assert.match(optBtn(cardOf(page, 'ask_cfg'), 'ask_cfg', 0), /disabled/)
  assert.match(cardOf(page, 'ask_cfg'), /Not signing\./)
})

test('digest: the phone-computed config digest equals challengeFor() of hub/configapproval.js (non-ASCII text)', async () => {
  const { page } = await signedPage([cfgAsk()])
  const got = await page.run(`cfgDigestFor(${JSON.stringify(PATCH)}, ${JSON.stringify(META)}).then(bufToB64u)`)
  assert.equal(got, CHALLENGE)
  const meta2 = { z: 1, a: { 'é': '𝄞 emoji 😀', b: [1, 'ü'] }, summary: 'ß' }
  assert.equal(await page.run(`cfgDigestFor('p\\u00e4tch\\n', ${JSON.stringify(meta2)}).then(bufToB64u)`), challengeFor('pätch\n', meta2))
})

test('digest: the deploy / merge digest matches the byte layout of spec section 2 (length-prefixed UTF-8 fields)', async () => {
  const { page } = await signedPage([depAsk()])
  for (const s of [depSigned(), depSigned({ scope: 'merge', target: { project: '/w/größe', sha: 'f'.repeat(40), branch: 'a/b-c' }, details: '' })]) {
    const got = await page.run(`signedDigest('ask_dep', ${JSON.stringify(s)}).then(bufToB64u)`)
    assert.equal(got, b64u(refDigest('ask_dep', s)))
  }
  const a = depSigned(), b = depSigned({ target: { project: '/work/a', sha: 'abc1234deg' } })
  assert.notEqual(b64u(refDigest('ask_dep', a)), b64u(refDigest('ask_dep', b)))
})

// ---------- C) the tap on Approve ----------

test('approve: credentials.get is called synchronously inside the click with the precomputed digest, then the answer carries the assertion; no undo timer', async () => {
  const clk = clock()
  const { s, page, creds } = await signedPage([cfgAsk()], { clk })
  await until(() => isReady(page), 'ready')
  const timersBefore = clk.timers.length
  page.els.view.fire('click', tap('data-askopt', 'ask_cfg|0'))
  assert.equal(creds.calls.length, 1, 'called in the same dispatch, before any await')
  const pk = creds.calls[0].publicKey
  assert.equal(b64u(pk.challenge), CHALLENGE, 'the challenge is the digest')
  assert.equal(pk.rpId, 'hub.example')
  assert.equal(pk.timeout, 120000)
  assert.equal(pk.userVerification, 'required')
  assert.equal(pk.allowCredentials.length, 0)
  assert.ok(!clk.has('askFlush'), 'no undo timer for Approve')
  assert.equal(clk.timers.length, timersBefore, 'no timer of any kind was scheduled by the tap')
  assert.doesNotMatch(page.text(), /askpend|Sending in/)
  await until(() => posts(page, '/v1/chat/asks/answer').length === 1, 'the answer POST')
  const body = posts(page, '/v1/chat/asks/answer')[0].body
  assert.deepEqual(body, {
    session: 'mobile', ask_id: 'ask_cfg', option: 0,
    assertion: { id: 'cred-1', clientDataJSON: b64u([1, 2, 250, 251]), authenticatorData: b64u([5, 6, 250, 251]), signature: b64u([9, 10, 250, 251]) },
  })
  await until(() => s.asks[0].status === 'answered' && /recpt/.test(page.text()), 'receipt line')
})

test('approve: the deploy digest is what the passkey signs', async () => {
  const { page, creds } = await signedPage([depAsk()])
  await until(() => isReady(page, 'ask_dep'), 'ready')
  page.els.view.fire('click', tap('data-askopt', 'ask_dep|0'))
  assert.equal(creds.calls.length, 1)
  assert.equal(b64u(creds.calls[0].publicKey.challenge), b64u(refDigest('ask_dep', depSigned())))
})

test('approve: a tap while the digest is not ready does nothing; a second tap while signing is ignored', async () => {
  let open
  const gate = new Promise(r => { open = r })
  const creds = fakeCreds()
  const { page } = await signedPage([cfgAsk()], { creds, hub: { gate } })
  page.els.view.fire('click', tap('data-askopt', 'ask_cfg|0'))
  assert.equal(creds.calls.length, 0, 'not ready: no prompt')
  open()
  await until(() => isReady(page), 'ready')
  page.els.view.fire('click', tap('data-askopt', 'ask_cfg|0'))
  page.els.view.fire('click', tap('data-askopt', 'ask_cfg|0'))
  assert.equal(creds.calls.length, 1)
})

test('other options: Reject goes the normal path (undo delay, no assertion)', async () => {
  const clk = clock()
  const { page, creds } = await signedPage([cfgAsk()], { clk })
  await until(() => isReady(page), 'ready')
  page.els.view.fire('click', tap('data-askopt', 'ask_cfg|1'))
  await until(() => page.text().includes('Sending in 5 s'), 'pending line')
  assert.equal(creds.calls.length, 0, 'no passkey for Reject')
  assert.equal(posts(page, '/v1/chat/asks/answer').length, 0, 'held for the undo delay')
  clk.fire('askFlush')
  await until(() => posts(page, '/v1/chat/asks/answer').length === 1, 'the POST')
  assert.deepEqual(posts(page, '/v1/chat/asks/answer')[0].body, { session: 'mobile', ask_id: 'ask_cfg', option: 1 })
})

test('errors: 401 approval_refused, 403 signature_required, 409 not_pending, and a cancelled prompt each show their own line', async () => {
  const cases = [
    [401, { error: 'approval_refused' }, 'The signature was not accepted'],
    [403, { error: 'signature_required' }, 'A passkey signature is required'],
    [409, { error: 'not_pending' }, 'This proposal is no longer pending'],
  ]
  for (const [status, body, want] of cases) {
    const { page } = await signedPage([cfgAsk()], { hub: { answerReply: () => json(status, body) } })
    await until(() => isReady(page), 'ready')
    page.els.view.fire('click', tap('data-askopt', 'ask_cfg|0'))
    await until(() => cardOf(page, 'ask_cfg').includes(`<div class="dgmsg bad">${want}</div>`), want)
    assert.equal(page.run("asks.busy['ask_cfg']"), undefined, 'not busy any more')
    assert.match(cardOf(page, 'ask_cfg'), /data-askopt="ask_cfg\|0"/, 'the card is still open for a retry')
  }
  const denied = fakeCreds('denied')
  const { page } = await signedPage([cfgAsk()], { creds: denied })
  await until(() => isReady(page), 'ready')
  page.els.view.fire('click', tap('data-askopt', 'ask_cfg|0'))
  await until(() => cardOf(page, 'ask_cfg').includes('<div class="dgmsg bad">Cancelled</div>'), 'Cancelled')
  assert.equal(posts(page, '/v1/chat/asks/answer').length, 0, 'nothing posted after a cancel')
  assert.doesNotMatch(optBtn(cardOf(page, 'ask_cfg'), 'ask_cfg', 0), /disabled/, 'Approve usable again')
})

test('errors: credentials.get throwing synchronously is caught and shown', async () => {
  const { page } = await signedPage([cfgAsk()], { creds: fakeCreds('throw') })
  await until(() => isReady(page), 'ready')
  page.els.view.fire('click', tap('data-askopt', 'ask_cfg|0'))
  await until(() => /Could not sign: no credentials/.test(cardOf(page, 'ask_cfg')), 'message')
})

// ---------- D) no shortcuts ----------

test('no "You decide" and no Approve-all entry for signed asks, even if a record carries recommended / risk low', async () => {
  const mk = (id, extra) => cfgAsk({ ask_id: id, recommended: 0, risk: 'low', why: 'looks fine', ...extra })
  const { page } = await signedPage([mk('ask_s1'), mk('ask_s2'), phoneAsk({ ask_id: 'ask_n1', options: ['x', 'y'], recommended: 0, risk: 'low' }), phoneAsk({ ask_id: 'ask_n2', options: ['x', 'y'], recommended: 1, risk: 'low' })])
  await until(() => page.text().includes('data-askcard="ask_n2"'), 'cards')
  for (const id of ['ask_s1', 'ask_s2']) assert.doesNotMatch(cardOf(page, id), /data-askdecide/, id)
  assert.match(cardOf(page, 'ask_n1'), /data-askdecide/, 'a normal ask keeps it')
  assert.match(page.text(), /Approve all recommended \(2\)/, 'only the two normal asks are listed')
})

// ---------- E) 7b: one undo state, not two ----------

test('7b: after tapping a normal option with the undo delay, the card line is the only Undo (no toast)', async () => {
  const clk = clock()
  const { page } = await signedPage([phoneAsk({ ask_id: 'ask_p', question: 'Ship?', options: ['yes', 'no'] })], { clk })
  page.els.view.fire('click', tap('data-askopt', 'ask_p|0'))
  await until(() => page.text().includes('Sending in 5 s'), 'card line')
  const cardLine = /class="askpend"[^>]*>Sending in 5 s/.test(page.text())
  const toastUndo = /Undo/.test(page.toast())
  assert.equal(Number(cardLine) + Number(toastUndo), 1, `exactly one of card line / toast Undo (card=${cardLine}, toast=${toastUndo})`)
  assert.ok(cardLine)
  page.els.view.fire('click', tap('data-askundo', 'ask_p'))
  await until(() => !page.text().includes('Sending in 5 s'), 'undone from the card line')
  assert.equal(posts(page, '/v1/chat/asks/answer').length, 0)
})
