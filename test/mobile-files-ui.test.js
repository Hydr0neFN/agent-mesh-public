// The open session's read-only Files browser and file viewer: the folder listing (GET /v1/agentd/fs) and one text file
// (GET /v1/agentd/file), both from lib/repoview.js on the machine. The page script runs against a DOM shim and a scripted
// fake hub; nothing here talks to a real hub.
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
// a click that hits no element the page knows: a hidden row is a plain div, so it has no data attribute to find
const noTap = () => ({ target: { closest: () => null } })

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
    fsGets: () => calls.filter(c => c.method === 'GET' && c.path === '/v1/agentd/fs'),
    fileGets: () => calls.filter(c => c.method === 'GET' && c.path === '/v1/agentd/file'),
  }
}

const peer = (name, o = {}) => ({ address: name, peer: name, node: name.split('/')[0], session: name.split('/')[1], online: true, last_seen: 1790000000000, ...o })

function hubOf(state = {}) {
  const s = {
    peers: [peer('pc/dev', { session_id: 'c1', cwd: '/home/me/proj' }), peer('pc/nocwd', { session_id: 'c2' })],
    repo: json(200, { ok: true, repo: true, root: '/home/me/proj', branch: 'main', files: [] }),
    diff: json(200, { ok: true, path: 'a.js', status: 'M', diff: '', truncated: false, binary: false }),
    fs: json(200, { ok: true, path: '', entries: [] }),
    file: json(200, { ok: true, path: 'a.js', size: 0, text: '', truncated: false }),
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
      case '/v1/agentd/fs': return typeof s.fs === 'function' ? s.fs(c) : s.fs
      case '/v1/agentd/file': return typeof s.file === 'function' ? s.file(c) : s.file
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

async function filesAt(page, dir) {
  page.go('#/peer/pc%2Fdev/files' + (dir ? '/' + encodeURIComponent(dir) : ''))
  await until(() => page.run('screen') === 'files' && page.run('filesDir') === dir, 'files route ' + dir)
}

test('the Changes head has a Files button that opens the folder at the session root', async () => {
  const { routes } = hubOf()
  const page = openPage({ routes })
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  page.go('#/peer/pc%2Fdev/changes')
  await until(() => page.run('screen') === 'changes' && page.text().includes('data-repofiles="1"'), 'Files button')
  page.els.view.fire('click', tap('data-repofiles', '1'))
  assert.equal(page.hash(), '#/peer/pc%2Fdev/files')
  await until(() => page.run('screen') === 'files', 'files route')
  await until(() => page.fsGets().length === 1, 'fs request')
  assert.equal(page.run('filesDir'), '')
})

test('the root listing has no path parameter; node and dir are encoded', async () => {
  const { routes } = hubOf({ fs: json(200, { ok: true, path: '', entries: [{ name: 'a.js', type: 'file', size: 12 }] }) })
  const page = openPage({ routes })
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  await filesAt(page, '')
  await until(() => page.fsGets().length === 1, 'fs request')
  const call = page.fsGets()[0]
  assert.equal(call.query.get('node'), 'pc')
  assert.equal(call.query.get('dir'), '/home/me/proj')
  assert.equal(call.query.get('path'), null, 'the root carries no path parameter')
  assert.match(call.url, /dir=%2Fhome%2Fme%2Fproj/, 'the directory is URL-encoded')
  assert.doesNotMatch(call.url, /[?&]path=/, 'no path parameter at the root')
  await until(() => page.text().includes('data-filepath="a.js"'), 'file row')
  assert.match(page.text(), /data-fileschanges="1"/, 'a Changes button on the Files head')
  assert.match(page.text(), /data-filesrefresh="1"/, 'a Refresh button')
})

test('directories and files render, sizes are formatted, a hidden entry is greyed and not tappable', async () => {
  const entries = [
    { name: 'src', type: 'dir' },
    { name: 'a.js', type: 'file', size: 512 },
    { name: 'big.bin', type: 'file', size: 2048 },
    { name: 'huge.bin', type: 'file', size: 3 * 1024 * 1024 },
    { name: '<b>x</b>', type: 'file', size: 1 },
    { name: 'secret.txt', type: 'file', size: 99, hidden: true },
  ]
  const { routes } = hubOf({ fs: json(200, { ok: true, path: '', entries }) })
  const page = openPage({ routes })
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  await filesAt(page, '')
  await until(() => page.text().includes('data-filesdir="src"'), 'rows')

  const t = page.text()
  assert.match(t, /data-filesdir="src"/, 'a directory row')
  assert.match(t, /data-filepath="a\.js"/, 'a file row')
  assert.match(t, /<span class="fnum">512 B<\/span>/, 'bytes')
  assert.match(t, /<span class="fnum">2 KB<\/span>/, 'kilobytes')
  assert.match(t, /<span class="fnum">3 MB<\/span>/, 'megabytes')
  assert.match(t, /<span class="ficon">▸<\/span>/, 'the folder glyph')
  assert.match(t, /<span class="ficon">•<\/span>/, 'the file glyph')
  assert.ok(!t.includes('<b>x</b>'), 'a name is never markup')
  assert.match(t, /&lt;b&gt;x&lt;\/b&gt;/, 'a name is escaped')

  assert.match(t, /class="frow fhidden"/, 'the hidden entry is greyed')
  assert.match(t, /class="fnum">hidden</, 'it says hidden instead of a size')
  assert.doesNotMatch(t, /data-filesdir="secret\.txt"/, 'a hidden directory is not tappable')
  assert.doesNotMatch(t, /data-filepath="secret\.txt"/, 'a hidden file is not tappable')

  const before = page.hash()
  page.els.view.fire('click', noTap())
  assert.equal(page.hash(), before, 'a tap on a hidden row does nothing')
  assert.equal(page.run('screen'), 'files')
})

test('the breadcrumbs name each ancestor; a nested directory links to each one', async () => {
  const { routes } = hubOf({ fs: json(200, { ok: true, path: 'a/b', entries: [] }) })
  const page = openPage({ routes })
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  await filesAt(page, 'a/b')
  await until(() => page.fsGets().length === 1, 'fs request')
  const call = page.fsGets()[0]
  assert.equal(call.query.get('path'), 'a/b')
  await until(() => /class="fscrumbs"/.test(page.text()), 'breadcrumbs')

  const t = page.text()
  assert.match(t, /data-filesdir="">\/<\/button>/, 'the root is a link')
  assert.match(t, /data-filesdir="a">a<\/button>/, 'the first ancestor is a link')
  assert.doesNotMatch(t, /data-filesdir="a\/b"/, 'the current folder is not a link')
  assert.match(t, /<span class="fscrumb">b<\/span>/, 'the current folder is plain text')
  assert.match(page.els.title.innerHTML, /<small>b</, 'the title names the folder')
})

test('tapping a directory and a file navigates with one encoded segment', async () => {
  const entries = [{ name: 'src', type: 'dir' }, { name: 'a b.js', type: 'file', size: 3 }]
  const { routes } = hubOf({ fs: json(200, { ok: true, path: '', entries }), file: json(200, { ok: true, path: 'a b.js', size: 3, text: 'x\n', truncated: false }) })
  const page = openPage({ routes })
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  await filesAt(page, '')
  await until(() => page.text().includes('data-filesdir="src"'), 'rows')

  page.els.view.fire('click', tap('data-filesdir', 'src'))
  assert.equal(page.hash(), '#/peer/pc%2Fdev/files/src')
  await until(() => page.fsGets().length === 2 && page.run('filesDir') === 'src', 'nested listing')
  assert.equal(page.fsGets()[1].query.get('path'), 'src')

  page.go('#/peer/pc%2Fdev/files')
  await until(() => page.run('filesDir') === '' && page.text().includes('data-filepath="a b.js"'), 'root again')
  page.els.view.fire('click', tap('data-filepath', 'a b.js'))
  assert.equal(page.hash(), '#/peer/pc%2Fdev/file/a%20b.js')
  await until(() => page.fileGets().length === 1 && page.run('screen') === 'file', 'file request')
  const call = page.fileGets()[0]
  assert.equal(call.query.get('node'), 'pc')
  assert.equal(call.query.get('dir'), '/home/me/proj')
  assert.equal(call.query.get('path'), 'a b.js')
  assert.match(call.url, /path=a%20b\.js/, 'the path is one encoded segment')
})

test('the viewer numbers the lines, escapes the text, and shows the truncated, empty and capped notices', async () => {
  const text = 'line one\n<b>two</b>\n'
  const { routes } = hubOf({ file: json(200, { ok: true, path: 'src/a b.js', size: 2048, text, truncated: true }) })
  const page = openPage({ routes })
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  page.go('#/peer/pc%2Fdev/file/' + encodeURIComponent('src/a b.js'))
  await until(() => page.run('screen') === 'file' && page.text().includes('class="fileview"'), 'viewer')

  const t = page.text()
  assert.match(t, /<span class="ln">1<\/span>line one/)
  assert.match(t, /<span class="ln">2<\/span>&lt;b&gt;two&lt;\/b&gt;/)
  assert.doesNotMatch(t, /<b>two<\/b>/, 'the file text is not markup')
  assert.match(t, /<span class="fpath">src\/a b\.js<\/span>/, 'the path')
  assert.match(t, /<span class="fnum">2 KB<\/span>/, 'the size')
  assert.match(t, /The file is cut at 200 KB/, 'the truncated notice')
  assert.match(page.els.title.innerHTML, /<small>a b\.js/, 'the title names the file')

  const empty = openPage({ routes: hubOf({ file: json(200, { ok: true, path: 'e.txt', size: 0, text: '', truncated: false }) }).routes })
  await until(() => empty.text().includes('data-peer="pc/dev"'), 'home list')
  empty.go('#/peer/pc%2Fdev/file/e.txt')
  await until(() => /This file is empty/.test(empty.text()), 'empty notice')

  const many = Array.from({ length: 5001 }, (_, i) => 'l' + i).join('\n')
  const capped = openPage({ routes: hubOf({ file: json(200, { ok: true, path: 'm.txt', size: 9999, text: many, truncated: false }) }).routes })
  await until(() => capped.text().includes('data-peer="pc/dev"'), 'home list')
  capped.go('#/peer/pc%2Fdev/file/m.txt')
  await until(() => /Showing the first 5000 lines/.test(capped.text()), 'line cap notice')
  assert.match(capped.text(), /<span class="ln">5000<\/span>l4999/)
  assert.doesNotMatch(capped.text(), /<span class="ln">5001<\/span>/)
})

test('binary, sensitive and missing files each say so', async () => {
  const cases = [
    [json(422, { error: 'not_text', message: 'binary file' }), /Binary file, no preview/],
    [json(403, { error: 'denied', message: 'that file is not shown' }), /This file is hidden because it may hold secrets/],
    [json(422, { error: 'not_found', message: 'no such file' }), /That file no longer exists/],
  ]
  for (const [reply, re] of cases) {
    const { routes } = hubOf({ file: reply })
    const page = openPage({ routes })
    await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
    page.go('#/peer/pc%2Fdev/file/a.js')
    await until(() => re.test(page.text()), String(re))
  }
})

test('a 503 from the listing says the machine is offline and offers Retry', async () => {
  const { s, routes } = hubOf({ fs: json(503, { error: 'offline', message: 'machine offline' }) })
  const page = openPage({ routes })
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  await filesAt(page, '')
  await until(() => /That machine is offline\./.test(page.text()), 'offline text')
  assert.match(page.text(), /data-filesretry/, 'a Retry button')
  s.fs = json(200, { ok: true, path: '', entries: [{ name: 'late.js', type: 'file', size: 1 }] })
  page.els.view.fire('click', tap('data-filesretry', '1'))
  await until(() => page.fsGets().length === 2 && page.text().includes('data-filepath="late.js"'), 'retry loads')
})

test('back walks file -> its folder -> each parent -> the thread', async () => {
  const { routes } = hubOf({
    fs: json(200, { ok: true, path: '', entries: [] }),
    file: json(200, { ok: true, path: 'a/b/c.txt', size: 1, text: 'x\n', truncated: false }),
  })
  const page = openPage({ routes })
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  page.go('#/peer/pc%2Fdev/file/' + encodeURIComponent('a/b/c.txt'))
  await until(() => page.run('screen') === 'file' && page.text().includes('class="fileview"'), 'viewer')

  page.els.back.click()
  assert.equal(page.hash(), '#/peer/pc%2Fdev/files/a%2Fb')
  await until(() => page.run('screen') === 'files' && page.run('filesDir') === 'a/b', 'files dir a/b')

  page.els.back.click()
  assert.equal(page.hash(), '#/peer/pc%2Fdev/files/a')
  await until(() => page.run('screen') === 'files' && page.run('filesDir') === 'a', 'files dir a')

  page.els.back.click()
  assert.equal(page.hash(), '#/peer/pc%2Fdev/files')
  await until(() => page.run('screen') === 'files' && page.run('filesDir') === '', 'files root')

  page.els.back.click()
  assert.equal(page.hash(), '#/peer/pc%2Fdev')
  await until(() => page.run('screen') === 'feed' && /No messages yet/.test(page.text()), 'thread again')
})

test('a late listing answer for a screen that was left is dropped', async () => {
  let release
  const slow = new Promise(r => { release = r })
  const { routes } = hubOf({ fs: () => slow })
  const page = openPage({ routes })
  await until(() => page.text().includes('data-peer="pc/dev"'), 'home list')
  page.go('#/peer/pc%2Fdev/files')
  await until(() => page.fsGets().length === 1, 'fs request in flight')
  assert.match(page.text(), /Loading files/, 'loading state')

  page.go('#/peer/pc%2Fdev')      // leave the Files screen before it answers
  await until(() => page.run('screen') === 'feed' && /No messages yet/.test(page.text()), 'back in the thread')
  release(json(200, { ok: true, path: '', entries: [{ name: 'late-dir', type: 'dir' }] }))
  await sleep(30)
  assert.doesNotMatch(page.text(), /late-dir/, 'the late answer never renders')
  assert.equal(page.run('screen'), 'feed')
})
