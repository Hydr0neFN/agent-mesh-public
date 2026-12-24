// The open session's "Changes" screens: the thread header button, the git status list of the session folder and one file's
// diff (GET /v1/agentd/repo and /v1/agentd/repo/diff, lib/repoview.js on the machine). The page script runs against a DOM
// shim and a scripted fake hub; nothing here talks to a real hub.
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
  const ids = ['view', 'input', 'composer', 'back', 'title', 'conn', 'toast', 'send', 'staged', 'camera', 'attach', 'photo', 'pick', 'bell', 'scope', 'mute', 'stopturn', 'repobtn', 'logout', 'ptr', 'filter', 'agentchips']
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
    setTimeout: (fn, ms) => { timers.push({ fn, ms, id: timers.length + 1 }); return timers.length },
    clearTimeout: id => { cleared.add(id) },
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
    repoGets: () => calls.filter(c => c.method === 'GET' && c.path === '/v1/agentd/repo'),
    diffGets: () => calls.filter(c => c.method === 'GET' && c.path === '/v1/agentd/repo/diff'),
  }
}

const peer = (name, o = {}) => ({ address: name, peer: name, node: name.split('/')[0], session: name.split('/')[1], online: true, last_seen: 1790000000000, ...o })

function hubOf(state = {}) {
  const s = {
    peers: [peer('pc/dev', { session_id: 'c1', cwd: '/home/me/proj' }), peer('pc/nocwd', { session_id: 'c2' })],
    repo: json(200, { ok: true, repo: true, root: '/home/me/proj', branch: 'main', files: [] }),
    diff: json(200, { ok: true, path: 'a.js', status: 'M', diff: '', truncated: false, binary: false }),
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
      case '/v1/agentd/repo': return typeof s.repo === 'function' ? s.repo(c) : s.repo
      case '/v1/agentd/repo/diff': return typeof s.diff === 'function' ? s.diff(c) : s.diff
      default: return undefined
    }
  }
  return { s, routes }
}

async function thread(page, name = 'pc/dev') {
  page.go('#/peer/' + encodeURIComponent(name))
  await until(() => page.run('peer') === name && page.run('screen') === 'feed', 'thread route')
  await until(() => page.text().includes('No messages yet'), 'thread render')
}

test('the button is hidden on the plain origin and for a session without a cwd; shown in a remote thread with one', async () => {
  const plain = openPage({ routes: hubOf().routes, remote: false })
  await until(() => plain.text().includes('data-peer="pc/dev"'), 'home list')
  await thread(plain)
  assert.equal(plain.els.repobtn.hidden, true, 'no Changes on the tailnet origin')

  const nocwd = openPage({ routes: hubOf().routes })
  await until(() => nocwd.text().includes('data-peer="pc/dev"'), 'home list')
  await thread(nocwd, 'pc/nocwd')
  assert.equal(nocwd.els.repobtn.hidden, true, 'the record has no cwd')

  const page = openPage({ routes: hubOf().routes })
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  assert.equal(page.els.repobtn.hidden, true, 'no Changes on the list')
  await thread(page)
  await until(() => page.els.repobtn.hidden === false, 'Changes visible')
  assert.equal(page.els.repobtn.textContent, 'Changes')

  page.els.repobtn.click()
  assert.equal(page.hash(), '#/peer/pc%2Fdev/changes')
  await until(() => page.run('screen') === 'changes', 'changes route')
})

test('the list request carries node and dir; rows escape the file names and colour the status', async () => {
  const files = [
    { path: 'docs/<b>x</b>.js', status: 'M', add: 3, del: 1 },
    { path: 'src/new.js', status: 'A', add: 10, del: 0 },
    { path: 'gone.js', status: 'D', add: 0, del: 7 },
    { path: '?weird', status: '?', add: 0, del: 0 },
  ]
  const { routes } = hubOf({ repo: json(200, { ok: true, repo: true, root: '/home/me/proj', branch: 'feature/x', files }) })
  const page = openPage({ routes })
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  await thread(page)
  await until(() => page.els.repobtn.hidden === false, 'Changes visible')
  page.els.repobtn.click()
  await until(() => page.repoGets().length === 1, 'repo request')
  const call = page.repoGets()[0]
  assert.equal(call.query.get('node'), 'pc')
  assert.equal(call.query.get('dir'), '/home/me/proj')
  assert.match(call.url, /dir=%2Fhome%2Fme%2Fproj/, 'the directory is URL-encoded')
  await until(() => page.text().includes('data-diffpath='), 'rows')

  assert.match(page.text(), /feature\/x/, 'the branch')
  assert.match(page.text(), /4 files/)
  assert.ok(!page.text().includes('<b>x</b>.js'), 'the file name is not markup')
  assert.match(page.text(), /&lt;b&gt;x&lt;\/b&gt;\.js/, 'the file name is escaped')
  assert.match(page.text(), /class="fst M">M</)
  assert.match(page.text(), /class="fst A">A</)
  assert.match(page.text(), /class="fst D">D</)
  assert.match(page.text(), /class="fst Q">\?</)
  assert.match(page.text(), /class="fadd">\+3<\/b> <b class="fdel">-1</)
  assert.match(page.text(), /class="fdir">docs\//)
  assert.match(page.text(), /class="fname">b&gt;\.js/)      // the part after the last slash
})

test('states: not a repo, clean, an error with Retry, offline, truncated', async () => {
  const notRepo = openPage({ routes: hubOf({ repo: json(200, { ok: true, repo: false }) }).routes })
  await until(() => notRepo.text().includes('data-peer="pc/dev"'), 'list')
  await notRepo.go('#/peer/pc%2Fdev/changes')
  await until(() => /This folder is not a git repository/.test(notRepo.text()), 'not a repo')

  const clean = openPage({ routes: hubOf().routes })
  await until(() => clean.text().includes('data-peer="pc/dev"'), 'list')
  await clean.go('#/peer/pc%2Fdev/changes')
  await until(() => /No changes\. The working tree is clean\./.test(clean.text()), 'clean tree')
  assert.match(clean.text(), /class="reporefresh"/, 'a Refresh button')

  const { s, routes } = hubOf({ repo: json(422, { error: 'git_failed', message: 'git could not read this folder' }) })
  const err = openPage({ routes })
  await until(() => err.text().includes('data-peer="pc/dev"'), 'list')
  await err.go('#/peer/pc%2Fdev/changes')
  await until(() => /git could not read this folder/.test(err.text()), 'error message')
  assert.match(err.text(), /data-reporetry/, 'a Retry button')
  s.repo = json(200, { ok: true, repo: true, branch: 'main', files: [{ path: 'a.js', status: 'M', add: 1, del: 0 }] })
  err.els.view.fire('click', tap('data-reporetry', '1'))
  await until(() => err.repoGets().length === 2 && err.text().includes('data-diffpath="a.js"'), 'retry loads')

  const off = openPage({ routes: hubOf({ repo: json(503, { error: 'offline', message: 'machine offline' }) }).routes })
  await until(() => off.text().includes('data-peer="pc/dev"'), 'list')
  await off.go('#/peer/pc%2Fdev/changes')
  await until(() => /That machine is offline\./.test(off.text()), 'offline text')

  const trunc = openPage({ routes: hubOf({ repo: json(200, { ok: true, repo: true, branch: 'main', files: [{ path: 'a.js', status: 'M', add: 1, del: 0 }], truncated: true }) }).routes })
  await until(() => trunc.text().includes('data-peer="pc/dev"'), 'list')
  await trunc.go('#/peer/pc%2Fdev/changes')
  await until(() => /Showing the first 1 files/.test(trunc.text()), 'truncated notice')
})

test('a row opens the diff: the encoded path, colouring, escaping and the notices', async () => {
  const files = [{ path: 'src/a b.js', status: 'M', add: 2, del: 1 }]
  const diffText = 'diff --git a/src/a b.js b/src/a b.js\nindex 111..222 100644\n--- a/src/a b.js\n+++ b/src/a b.js\n@@ -1,2 +1,2 @@\n-old <i>x</i>\n+new <img src=x onerror=alert(1)>\n same\n'
  const { routes } = hubOf({
    repo: json(200, { ok: true, repo: true, branch: 'main', files }),
    diff: json(200, { ok: true, path: 'src/a b.js', status: 'M', diff: diffText, truncated: true, binary: false }),
  })
  const page = openPage({ routes })
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  await thread(page)
  await until(() => page.els.repobtn.hidden === false, 'Changes visible')
  page.els.repobtn.click()
  await until(() => page.text().includes('data-diffpath="src/a b.js"'), 'row')
  page.els.view.fire('click', tap('data-diffpath', 'src/a b.js'))
  assert.equal(page.hash(), '#/peer/pc%2Fdev/diff/src%2Fa%20b.js')
  await until(() => page.diffGets().length === 1, 'diff request')
  const call = page.diffGets()[0]
  assert.equal(call.query.get('node'), 'pc')
  assert.equal(call.query.get('dir'), '/home/me/proj')
  assert.equal(call.query.get('path'), 'src/a b.js')
  assert.match(call.url, /path=src%2Fa%20b\.js/, 'the path is one encoded segment')
  await until(() => /class="diff"/.test(page.text()), 'diff rendered')

  assert.match(page.text(), /class="dadd">\+new &lt;img src=x onerror=alert\(1\)&gt;/)
  assert.doesNotMatch(page.text(), /<img src=x/, 'a diff line is not markup')
  assert.match(page.text(), /class="ddel">-old &lt;i&gt;x&lt;\/i&gt;/)
  assert.match(page.text(), /class="dhunk">@@ -1,2 \+1,2 @@/)
  assert.match(page.text(), /class="dmeta">diff --git/)
  assert.match(page.text(), /class="dmeta">--- a\/src\/a b\.js/)
  assert.match(page.text(), /class="dmeta">\+\+\+ b\/src\/a b\.js/)
  assert.match(page.text(), /The diff is cut at 200 KB/)
  assert.match(page.els.title.innerHTML, /<small>a b\.js/, 'the title names the file')

  // back: diff -> changes -> thread
  page.els.back.click()
  assert.equal(page.hash(), '#/peer/pc%2Fdev/changes')
  await until(() => page.run('screen') === 'changes' && /data-diffpath/.test(page.text()), 'changes again')
  page.els.back.click()
  assert.equal(page.hash(), '#/peer/pc%2Fdev')
  await until(() => page.run('screen') === 'feed' && /No messages yet/.test(page.text()), 'thread again')
  assert.equal(page.els.repobtn.hidden, false, 'the header button is back in the thread')
})

test('binary, sensitive and an empty diff each say so', async () => {
  const cases = [
    [json(200, { ok: true, binary: true, diff: '', truncated: false }), /Binary file, no preview/],
    [json(200, { ok: true, binary: false, sensitive: true, diff: '', truncated: false }), /This file is hidden because it may hold secrets/],
    [json(200, { ok: true, binary: false, diff: '', truncated: false }), /No textual changes/],
  ]
  for (const [reply, re] of cases) {
    const { routes } = hubOf({ repo: json(200, { ok: true, repo: true, branch: 'main', files: [{ path: 'a.js', status: 'M', add: 1, del: 0 }] }), diff: reply })
    const page = openPage({ routes })
    await until(() => page.text().includes('data-peer="pc/dev"'), 'list')
    await page.go('#/peer/pc%2Fdev/changes')
    await until(() => page.text().includes('data-diffpath="a.js"'), 'row')
    page.els.view.fire('click', tap('data-diffpath', 'a.js'))
    await until(() => re.test(page.text()), String(re))
  }
})

test('a late answer for a screen that was left is dropped', async () => {
  let release
  const slow = new Promise(r => { release = r })
  const { routes } = hubOf({ repo: () => slow })
  const page = openPage({ routes })
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  await thread(page)
  await until(() => page.els.repobtn.hidden === false, 'Changes visible')
  page.els.repobtn.click()
  await until(() => page.repoGets().length === 1, 'repo request in flight')
  assert.match(page.text(), /Loading changes/, 'loading state')

  page.go('#/peer/pc%2Fdev')      // leave the Changes screen before it answers
  await until(() => page.run('screen') === 'feed' && /No messages yet/.test(page.text()), 'back in the thread')
  release(json(200, { ok: true, repo: true, branch: 'stale-branch', files: [{ path: 'late.js', status: 'M', add: 1, del: 0 }] }))
  await sleep(30)
  assert.doesNotMatch(page.text(), /late\.js|stale-branch/, 'the late answer never renders')
  assert.equal(page.run('screen'), 'feed')
})
