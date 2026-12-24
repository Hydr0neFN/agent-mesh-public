// A notification tap on an ask (docs/MOBILE.md "Notification tap"): an open ask lands on its Inbox card; an ask that was answered /
// withdrawn / expired lands on the asking session's thread (location.replace, plus a toast); an ask the hub does not know after the
// retries only says so. The user's own navigation to #/asks/<id> never redirects. The page script runs against a DOM shim and a scripted
// fake hub (the hub side is test/phone-asks-want.test.js).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { chatAppJs } from '../hub/chat.js'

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
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const ID = 'ask_tapabc123'
const OTHER = 'ask_other00001'
const TARGET = `/chat#/asks/${ID}`
const PEER = '#/peer/pc%2Fdev'

class El {
  constructor(id) { Object.assign(this, { id, innerHTML: '', textContent: '', className: '', hidden: false, value: '', disabled: false, title: '', style: {}, scrollTop: 0, scrollHeight: 0, clientHeight: 0, listeners: {} }) }
  addEventListener(t, f) { (this.listeners[t] ??= []).push(f) }
  fire(t, ev = {}) { for (const f of this.listeners[t] ?? []) f({ preventDefault() {}, ...ev }); return ev }
  focus() {}
}
const mkAsk = (o = {}) => ({
  ask_id: ID, kind: 'ask', group: 'blocking', status: 'open', from: 'pc/dev', from_node: 'pc', from_session: 'dev', from_agent: null, from_role: 'main',
  project: '/work/a', question: 'Deploy to prod?', options: ['yes', 'no'], allow_free_text: false, blocking: true, priority: 'high', context: [],
  answer: null, answered_by: null, answered_at: null, created_at: 1790000000000, expires_at: 1790086400000, ...o,
})
const other = () => mkAsk({ ask_id: OTHER, question: 'Other question?', group: 'open', blocking: false })
const countsOf = asks => {
  const c = { blocking: 0, open: 0, info: 0, answered: 0 }
  for (const a of asks) c[a.group] += 1
  return { ...c, badge: c.blocking + c.open }
}

// `listed`: what the plain list holds (null: the call answers 500); `hidden`: asks the hub returns only when ?ask= names them
// (withdrawn / expired / answered-and-gone). Timers are recorded, never run, unless a test fires them.
function openApp({ hash = '', entries = {}, listed = [other()], hidden = [], withScroll = false } = {}) {
  const ids = ['view', 'input', 'composer', 'back', 'title', 'conn', 'toast', 'send', 'staged', 'camera', 'attach', 'photo', 'pick', 'bell', 'scope', 'logout', 'ptr', 'filter', 'agentchips']
  const els = Object.fromEntries(ids.map(id => [id, new El(id)]))
  els.composer.hidden = true
  els.agentchips.hidden = true
  const scrolls = []
  if (withScroll) els.view.querySelector = sel => { const m = /data-askcard="([^"]+)"/.exec(sel); return m && els.view.innerHTML.includes(`data-askcard="${m[1]}"`) ? { scrollIntoView: o => scrolls.push([m[1], o.block]) } : null }
  const win = new El('window')
  win.matchMedia = () => ({ matches: false })
  const replaced = []
  const location = { get href() { return 'https://pi.example.ts.net/chat' + hash }, replace: v => { replaced.push(v); hash = v.startsWith('#') ? v : '#' + v; win.fire('hashchange') } }
  Object.defineProperty(location, 'hash', { get: () => hash, set: v => { hash = v.startsWith('#') || v === '' ? v : '#' + v; win.fire('hashchange') } })
  const calls = [], swListeners = [], timers = []
  const doc = { hidden: false, getElementById: id => els[id], title: 'Mesh chat', body: { appendChild() {}, removeChild() {} }, createElement: () => ({}), addEventListener() {} }
  const navigatorX = { userAgent: 'test', standalone: true, serviceWorker: { controller: null, addEventListener: (t, f) => { if (t === 'message') swListeners.push(f) }, getRegistration: async () => ({ update: async () => {} }) } }
  const cache = { open: async () => ({ match: async k => (k in entries ? { json: async () => JSON.parse(entries[k]) } : undefined), delete: async k => { delete entries[k] }, put: async () => {} }) }
  const s = { listed, hidden }
  const ctx = vm.createContext({
    document: doc, window: win, location, console, innerHeight: 800, crypto: globalThis.crypto, navigator: navigatorX, caches: cache,
    localStorage: { getItem: () => null, setItem() {} },
    AbortController, TextDecoder, Blob, Uint8Array, URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
    setInterval: () => 1, clearTimeout: () => {}, setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length },
    fetch: async (p, init = {}) => {
      const [pathname, qs = ''] = p.split('?')
      const call = { method: init.method ?? 'GET', path: pathname, query: new URLSearchParams(qs), body: init.body ? JSON.parse(init.body) : undefined, signal: init.signal }
      calls.push(call)
      switch (pathname) {
        case '/v1/register': return json(200, { token: 't', node: 'phone' })
        case '/v1/peers': return json(200, { you: { node: 'phone' }, peers: [] })
        case '/v1/chat/threads': return json(200, { threads: [] })
        case '/v1/chat/sessions': return json(200, { sessions: {} })
        case '/v1/agentd/machines': return json(200, { machines: [] })
        case '/v1/agentd/sessions': return json(200, { ok: true, sessions: [] })
        case '/v1/chat/asks': {
          if (!s.listed) return json(500, { error: 'boom' })
          const w = s.hidden.find(a => a.ask_id === call.query.get('ask'))
          return json(200, { asks: w ? [...s.listed, w] : s.listed, counts: countsOf(s.listed) })
        }
        case '/v1/chat/asks/count': return json(200, countsOf(s.listed ?? []))
        default: return json(404, { error: 'not_found' })
      }
    },
  })
  vm.runInContext(chatAppJs(), ctx)
  const run = code => vm.runInContext(code, ctx)
  return {
    s, els, run, timers, scrolls, replaced, calls, win,
    hash: () => hash, text: () => els.view.innerHTML, toast: () => (els.toast.className === 'show' ? els.toast.textContent : ''),
    go: h => { location.hash = h },
    message: data => swListeners.forEach(f => f({ data })),
    steps: () => run('TR.steps.map(function (s) { return s.k + " " + s.d; })'),
    askCalls: () => calls.filter(c => c.path === '/v1/chat/asks'),
    retries: () => timers.filter(t => String(t.fn).includes('asks.focusTimer = null')),
  }
}
const pending = url => JSON.stringify({ url, ts: Date.now() })
const focusedCard = (a, id = ID) => new RegExp(`askc[^"]*focus[^"]*" data-askcard="${id}"`).test(a.text())

test('tap on an open ask (cold start): the Inbox shows the card focused, no redirect, no toast; the list call names the ask', async () => {
  const a = openApp({ entries: { '/chat/pending-open': pending(TARGET) }, hidden: [mkAsk()], listed: [mkAsk(), other()] })
  await until(() => a.text().includes('Deploy to prod?') && focusedCard(a), 'the open ask is focused')
  await sleep(50)
  assert.equal(a.hash(), `#/asks/${ID}`)
  assert.deepEqual(a.replaced, [])
  assert.equal(a.toast(), '')
  assert.equal(a.askCalls()[0].query.get('ask'), ID)
  assert.equal(a.run('asks.tapFocus'), '', 'judged once')
  assert.ok(a.steps().some(s => s.startsWith('ask-open ')))
})

test('tap on a withdrawn / expired / answered ask (cold start): the hash is replaced by the session thread, with a toast', async () => {
  const done = { group: 'answered', answer: 'yes', answered_by: 'phone:phone', answered_at: 1790000001000 }
  const cases = [
    [{ status: 'withdrawn' }, 'That question was withdrawn'],
    [{ status: 'expired' }, 'That question expired'],
    [{ status: 'answered', ...done }, 'That question was already answered'],
    [{ status: 'consumed', ...done }, 'That question was already answered'],
  ]
  for (const [o, text] of cases) {
    const a = openApp({ entries: { '/chat/pending-open': pending(TARGET) }, hidden: [mkAsk(o)] })
    await until(() => a.replaced.length === 1, `${o.status}: replaced`)
    assert.deepEqual(a.replaced, [PEER], o.status)
    assert.equal(a.hash(), PEER)
    assert.equal(a.toast(), text)
    await until(() => a.run('peer') === 'pc/dev' && a.run('asksView') === false, `${o.status}: the thread is shown`)
    const st = a.steps()
    assert.ok(st.some(s => s.startsWith('ask-redirect ') && s.includes(o.status) && s.includes('#/peer/pc/dev')), JSON.stringify(st))
    // the 'shown' check ~900 ms later must not read the redirect as "moved away" and apply the ask again
    a.run(`trShown(${JSON.stringify(TARGET)}, "#/asks/${ID}", 'cache(start)', shownGen, 0)`)
    assert.ok(!a.steps().some(s => s.startsWith('shown-wrong')), 'not shown-wrong')
    assert.equal(a.hash(), PEER, 'not applied again')
  }
})

test('tap on a gone info note says "That note is gone"; a card without from stays on the Inbox with the toast', async () => {
  const note = openApp({ entries: { '/chat/pending-open': pending(TARGET) }, hidden: [mkAsk({ kind: 'info', group: 'info', status: 'consumed' })] })
  await until(() => note.replaced.length === 1, 'note replaced')
  assert.equal(note.toast(), 'That note is gone')
  const nofrom = openApp({ entries: { '/chat/pending-open': pending(TARGET) }, hidden: [mkAsk({ status: 'withdrawn', from: undefined, from_node: undefined, from_session: undefined })] })
  await until(() => nofrom.toast() === 'That question was withdrawn', 'toast')
  await sleep(50)
  assert.deepEqual(nofrom.replaced, [])
  assert.equal(nofrom.hash(), `#/asks/${ID}`)
})

test('tap on an ask the hub does not know: three retries (1 s, 2 s, 5 s), then one toast "That question is gone" and the Inbox stays', async () => {
  const a = openApp({ entries: { '/chat/pending-open': pending(TARGET) } })
  for (let i = 1; i <= 3; i++) {
    await until(() => a.retries().length === i, `retry ${i} scheduled`)
    assert.equal(a.toast(), '', `no verdict before retry ${i}`)
    a.retries()[i - 1].fn()
    await until(() => a.askCalls().length === i + 1 && a.run('asks.loading') === false, `retry ${i} read the list`)
  }
  await until(() => a.toast() === 'That question is gone', 'toast after the last retry')
  assert.deepEqual(a.retries().map(t => t.ms), [1000, 2000, 5000])
  assert.deepEqual(a.replaced, [])
  assert.equal(a.hash(), `#/asks/${ID}`)
  assert.ok(a.steps().some(s => s.startsWith('ask-gone ')))
  await sleep(50)
  assert.equal(a.retries().length, 3, 'no fourth try')
  assert.equal(a.run('asks.tapFocus'), '')
})

test('tap on an unknown ask: a failing last read is no verdict', async () => {
  const a = openApp({ entries: { '/chat/pending-open': pending(TARGET) } })
  for (let i = 1; i <= 3; i++) {
    await until(() => a.retries().length === i, `retry ${i} scheduled`)
    if (i === 3) a.s.listed = null     // the last read fails
    a.retries()[i - 1].fn()
    await until(() => a.askCalls().length === i + 1 && a.run('asks.loading') === false, `retry ${i} read the list`)
  }
  await sleep(50)
  assert.equal(a.toast(), '')
})

test("the user's own navigation to #/asks/<id> (start hash, location.hash) never redirects, even for a withdrawn ask", async () => {
  const a = openApp({ hash: `#/asks/${ID}`, hidden: [mkAsk({ status: 'withdrawn' })] })
  await until(() => a.text().includes('Deploy to prod?'), 'the greyed card is shown')
  await sleep(50)
  assert.deepEqual(a.replaced, [])
  assert.equal(a.hash(), `#/asks/${ID}`)
  assert.equal(a.toast(), '')
  assert.equal(a.run('asks.tapFocus'), '')
  const b = openApp({ hash: '#/new', hidden: [mkAsk({ status: 'withdrawn' })] })
  await until(() => b.run('newScreen') === true, 'new screen')
  b.go(`#/asks/${ID}`)
  await until(() => b.text().includes('Deploy to prod?'), 'greyed card after own navigation')
  await sleep(50)
  assert.deepEqual(b.replaced, [])
  assert.equal(b.toast(), '')
})

test('app already open on another view: a tap (service worker message) on a withdrawn ask goes to the thread; on an open ask to its card', async () => {
  for (const hash of ['', '#/new', '#/peer/pc%2Fother', '#/asks', `#/asks/${OTHER}`]) {
    const w = openApp({ hash, hidden: [mkAsk({ status: 'withdrawn' })] })
    await until(() => w.run('appStarted') === true, 'started')
    await sleep(30)
    w.message({ type: 'open', url: TARGET })
    await until(() => w.replaced.length === 1, `hash "${hash}": replaced`)
    assert.equal(w.hash(), PEER, hash)
    assert.equal(w.toast(), 'That question was withdrawn', hash)
    assert.ok(w.askCalls().some(c => c.query.get('ask') === ID), hash)

    const o = openApp({ hash, listed: [mkAsk(), other()], hidden: [mkAsk()] })
    await until(() => o.run('appStarted') === true, 'started')
    await sleep(30)
    o.message({ type: 'open', url: TARGET })
    await until(() => o.hash() === `#/asks/${ID}` && focusedCard(o), `hash "${hash}": card focused`)
    await sleep(50)
    assert.deepEqual(o.replaced, [], hash)
    assert.equal(o.toast(), '', hash)
  }
})

test('already on the Inbox with the same ask hash: a tap re-judges (the ask was withdrawn meanwhile) and moves to the thread', async () => {
  const a = openApp({ hash: `#/asks/${ID}`, listed: [mkAsk(), other()] })
  await until(() => focusedCard(a), 'open card')
  a.s.listed = [other()]; a.s.hidden = [mkAsk({ status: 'withdrawn' })]
  a.message({ type: 'open', url: TARGET })
  await until(() => a.replaced.length === 1, 'replaced')
  assert.equal(a.hash(), PEER)
  assert.equal(a.toast(), 'That question was withdrawn')
})

test('an open tapped ask is scrolled to once more after ~300 ms (once per first show: no loop)', async () => {
  const a = openApp({ entries: { '/chat/pending-open': pending(TARGET) }, listed: [mkAsk(), other()], withScroll: true })
  await until(() => a.scrolls.length >= 1, 'first scroll')
  assert.deepEqual(a.scrolls[0], [ID, 'center'])
  const later = () => a.timers.filter(t => t.ms === 300 && String(t.fn).includes('scrollIntoView'))
  assert.equal(later().length, 1)
  later()[0].fn()
  assert.equal(a.scrolls.length, 2)
  assert.deepEqual(a.scrolls[1], [ID, 'center'])
  a.run('renderAsks()'); a.run('renderAsks()')
  assert.equal(later().length, 1, 'later renders do not scroll or schedule again')
  assert.equal(a.scrolls.length, 2)
})
