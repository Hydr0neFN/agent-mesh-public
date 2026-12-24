// The thread header's "Stop this turn" button (POST /v1/agentd/interrupt): shown only while the open headless session is
// busy and an agentd of its node runs it, armed on the first tap and POSTed on the second, hidden again while the hub
// still calls the killed turn "busy". The page script runs against a DOM shim and a scripted fake hub; nothing here talks
// to a real hub.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { chatAppJs, chatPage } from '../hub/chat.js'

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
  constructor(id) { Object.assign(this, { id, innerHTML: '', textContent: '', className: '', hidden: false, value: '', disabled: false, title: '', attrs: {}, style: {}, scrollTop: 0, scrollHeight: 0, clientHeight: 0, listeners: {} }) }
  addEventListener(t, f) { (this.listeners[t] ??= []).push(f) }
  fire(t, ev = {}) { for (const f of this.listeners[t] ?? []) f({ preventDefault() {}, ...ev }); return ev }
  focus() {}
  click() { this.fire('click') }
  requestSubmit() { this.fire('submit') }
  setAttribute(k, v) { this.attrs[k] = String(v) }
  removeAttribute(k) { delete this.attrs[k] }
}
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

// A page wired to a fake hub: `routes(path-without-query, { method, query, body })` -> Response | undefined (404).
// remote:false runs the plain page script (no REMOTE global), as the tailnet origin does.
function openPage({ hash = '', routes, remote = true }) {
  const ids = ['view', 'input', 'composer', 'back', 'title', 'conn', 'toast', 'send', 'staged', 'camera', 'attach', 'photo', 'pick', 'bell', 'scope', 'mute', 'stopturn', 'mcfgbtn', 'mcfgpanel', 'logout', 'ptr', 'filter', 'agentchips']
  const els = Object.fromEntries(ids.map(id => [id, new El(id)]))
  els.composer.hidden = true
  els.agentchips.hidden = true
  els.mcfgbtn.hidden = true
  els.mcfgpanel.hidden = true
  const win = new El('window')
  win.matchMedia = () => ({ matches: false })
  const location = {}
  Object.defineProperty(location, 'hash', { get: () => hash, set: v => { hash = v.startsWith('#') || v === '' ? v : '#' + v; win.fire('hashchange') } })
  const calls = [], timers = [], cleared = new Set(), store = {}
  const ctx = vm.createContext({
    document: { getElementById: id => els[id], title: 'Mesh chat', body: { appendChild() {}, removeChild() {} }, createElement: () => ({}) },
    window: win, location, console, innerHeight: 800, crypto: globalThis.crypto,
    navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 14)' },
    localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v) } },
    AbortController, TextDecoder, Blob, Uint8Array,
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
    setInterval: () => 1,
    setTimeout: (fn, ms) => { timers.push({ fn, ms, id: timers.length + 1 }); return timers.length },
    clearTimeout: id => { cleared.add(id) },
    fetch: async (p, init = {}) => {
      const [pathname, qs = ''] = p.split('?')
      const call = { method: init.method ?? 'GET', path: pathname, query: new URLSearchParams(qs), body: init.body ? JSON.parse(init.body) : undefined }
      calls.push(call)
      return (await routes(pathname, call)) ?? json(404, { error: 'not_found' })
    },
  })
  const html = chatPage()
  vm.runInContext(remote ? chatAppJs() : html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>')), ctx)
  return {
    els, win, calls, timers, cleared,
    run: code => vm.runInContext(code, ctx),
    go: h => { location.hash = h },
    text: () => els.view.innerHTML,
    toast: () => els.toast.textContent,
    interrupts: () => calls.filter(c => c.method === 'POST' && c.path === '/v1/agentd/interrupt'),
    sessionsGets: () => calls.filter(c => c.method === 'GET' && c.path === '/v1/agentd/sessions'),
  }
}

const peer = (name, o = {}) => ({ address: name, peer: name, node: name.split('/')[0], session: name.split('/')[1], online: true, last_seen: 1790000000000, ...o })

function hubOf(state = {}) {
  const s = {
    peers: [peer('pc/dev', { session_id: 'c1' }), peer('pc/inter', { session_id: 'c2' })],
    sessions: { 'pc/dev': { status: 'busy' } },
    agentd: [{ id: '0123456789abcdef', mode: 'headless', status: 'running', claude_session: 'c1' }],
    actStatus: 'busy', dropped: 0, interruptReply: null,
    ...state,
  }
  const routes = (path, c) => {
    switch (path) {
      case '/v1/register': return json(200, { token: 't', node: 'phone' })
      case '/v1/peers': return json(200, { you: { node: 'phone' }, peers: s.peers })
      case '/v1/chat/threads': return json(200, { threads: [] })
      case '/v1/chat/sessions': return json(200, { sessions: s.sessions })
      case '/v1/chat/thread': return json(200, { entries: [] })
      case '/v1/chat/activity': return json(200, { events: [], status: s.actStatus })
      case '/v1/send': return json(200, { ok: true, msg_id: 'm1' })
      case '/v1/chat/asks': return json(200, { asks: [], counts: { blocking: 0, open: 0, info: 0, answered: 0, badge: 0 } })
      case '/v1/chat/asks/count': return json(200, { blocking: 0, open: 0, info: 0, answered: 0, badge: 0 })
      case '/v1/chat/push/prefs': return json(200, { scope: 'all', scopes: ['all', 'mine'], muted: [] })
      case '/v1/agentd/sessions': return json(200, { sessions: s.agentd })
      case '/v1/agentd/interrupt':
        if (s.interruptReply) return s.interruptReply(c.body)
        return json(200, { ok: true, id: c.body.id, status: 'interrupting', pid: 4242, dropped: s.dropped })
      default: return undefined
    }
  }
  return { s, routes }
}

async function thread(page) {
  page.go('#/peer/pc%2Fdev')
  await until(() => page.run('peer') === 'pc/dev' && page.run('screen') === 'feed', 'thread route')
  await until(() => page.text().includes('msgs'), 'thread render')
}

const stopText = page => page.els.stopturn.textContent
const armTimer = page => page.timers.filter(t => t.ms === 5000 && !page.cleared.has(t.id) && String(t.fn).includes('stopT.armTimer = null')).at(-1)

test('hidden on the home list and when the thread is idle', async () => {
  const { routes } = hubOf({ sessions: {}, actStatus: null })
  const page = openPage({ routes })
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  assert.equal(page.els.stopturn.hidden, true, 'no stop on the home list')
  await thread(page)
  await until(() => page.text().includes('No messages yet'), 'empty thread')
  assert.equal(page.els.stopturn.hidden, true, 'no stop for an idle session')
  // exactly one read: the model / effort chip needs the session's model and effort, so the thread loads the list once (the stop button reuses that cache)
  assert.equal(page.sessionsGets().length, 1, 'the agentd list is read once for an idle thread (the model / effort chip), not repeatedly')
})

test('a busy headless session shows Stop in the thread header', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes })
  await thread(page)
  await until(() => page.els.stopturn.hidden === false, 'stop visible')
  assert.equal(stopText(page), 'Stop')
  assert.doesNotMatch(page.els.stopturn.className, /dis/)
  assert.equal(page.sessionsGets().length, 1)
  assert.equal(page.sessionsGets()[0].query.get('node'), 'pc')
})

test('the first tap arms, the second posts the interrupt for that node and session; the working line goes', async () => {
  const { s, routes } = hubOf()
  const page = openPage({ routes })
  await thread(page)
  await until(() => page.els.stopturn.hidden === false, 'stop visible')
  assert.match(page.text(), /working&hellip;/, 'the hub reports the turn as busy')

  page.els.stopturn.click()
  assert.equal(stopText(page), 'Tap again to stop', 'armed')
  assert.equal(page.els.stopturn.className, 'arm')
  assert.equal(page.interrupts().length, 0, 'one tap does nothing yet')

  page.els.stopturn.click()
  await until(() => page.interrupts().length === 1, 'interrupt call')
  assert.deepEqual(page.interrupts()[0].body, { node: 'pc', id: '0123456789abcdef' })
  await until(() => page.toast() === 'Turn stopped', 'toast')
  assert.ok(page.run('intAt["pc/dev"]') > 0, 'the override is remembered')
  assert.equal(page.els.stopturn.hidden, true, 'hidden again')
  assert.doesNotMatch(page.text(), /working&hellip;/, 'the thread no longer says working')
  assert.equal(s.agentd[0].status, 'running', 'the fake hub still calls it running: the winner is the local override')
})

test('a dropped queue is reported', async () => {
  const { routes } = hubOf({ dropped: 2 })
  const page = openPage({ routes })
  await thread(page)
  await until(() => page.els.stopturn.hidden === false, 'stop visible')
  page.els.stopturn.click()
  page.els.stopturn.click()
  await until(() => /^Turn stopped/.test(page.toast()), 'toast')
  assert.match(page.toast(), /2 queued messages dropped/)
})

test('an armed button disarms after 5 s and posts nothing', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes })
  await thread(page)
  await until(() => page.els.stopturn.hidden === false, 'stop visible')
  page.els.stopturn.click()
  assert.equal(stopText(page), 'Tap again to stop')
  const t = armTimer(page)
  assert.ok(t, 'a disarm timer was set')
  t.fn()
  assert.equal(stopText(page), 'Stop', 'disarmed')
  assert.equal(page.els.stopturn.className, '')
  assert.equal(page.interrupts().length, 0)
})

test('busy but no mapped headless session: faded Stop, a tap only explains; a window session is the same', async () => {
  const unmapped = hubOf({ agentd: [{ id: '0123456789abcdef', mode: 'headless', status: 'running', claude_session: 'other' }] }).routes
  const a = openPage({ routes: unmapped })
  await thread(a)
  await until(() => a.els.stopturn.hidden === false, 'faded stop visible')
  assert.match(a.els.stopturn.className, /dis/)
  assert.equal(stopText(a), 'Stop')
  assert.equal(a.els.stopturn.title, 'Headless sessions only')
  assert.equal(a.els.stopturn.attrs['aria-disabled'], 'true')
  a.els.stopturn.click()
  assert.equal(a.toast(), 'Stop works for headless sessions started from this app')
  assert.equal(a.interrupts().length, 0)

  const windowed = hubOf({ agentd: [{ id: '0123456789abcdef', mode: 'window', status: 'running', claude_session: 'c1' }] }).routes
  const b = openPage({ routes: windowed })
  await thread(b)
  await until(() => b.els.stopturn.hidden === false, 'window stop visible')
  assert.match(b.els.stopturn.className, /dis/)
  b.els.stopturn.click()
  assert.equal(b.toast(), 'Stop works for headless sessions started from this app')
  assert.equal(b.interrupts().length, 0)
})

test('a mapped session that is not running hides the button', async () => {
  const { routes } = hubOf({ agentd: [{ id: '0123456789abcdef', mode: 'headless', status: 'idle', claude_session: 'c1' }] })
  const page = openPage({ routes })
  await thread(page)
  await until(() => page.run('stopT.list') !== null, 'agentd list read')
  assert.equal(page.els.stopturn.hidden, true)
  assert.equal(page.sessionsGets().length, 1)
})

test('not_running: the hub message becomes Nothing is running to stop and the button is usable again', async () => {
  const { s, routes } = hubOf({ interruptReply: () => json(422, { error: 'not_running', message: 'no turn is running' }) })
  const page = openPage({ routes })
  await thread(page)
  await until(() => page.els.stopturn.hidden === false, 'stop visible')
  page.els.stopturn.click()
  page.els.stopturn.click()
  await until(() => page.toast() === 'Nothing is running to stop', 'refusal toast')
  assert.equal(page.els.stopturn.hidden, false)
  assert.equal(stopText(page), 'Stop')
  assert.doesNotMatch(page.els.stopturn.className, /dis/)
  page.els.stopturn.click()
  assert.equal(stopText(page), 'Tap again to stop', 'it can be armed again')
  assert.equal(s.actStatus, 'busy')
})

test('the plain origin never shows it and never reads the agentd list', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes, remote: false })
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  await thread(page)
  await until(() => page.run('!!sess["pc/dev"]'), 'sessions read')
  assert.equal(page.els.stopturn.hidden, true)
  assert.equal(page.sessionsGets().length, 0)
})

test('a stale busy status keeps it hidden after a stop; a new message from the composer shows it again', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes })
  await thread(page)
  await until(() => page.els.stopturn.hidden === false, 'stop visible')
  page.els.stopturn.click()
  page.els.stopturn.click()
  await until(() => page.toast() === 'Turn stopped', 'stopped')
  assert.equal(page.els.stopturn.hidden, true)

  // the hub keeps reporting busy (activity + sessions): the local 3-minute override wins
  await page.run('tick()')
  assert.equal(page.run('actStatus'), 'busy')
  await sleep(20)
  assert.equal(page.els.stopturn.hidden, true, 'the override keeps it hidden')

  // sending a new message from the thread clears the override (the composer's outbox add)
  page.els.input.value = 'one more turn'
  page.els.composer.fire('submit')
  await until(() => page.els.stopturn.hidden === false, 'shown again after a send')
  assert.equal(page.run('intAt["pc/dev"]'), undefined)
})

// ---- model / effort chip in the thread header (POST /v1/agentd/configure) ----

const mcfgSessions = [{ id: '0123456789abcdef', mode: 'headless', status: 'idle', claude_session: 'c1', model: 'opus', effort: 'high' }]
function configRoutes(s, reply) {
  const { routes } = hubOf({ sessions: {}, actStatus: null, ...s })
  return (path, c) => {
    if (path === '/v1/agentd/configure') return reply(c)
    return routes(path, c)
  }
}
const configCalls = page => page.calls.filter(c => c.method === 'POST' && c.path === '/v1/agentd/configure')

test('model chip: shows "model · effort" for a headless agentd session; tapping opens the selects, Save posts configure', async () => {
  const agentd = mcfgSessions.map(x => ({ ...x }))
  const routes = configRoutes({ agentd }, () => { delete agentd[0].effort; agentd[0].model = 'sonnet'; return json(200, { ok: true, result: { id: '0123456789abcdef', model: 'sonnet', effort: null } }) })
  const page = openPage({ routes })
  await thread(page)
  await until(() => page.els.mcfgbtn.hidden === false, 'chip visible')
  assert.equal(page.els.mcfgbtn.textContent, 'opus \u00b7 high')
  assert.equal(page.els.mcfgpanel.hidden, true)
  page.els.mcfgbtn.click()
  assert.equal(page.els.mcfgpanel.hidden, false)
  assert.match(page.els.mcfgpanel.innerHTML, /<option value="opus" selected>/)
  assert.match(page.els.mcfgpanel.innerHTML, /<option value="high" selected>/)
  page.els.mcfgmodel = Object.assign(new El('mcfgmodel'), { value: 'sonnet' })
  page.els.mcfgeffort = Object.assign(new El('mcfgeffort'), { value: '' })
  page.els.mcfgmodelother = new El('mcfgmodelother')
  page.els.mcfgsave = new El('mcfgsave')
  page.run('mcfgSave()')
  await until(() => configCalls(page).length === 1, 'configure call')
  assert.deepEqual(configCalls(page)[0].body, { node: 'pc', id: '0123456789abcdef', model: 'sonnet', effort: null })
  await until(() => page.els.mcfgbtn.textContent === 'sonnet', 'chip updated')
  assert.equal(page.els.mcfgpanel.hidden, true)
})

test('model chip: a refusal shows the server message and keeps the panel', async () => {
  const routes = configRoutes({ agentd: mcfgSessions }, () => json(400, { error: 'bad_effort', message: 'effort must be low, medium, high, xhigh or max' }))
  const page = openPage({ routes })
  await thread(page)
  await until(() => page.els.mcfgbtn.hidden === false, 'chip visible')
  page.els.mcfgbtn.click()
  page.els.mcfgmodel = Object.assign(new El('mcfgmodel'), { value: '' })
  page.els.mcfgeffort = Object.assign(new El('mcfgeffort'), { value: 'high' })
  page.els.mcfgmodelother = new El('mcfgmodelother')
  page.els.mcfgsave = new El('mcfgsave')
  page.run('mcfgSave()')
  await until(() => page.toast() === 'effort must be low, medium, high, xhigh or max', 'server message')
  assert.equal(page.els.mcfgpanel.hidden, false)
  assert.equal(page.els.mcfgbtn.textContent, 'opus \u00b7 high', 'unchanged')
})

test('model chip: a window session is read-only (no panel, a hint); "default" when nothing is set', async () => {
  const routes = configRoutes({ agentd: [{ id: '0123456789abcdef', mode: 'window', status: 'running', claude_session: 'c1' }] }, () => json(500, {}))
  const page = openPage({ routes })
  await thread(page)
  await until(() => page.els.mcfgbtn.hidden === false, 'chip visible')
  assert.equal(page.els.mcfgbtn.textContent, 'default')
  assert.match(page.els.mcfgbtn.className, /ro/)
  page.els.mcfgbtn.click()
  assert.equal(page.els.mcfgpanel.hidden, true)
  assert.equal(page.toast(), 'Change at the machine (/model, /effort)')
  assert.equal(configCalls(page).length, 0)
})

test('model chip: hidden on the plain origin and for a peer that no agentd session maps to', async () => {
  const routes = configRoutes({ agentd: [{ id: 'aaaaaaaaaaaaaaaa', mode: 'headless', status: 'idle', claude_session: 'other' }] }, () => json(500, {}))
  const page = openPage({ routes })
  await thread(page)
  await until(() => page.sessionsGets().length === 1, 'list read')
  await sleep(20)
  assert.equal(page.els.mcfgbtn.hidden, true)
  const plain = openPage({ routes: configRoutes({ agentd: mcfgSessions }, () => json(500, {})), remote: false })
  await thread(plain)
  await sleep(30)
  assert.equal(plain.els.mcfgbtn.hidden, true)
  assert.equal(plain.sessionsGets().length, 0)
})
