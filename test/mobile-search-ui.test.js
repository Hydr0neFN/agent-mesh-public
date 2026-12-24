// The search screen (#/search): one GET /v1/chat/search for the sessions, this phone's messages and the reports that
// hold the query, with a 300 ms debounce, and an answer that lands after the screen or the query moved on is dropped.
// The page script runs against a DOM shim and a scripted fake hub; nothing here talks to a real hub.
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
// a click on an element carrying one data attribute, for the page's delegated handlers
const tap = (attr, value) => ({ target: { closest: sel => (sel === `[${attr}]` ? { getAttribute: () => value } : null) } })

// A page wired to a fake hub: `routes(path-without-query, { method, query, body, url })` -> Response | undefined (404).
// remote:false runs the plain page script (no REMOTE global), as the tailnet origin does.
function openPage({ hash = '', routes, remote = true }) {
  const ids = ['view', 'input', 'composer', 'back', 'title', 'conn', 'toast', 'send', 'staged', 'camera', 'attach', 'photo', 'pick', 'bell', 'scope', 'mute', 'stopturn', 'repobtn', 'logout', 'ptr', 'filter', 'agentchips', 'searchq', 'searchres']
  const els = Object.fromEntries(ids.map(id => [id, new El(id)]))
  els.composer.hidden = true
  els.agentchips.hidden = true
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
    setTimeout: (fn, ms) => { timers.push({ fn, ms, id: timers.length + 1, fired: false, cleared: false }); return timers.length },
    clearTimeout: id => { cleared.add(id); const t = timers[id - 1]; if (t) t.cleared = true },
    fetch: async (p, init = {}) => {
      const [pathname, qs = ''] = p.split('?')
      const call = { method: init.method ?? 'GET', path: pathname, url: p, query: new URLSearchParams(qs), body: init.body ? JSON.parse(init.body) : undefined }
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
    hash: () => location.hash,
    text: () => els.view.innerHTML,
    results: () => els.searchres.innerHTML,
    searchGets: () => calls.filter(c => c.method === 'GET' && c.path === '/v1/chat/search'),
    // the page's setTimeout is recorded, not run: fire the 300 ms search debounce by hand (a cleared one stays dead)
    fire: ms => { for (const t of timers.slice()) if (t.ms === ms && !t.fired && !t.cleared) { t.fired = true; t.fn() } },
  }
}

const peer = (name, o = {}) => ({ address: name, peer: name, node: name.split('/')[0], session: name.split('/')[1], online: true, last_seen: 1790000000000, ...o })

function hubOf(state = {}) {
  const s = {
    peers: [peer('pc/dev', { session_id: 'c1', cwd: '/home/me/proj' }), peer('mac/ops', { session_id: 'c2' })],
    search: () => json(200, { q: '', sessions: [], messages: [], reports: [] }),
    ...state,
  }
  const routes = (path, c) => {
    switch (path) {
      case '/v1/register': return json(200, { token: 't', node: 'phone' })
      case '/v1/peers': return json(200, { you: { node: 'phone' }, peers: s.peers })
      case '/v1/chat/threads': return json(200, { threads: [] })
      case '/v1/chat/sessions': return json(200, { sessions: {} })
      case '/v1/chat/thread': return json(200, { entries: [] })
      case '/v1/chat/activity': return json(200, { events: [], status: 'idle' })
      case '/v1/chat/agents': return json(200, { agents: [] })
      case '/v1/chat/tasks': return json(200, { own: null, others: [] })
      case '/v1/chat/asks': return json(200, { asks: [], counts: { blocking: 0, open: 0, info: 0, answered: 0, badge: 0 } })
      case '/v1/chat/asks/count': return json(200, { blocking: 0, open: 0, info: 0, answered: 0, badge: 0 })
      case '/v1/chat/push/prefs': return json(200, { scope: 'all', scopes: ['all', 'mine'], muted: [] })
      case '/v1/agentd/sessions': return json(200, { sessions: [] })
      case '/v1/chat/search': return typeof s.search === 'function' ? s.search(c) : s.search
      default: return undefined
    }
  }
  return { s, routes }
}

// one session hit, an outgoing and an incoming message hit, and a report hit; every string holds markup to escape
const hits = (q = 'he') => ({
  q,
  sessions: [{ peer: 'pc/dev', title: 'dev <b>', sub: 'pc &middot; /home/me/proj' }],
  messages: [
    { peer: 'pc/dev', id: 'm1', at: 1790000000000, dir: 'out', snippet: 'hello <b>x</b>' },
    { peer: 'mac/ops', id: 'm2', at: 1790000000000, dir: 'in', snippet: 'hello you' },
  ],
  reports: [{ report_id: 'r1', title: 'Hello <i>report</i>', project: 'proj & co', at: 1790000000000, snippet: 'hello body' }],
})

async function searchFor(page, q) {
  page.els.searchq.value = q
  page.els.searchq.fire('input')
  page.fire(300)
}

test('the home list has a Search row that opens the screen; the field shows there and nowhere else', async () => {
  const page = openPage({ routes: hubOf().routes })
  await until(() => page.text().includes('data-search="1"'), 'search row')
  page.els.view.fire('click', tap('data-search', '1'))
  assert.equal(page.hash(), '#/search')
  await until(() => page.run('searchView') === true, 'search route')
  assert.equal(page.els.searchq.hidden, false, 'the search field is shown')
  assert.equal(page.els.title.textContent, 'Search')
  assert.match(page.results(), /Type at least 2 characters/, 'the prompt before typing')
  assert.equal(page.searchGets().length, 0, 'no request for an empty query')
})

test('the tailnet page has no Search row and does not route to the search screen', async () => {
  const page = openPage({ routes: hubOf().routes, remote: false })
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  assert.doesNotMatch(page.text(), /data-search="1"/, 'no Search row')
  page.go('#/search')
  await sleep(20)
  assert.equal(page.run('searchView'), false, 'the route falls through to the list')
  assert.equal(page.searchGets().length, 0)
})

test('typing waits for the 300 ms debounce and asks once with the session and the trimmed query', async () => {
  const page = openPage({ routes: hubOf({ search: () => json(200, hits()) }).routes })
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  page.go('#/search')
  await until(() => page.run('searchView'), 'search route')

  await searchFor(page, '  he  ')
  assert.equal(page.searchGets().length, 0, 'nothing is sent before the debounce')
  await until(() => page.searchGets().length === 1, 'search request')
  const c = page.searchGets()[0]
  assert.equal(c.query.get('session'), 'mobile')
  assert.equal(c.query.get('q'), 'he', 'the query is trimmed')
  assert.match(c.url, /[?&]q=he(&|$)/)
})

test('a query under 2 characters sends nothing and says so', async () => {
  const page = openPage({ routes: hubOf({ search: () => json(200, hits()) }).routes })
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  page.go('#/search')
  await until(() => page.run('searchView'), 'search route')

  await searchFor(page, 'h')
  await until(() => /Type at least 2 characters/.test(page.results()), 'the prompt')
  assert.equal(page.searchGets().length, 0, 'a one-character query is not sent')
})

test('sessions, messages and reports render under their heads, every string escaped', async () => {
  const page = openPage({ hash: '#/search/he', routes: hubOf({ search: () => json(200, hits()) }).routes })
  await until(() => page.searchGets().length === 1, 'search request')
  await until(() => /Sessions \(1\)/.test(page.results()), 'results')

  const t = page.results()
  assert.match(t, /Messages \(2\)/, 'the messages head counts them')
  assert.match(t, /Reports \(1\)/, 'the reports head counts them')
  assert.match(t, /data-peer="pc\/dev"/, 'a session row opens the thread')
  assert.match(t, /data-repopen="r1"/, 'a report row opens the report')
  assert.match(t, /dev &lt;b&gt;/, 'a session title is escaped')
  assert.match(t, /you &middot;|You &middot;/, 'an outgoing message is marked')
  assert.match(t, /Agent &middot;/, 'an incoming message is marked')
  assert.match(t, /hello &lt;b&gt;x&lt;\/b&gt;/, 'a snippet is escaped')
  assert.match(t, /Hello &lt;i&gt;report&lt;\/i&gt;/, 'a report title is escaped')
  assert.match(t, /proj &amp; co/, 'a report project is escaped')
  assert.doesNotMatch(t, /<b>x<\/b>/, 'no message text is markup')
  assert.doesNotMatch(t, /<i>report<\/i>/, 'no report title is markup')
})

test('no hit says Nothing found for the query', async () => {
  const page = openPage({ hash: '#/search/zz', routes: hubOf({ search: () => json(200, { q: 'zz', sessions: [], messages: [], reports: [] }) }).routes })
  await until(() => /Nothing found for "zz"/.test(page.results()), 'nothing found')
})

test('a bad query, an offline hub and any other failure each say so and offer Retry', async () => {
  const cases = [
    [() => json(400, { error: 'bad_query', message: 'q must be 2-100 characters' }), /Type 2 to 100 characters/],
    [() => json(503, { error: 'offline', message: 'hub offline' }), /The hub is offline\./],
    [() => json(500, { error: 'boom', message: 'nope' }), /Search failed/],
  ]
  for (const [reply, re] of cases) {
    const page = openPage({ hash: '#/search/he', routes: hubOf({ search: reply }).routes })
    await until(() => re.test(page.results()), String(re))
    assert.match(page.results(), /data-searchretry="1"/, 'a Retry button')
  }
})

test('Retry asks again with the same query and draws the results', async () => {
  const { s, routes } = hubOf({ search: () => json(503, { error: 'offline' }) })
  const page = openPage({ hash: '#/search/he', routes })
  await until(() => /The hub is offline\./.test(page.results()), 'offline text')

  s.search = () => json(200, hits())
  page.els.view.fire('click', tap('data-searchretry', '1'))
  await until(() => page.searchGets().length === 2, 'retry request')
  assert.equal(page.searchGets()[1].query.get('q'), 'he')
  await until(() => /Reports \(1\)/.test(page.results()), 'the retry loads the results')
})

test('tapping a session or a message opens its thread, a report opens the report', async () => {
  const routes = hubOf({ search: () => json(200, hits()) }).routes
  const page = openPage({ hash: '#/search/he', routes })
  await until(() => /Sessions \(1\)/.test(page.results()), 'results')

  page.els.view.fire('click', tap('data-peer', 'pc/dev'))
  assert.equal(page.hash(), '#/peer/pc%2Fdev')

  const other = openPage({ hash: '#/search/he', routes: hubOf({ search: () => json(200, hits()) }).routes })
  await until(() => /Reports \(1\)/.test(other.results()), 'results again')
  other.els.view.fire('click', tap('data-repopen', 'r1'))
  assert.equal(other.hash(), '#/reports/r1')
})

test('Back leaves the search screen, hides the field and shows the list again', async () => {
  const page = openPage({ hash: '#/search/he', routes: hubOf({ search: () => json(200, hits()) }).routes })
  await until(() => page.run('searchView'), 'search route')

  page.els.back.click()
  assert.equal(page.hash(), '')
  await until(() => page.run('searchView') === false, 'the search screen is left')
  assert.equal(page.els.searchq.hidden, true, 'the field is hidden again')
  await until(() => page.text().includes('data-search="1"'), 'home list')
})

test('a query in the hash fills the field, decodes, and searches at once', async () => {
  const page = openPage({ hash: '#/search/a%20b', routes: hubOf({ search: () => json(200, { q: 'a b', sessions: [], messages: [], reports: [] }) }).routes })
  await until(() => page.searchGets().length === 1, 'search request')
  assert.equal(page.els.searchq.value, 'a b', 'the field carries the decoded query')
  assert.equal(page.searchGets()[0].query.get('q'), 'a b')
  await until(() => /Nothing found for "a b"/.test(page.results()), 'drawn')

  const bare = openPage({ hash: '#/search', routes: hubOf().routes })
  await until(() => bare.run('searchView'), 'bare search route')
  assert.equal(bare.searchGets().length, 0, 'the bare screen asks nothing')
  assert.match(bare.results(), /Type at least 2 characters/)
})

test('an answer that lands after the search screen was left is dropped', async () => {
  let release
  const slow = new Promise(r => { release = r })
  const page = openPage({ hash: '#/search/he', routes: hubOf({ search: () => slow }).routes })
  await until(() => page.searchGets().length === 1, 'request in flight')
  assert.match(page.results(), /Searching/)

  page.go('')      // leave the search screen before it answers
  await until(() => page.run('searchView') === false, 'back home')
  release(json(200, hits()))
  await sleep(30)
  assert.doesNotMatch(page.results(), /Sessions \(1\)/, 'the late answer never draws')
  assert.match(page.results(), /Searching/, 'the screen kept the state it had when it was left')
})

test('an answer to an older query never replaces the results of a newer one', async () => {
  let release
  const slow = new Promise(r => { release = r })
  const { s, routes } = hubOf({ search: c => (c.query.get('q') === 'older' ? slow : json(200, { q: 'newer', sessions: [{ peer: 'pc/dev', title: 'Newer hit', sub: 'pc' }], messages: [], reports: [] })) })
  const page = openPage({ hash: '#/search/older', routes })
  await until(() => page.searchGets().length === 1, 'first request in flight')

  await searchFor(page, 'newer')
  await until(() => page.searchGets().length === 2 && /Newer hit/.test(page.results()), 'the newer answer')

  release(json(200, { q: 'older', sessions: [{ peer: 'pc/dev', title: 'Older hit', sub: 'pc' }], messages: [], reports: [] }))
  await sleep(30)
  assert.doesNotMatch(page.results(), /Older hit/, 'the older answer is ignored')
  assert.match(page.results(), /Newer hit/, 'the newer results stay')
  assert.equal(page.run('searchQ'), 'newer')
})

test('session text hits render under their own head, escaped, and open the thread; a cut search says so', async () => {
  const activity = [{ peer: 'pc/dev', seq: 7, at: 1790000000000, role: 'assistant', snippet: 'found <b>y</b>' }, { peer: 'mac/ops', seq: 2, at: 1790000000000, role: 'user', snippet: 'asked' }]
  const page = openPage({ hash: '#/search/he', routes: hubOf({ search: () => json(200, { q: 'he', sessions: [], messages: [], reports: [], activity, activity_partial: true }) }).routes })
  await until(() => /Session text \(2, search stopped early\)/.test(page.results()), 'session text head')
  const t = page.results()
  assert.match(t, /data-peer="pc\/dev"/)
  assert.match(t, /Agent &middot;/)
  assert.match(t, /Prompt &middot;/)
  assert.match(t, /found &lt;b&gt;y&lt;\/b&gt;/)
  assert.doesNotMatch(t, /<b>y<\/b>|Nothing found/)
})
