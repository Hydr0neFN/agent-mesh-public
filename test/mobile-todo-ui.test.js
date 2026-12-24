// The Todo screen (#/todo, #/todo/new): the home tile's open count, the cards (target chip, origin badge, run status from the
// agentd session list), Start prefilling the "+ New session" form, and "-> Todo" capture from reports and asks. The page script runs
// against a DOM shim and a scripted fake hub; nothing here talks to a real hub.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { chatAppJs, chatPage, CHAT_SW } from '../hub/chat.js'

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
// a click on an element matched by a class selector
const tapCls = cls => ({ target: { closest: sel => (sel === cls ? {} : null) } })

// A page wired to a fake hub: `routes(path-without-query, { method, query, body, url })` -> Response | undefined (404).
function openPage({ hash = '', routes, remote = true }) {
  const ids = ['view', 'input', 'composer', 'back', 'title', 'conn', 'toast', 'send', 'staged', 'camera', 'attach', 'photo', 'pick',
    'bell', 'scope', 'mute', 'stopturn', 'repobtn', 'logout', 'ptr', 'filter', 'agentchips', 'searchq', 'searchres',
    'newprompt', 'newname', 'newmode', 'newmodel', 'newmodelother', 'neweffort', 'newpath',
    'todotitle', 'todohandoff', 'todonode', 'tododir', 'todomodel', 'todomodelother', 'todoeffort', 'todomode', 'todonotify', 'todosendsheet']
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
    todoGets: () => calls.filter(c => c.method === 'GET' && c.path === '/v1/chat/todos'),
    starts: () => calls.filter(c => c.method === 'POST' && c.path === '/v1/agentd/start'),
  }
}

function hubOf(state = {}) {
  const s = {
    todos: () => json(200, { todos: [] }),
    machines: json(200, { machines: [] }),
    sessions: () => json(200, { sessions: [] }),
    dirs: json(200, { dirs: [], mode: 'headless', permission_mode: 'acceptEdits' }),
    browse: json(200, { path: '/home/me', parent: null, entries: [] }),
    start: () => json(200, { ok: true, status: 'running', id: 'a1' }),
    peers: () => json(200, { you: { node: 'phone' }, peers: [] }),
    agentdSend: () => json(200, { ok: true, id: 'a2' }),
    send: c => json(200, { ok: true, msg_id: 'm1', to: c.body.to }),
    asks: () => json(200, { asks: [], counts: { blocking: 0, open: 0, info: 0, answered: 0, badge: 0 } }),
    reports: () => json(200, { reports: [], counts: { unread: 0, total: 0, archived: 0 } }),
    report: () => json(200, { report: null }),
    ...state,
  }
  const routes = (path, c) => {
    switch (path) {
      case '/v1/register': return json(200, { token: 't', node: 'phone' })
      case '/v1/peers': return typeof s.peers === 'function' ? s.peers(c) : s.peers
      case '/v1/chat/threads': return json(200, { threads: [] })
      case '/v1/chat/sessions': return json(200, { sessions: {} })
      case '/v1/chat/activity': return json(200, { events: [], status: 'idle' })
      case '/v1/chat/agents': return json(200, { agents: [] })
      case '/v1/chat/tasks': return json(200, { own: null, others: [] })
      case '/v1/chat/asks': return s.asks(c)
      case '/v1/chat/asks/count': return json(200, { blocking: 0, open: 0, info: 0, answered: 0, badge: 0 })
      case '/v1/chat/push/prefs': return json(200, { scope: 'all', scopes: ['all', 'mine'], muted: [] })
      case '/v1/chat/todos': return typeof s.todos === 'function' ? s.todos(c) : s.todos
      case '/v1/chat/todos/update': return s.todoUpdate?.(c)
      case '/v1/agentd/machines': return typeof s.machines === 'function' ? s.machines(c) : s.machines
      case '/v1/agentd/sessions': return typeof s.sessions === 'function' ? s.sessions(c) : s.sessions
      case '/v1/agentd/dirs': return typeof s.dirs === 'function' ? s.dirs(c) : s.dirs
      case '/v1/agentd/browse': return typeof s.browse === 'function' ? s.browse(c) : s.browse
      case '/v1/agentd/start': return s.start(c)
      case '/v1/agentd/send': return typeof s.agentdSend === 'function' ? s.agentdSend(c) : s.agentdSend
      case '/v1/send': return typeof s.send === 'function' ? s.send(c) : s.send
      case '/v1/chat/reports': return typeof s.reports === 'function' ? s.reports(c) : s.reports
      case '/v1/chat/reports/get': return typeof s.report === 'function' ? s.report(c) : s.report
      default: return undefined
    }
  }
  return { s, routes }
}

const TID = 'td_000000000001'
const todo = (o = {}) => ({ id: TID, title: 'Fix the build', handoff: '', target: {}, status: 'open', origin: { kind: 'owner' }, runs: [], created_at: 1790000000000, updated_at: 1790000000000, ...o })
const FOOTER = `[todo ${TID}] When this work is finished, call the mesh tool todo_result with id "${TID}" and a one-line result.`

// The Todo screen with two agentd sessions on pc (one running, one done), a peer merged into the running one
// (same claude session id), one online peer on mac and one offline peer.
async function openTodoSend(state = {}, hash = '#/todo', item = todo()) {
  const { routes } = hubOf({
    todos: () => json(200, { todos: [item] }),
    machines: () => json(200, { machines: [{ node: 'pc', online: true }, { node: 'mac', online: true }] }),
    sessions: c => json(200, { sessions: c.query.get('node') === 'pc'
      ? [{ id: 'a1', status: 'running', title: 'Dev', claude_session: 'cs1' }, { id: 'a2', status: 'done', title: 'Old' }]
      : [] }),
    peers: () => json(200, { you: { node: 'phone' }, peers: [
      { node: 'pc', session: 'dev', address: 'pc/dev', online: true, session_id: 'cs1' },
      { node: 'mac', session: 'build', address: 'mac/build', online: true },
      { node: 'mac', session: 'away', address: 'mac/away', online: false },
    ] }),
    ...state,
  })
  const page = openPage({ hash, routes })
  await until(() => /data-todosend="/.test(page.text()), 'the Send to select')
  return page
}
const pickSend = (page, value) => page.els.view.fire('change', { target: { value, getAttribute: k => (k === 'data-todosend' ? TID : null) } })
const sendStart = page => page.els.view.fire('click', tap('data-todostart', TID))

async function openTodoStart(item, state = {}) {
  const { routes } = hubOf({
    todos: () => json(200, { todos: [item] }),
    machines: () => json(200, { machines: [{ node: 'pc', online: true }, { node: 'mac', online: true }] }),
    dirs: () => json(200, { dirs: [{ path: '/work', label: 'work', exists: true }], mode: 'headless' }),
    browse: () => json(200, { path: '/home/me', parent: null, entries: [] }),
    ...state,
  })
  const page = openPage({ hash: '#/todo', routes })
  await until(() => /data-todostart=/.test(page.text()), 'the card')
  page.els.view.fire('click', tap('data-todostart', TID))
  return page
}

test('the home tile shows the number of open todos', async () => {
  const { routes } = hubOf({ todos: () => json(200, { todos: [todo(), todo({ id: 'td_00000000000a', title: 'Second' }), todo({ id: 'td_00000000000b', status: 'done' })] }) })
  const page = openPage({ routes })
  await until(() => /data-todotile="1"/.test(page.text()), 'Todo tile')
  await until(() => /<span class="badge">2<\/span>/.test(page.text()), 'the open count')
  assert.match(page.text(), /data-todotile="1"/)
  assert.match(page.text(), /<span class="tlab">Todo<\/span>/)
  assert.doesNotMatch(page.text(), /<span class="badge">3<\/span>/, 'a closed todo is not counted')
})

test('the list draws the target chip, the session origin and the run status from the agentd session list', async () => {
  const t = todo({
    title: 'Fix <b>build</b>',
    target: { node: 'pc', dir: '/home/me/proj', model: 'sonnet', effort: 'high' },
    origin: { kind: 'session', node: 'pc', name: 'dev', conv: 'c1' },
    runs: [{ node: 'pc', id: 'a1', at: 1790000000000 }],
  })
  const { routes } = hubOf({
    todos: () => json(200, { todos: [t] }),
    machines: json(200, { machines: [{ node: 'pc', online: true }] }),
    sessions: c => json(200, { sessions: c.query.get('node') === 'pc' ? [{ id: 'a1', status: 'running', last_result: 'working\nmore lines' }] : [] }),
  })
  const page = openPage({ hash: '#/todo', routes })
  await until(() => /Fix &lt;b&gt;build&lt;\/b&gt;/.test(page.text()), 'the card')
  await until(() => /running/.test(page.text()), 'the run status')
  const html = page.text()
  assert.match(html, /pc · proj · sonnet\/high/, 'the target chip')
  assert.match(html, /from pc\/dev/, 'the origin badge')
  assert.match(html, /working/, 'the first line of the last result')
  assert.match(html, /data-todorun="pc\|a1"/, 'the run opens the session screen')
  assert.match(html, /data-todostart="/, 'a Start button')
  assert.match(html, /data-tododone="/, 'a Done button')
  assert.match(html, /data-tododrop="/, 'a Drop button')
})

test('Start prefills the form with the prompt, the name, the model and the effort, and startSession sends the todo id', async () => {
  const t = todo({
    title: 'Fix the build',
    handoff: 'Do it on my-desktop',
    target: { node: 'pc', dir: '/home/me/proj', model: 'sonnet', effort: 'high', mode: 'headless' },
  })
  const { routes } = hubOf({
    todos: () => json(200, { todos: [t] }),
    machines: json(200, { machines: [{ node: 'pc', online: true }] }),
    dirs: json(200, { dirs: [{ path: '/home/me/proj', label: 'proj', exists: true }], mode: 'headless', permission_mode: 'acceptEdits' }),
    browse: json(200, { path: '/home/me', parent: null, entries: [] }),
  })
  const page = openPage({ hash: '#/todo', routes })
  await until(() => /data-todostart="/.test(page.text()), 'the card')
  page.els.view.fire('click', tap('data-todostart', TID))
  assert.equal(page.hash(), '#/new/pc', 'the new-session flow opens on the target machine')

  await until(() => page.els.newprompt.value.includes('[todo ' + TID + ']'), 'the prefilled prompt')
  const prompt = page.els.newprompt.value
  assert.equal(prompt, `Fix the build\n\nDo it on my-desktop\n\n${FOOTER}`, 'the start message: title, handoff, full footer')
  assert.equal(page.els.newname.value, 'Fix the build', 'the name is the title')
  assert.equal(page.run('newModel'), 'sonnet')
  assert.equal(page.run('newEffort'), 'high')
  assert.equal(page.run('newMode'), 'headless')
  assert.match(page.text(), /<option value="sonnet" selected>/, 'the model select shows it')
  assert.match(page.text(), /From todo: Fix the build/, 'the form says where it came from')
  assert.doesNotMatch(page.text(), /Written by/)

  page.els.view.fire('click', tap('data-start', '1'))
  await until(() => page.calls.some(c => c.method === 'POST' && c.path === '/v1/agentd/start'), 'the start call')
  const start = page.calls.filter(c => c.method === 'POST' && c.path === '/v1/agentd/start')[0]
  assert.equal(start.body.todo, TID, 'the body links the run to the todo')
  assert.equal(start.body.node, 'pc')
  assert.equal(start.body.dir, '/home/me/proj')
  assert.match(start.body.prompt, /\[todo td_000000000001\]/)
})

test('a todo prefill expires at 10 minutes before it can fill the form', async () => {
  const page = await openTodoStart(todo({ target: { node: 'pc' } }))
  await until(() => /data-newdir="0"/.test(page.text()), 'the directory picker')
  page.run(`Date.now = () => ${page.run('pendingTodoPrefill.at') + 10 * 60_000}`)
  page.els.view.fire('click', tap('data-newdir', '0'))
  assert.equal(page.els.newprompt.value, '')
  assert.doesNotMatch(page.text(), /From todo:/)
  assert.equal(page.run('pendingTodoPrefill'), null)
  assert.equal(page.run('todoFill'), null)
})

test('Start does not send the todo id when the prefilled form has expired', async () => {
  const page = await openTodoStart(todo({ target: { node: 'pc', dir: '/work' } }))
  await until(() => page.els.newprompt.value.includes(FOOTER), 'the prefilled prompt')
  page.run(`Date.now = () => ${page.run('pendingTodoPrefill.at') + 10 * 60_000}`)
  page.els.view.fire('click', tap('data-start', '1'))
  await until(() => page.starts().length === 1, 'the start call')
  assert.ok(!Object.hasOwn(page.starts()[0].body, 'todo'))
})

test('leaving New after an abandoned todo Start clears the prefill before a normal New session', async () => {
  const page = await openTodoStart(todo({ target: { node: 'pc' } }))
  await until(() => /data-newdir="0"/.test(page.text()), 'the directory picker')
  assert.equal(page.run('pendingTodoPrefill.todo'), TID)
  page.go('')
  assert.equal(page.run('pendingTodoPrefill'), null)
  assert.equal(page.run('todoFill'), null)
  page.els.view.fire('click', tap('data-new', '1'))
  await until(() => /data-newnode="pc"/.test(page.text()), 'the machine picker')
  page.els.view.fire('click', tap('data-newnode', 'pc'))
  await until(() => /data-newdir="0"/.test(page.text()), 'the directory picker')
  page.els.view.fire('click', tap('data-newdir', '0'))
  assert.equal(page.els.newprompt.value, '')
  assert.equal(page.els.newname.value, '')
  page.els.view.fire('click', tap('data-start', '1'))
  await until(() => page.starts().length === 1, 'the start call')
  assert.deepEqual(page.starts()[0].body, { node: 'pc', dir: '/work' })
})

test('a failed start keeps the todo link and reloads only after a successful retry', async () => {
  let tries = 0
  const page = await openTodoStart(todo({ target: { node: 'pc', dir: '/work' } }), {
    start: () => ++tries === 1 ? json(500, { error: 'boom' }) : json(200, { ok: true, status: 'running', id: 'a1' }),
  })
  await until(() => page.els.newprompt.value.includes(FOOTER), 'the prefilled prompt')
  const gets = page.todoGets().length
  page.els.view.fire('click', tap('data-start', '1'))
  await until(() => page.starts().length === 1 && !page.run('newBusy'), 'the failed start')
  assert.equal(page.todoGets().length, gets)
  assert.equal(page.run('pendingTodoPrefill.todo'), TID)
  assert.match(page.text(), /From todo: Fix the build/)
  page.els.view.fire('click', tap('data-start', '1'))
  await until(() => page.hash() === '', 'the successful retry')
  assert.deepEqual(page.starts().map(c => c.body.todo), [TID, TID])
  assert.equal(page.run('pendingTodoPrefill'), null)
  assert.equal(page.todoGets().length, gets + 1)
})

test('changing machines shows the other-node directory banner and keeps model Other and mode', async () => {
  const page = await openTodoStart(todo({ target: { node: 'pc', dir: '/pc/work', model: 'claude-custom', mode: 'window' } }))
  await until(() => page.els.newprompt.value.includes(FOOTER), 'the prefilled prompt')
  page.go('#/new')
  page.els.view.fire('click', tap('data-newnode', 'mac'))
  await until(() => /data-newdir="0"/.test(page.text()), 'the directory picker')
  assert.match(page.text(), /Todo directory: \/pc\/work \(other machine\): pick a directory/)
  page.els.view.fire('click', tap('data-newdir', '0'))
  assert.match(page.text(), /<option value="other" selected>/)
  assert.match(page.text(), /id="newmodelother"[^>]* value="claude-custom"/)
  assert.match(page.text(), /<option value="window" selected>/)
  assert.match(page.text(), /mac &middot; \/work/)
  assert.equal(page.els.newprompt.value, `Fix the build\n\n${FOOTER}`)
})

test('a long handoff is cut to fit the 8000-character prompt without losing the footer', async () => {
  const title = 'T'.repeat(160), handoff = 'H'.repeat(8000)
  const page = await openTodoStart(todo({ title, handoff, target: { node: 'pc', dir: '/work' } }))
  await until(() => page.els.newprompt.value.includes(FOOTER), 'the prefilled prompt')
  const prompt = page.els.newprompt.value
  const prefix = `${title}\n\n`, suffix = `\n[handoff cut to fit; full text in the phone Todo]\n\n${FOOTER}`
  assert.equal(prompt, prefix + handoff.slice(0, 8000 - prefix.length - suffix.length) + suffix)
  assert.equal(prompt.length, 8000)
  assert.match(page.text(), /Handoff cut to fit 8000 chars/)
  assert.equal(page.run('todo.list[0].handoff'), handoff)
  page.els.view.fire('click', tap('data-start', '1'))
  await until(() => page.starts().length === 1, 'the start call')
  assert.equal(page.starts()[0].body.prompt, prompt)
})

test('a non-200 GET of the todo list draws an empty list and raises no toast', async () => {
  const { routes } = hubOf({ todos: () => json(500, { error: 'boom' }) })
  const page = openPage({ hash: '#/todo', routes })
  page.els.toast.textContent = ''
  await until(() => page.run('todo.loaded') === true, 'the quiet failure')
  assert.match(page.text(), /Nothing open/, 'the empty screen')
  assert.equal(page.els.toast.textContent, '', 'no error toast')
  assert.equal(page.todoGets().length, 1)
})

test('Todo polls the list and agentd on the home cadence, retaining the last good list on failure', async () => {
  const { s, routes } = hubOf({ todos: () => json(200, { todos: [todo()] }) })
  const page = openPage({ hash: '#/todo', routes })
  const machines = () => page.calls.filter(c => c.path === '/v1/agentd/machines').length
  await until(() => /Fix the build/.test(page.text()), 'the card')
  const gets = page.todoGets().length, ctlGets = machines()
  s.todos = () => json(500, { error: 'boom' })
  await page.run('tick()')
  assert.equal(page.todoGets().length, gets)
  assert.equal(machines(), ctlGets)
  await page.run('ctl.at -= 11000; todo.at -= 16000; tick()')
  assert.equal(page.todoGets().length, gets + 1)
  assert.equal(machines(), ctlGets + 1)
  assert.match(page.text(), /Fix the build/)
  assert.equal(page.els.toast.textContent, '')

  page.go('#/todo/new')
  await page.run('ctl.at -= 11000; todo.at -= 16000; tick()')
  assert.equal(page.todoGets().length, gets + 1, 'no polling in the form')
  assert.equal(machines(), ctlGets + 1)
})

test('an edit form preserves typed text at reload and saves the target mode', async () => {
  const { routes } = hubOf({ todos: () => json(200, { todos: [todo({ target: { mode: 'window' } })] }) })
  const page = openPage({ hash: '#/todo/' + TID, routes })
  await until(() => page.els.todotitle.value === 'Fix the build', 'the edit form')
  assert.match(page.text(), /<option value="window" selected>/)
  assert.match(page.text(), /data-todosend="td_000000000001"/, 'the detail screen has the Send to select')
  assert.match(page.text(), /data-todostart="td_000000000001">Start</, 'New session is the default there too')
  page.els.todotitle.value = 'Edited title'
  page.els.todohandoff.value = 'Typed handoff'
  await page.run('loadTodos()')
  assert.equal(page.els.todotitle.value, 'Edited title')
  assert.equal(page.els.todohandoff.value, 'Typed handoff')
  page.els.view.fire('click', tap('data-todosave', '1'))
  const update = () => page.calls.find(c => c.method === 'POST' && c.path === '/v1/chat/todos/update')
  await until(update, 'the update call')
  assert.deepEqual(update().body, { id: TID, title: 'Edited title', handoff: 'Typed handoff', target: { mode: 'window' } })
})

test('Start and Send show a warning for a node-origin todo', async () => {
  const item = todo({ origin: { kind: 'node', node: 'pc', via: 'cli' }, target: { node: 'pc', dir: '/work' } })
  const start = await openTodoStart(item)
  await until(() => /Written by pc\/cli: read the prompt before Start/.test(start.text()), 'the Start warning')

  const send = await openTodoSend({}, '#/todo', todo({ ...item, origin: { ...item.origin, name: '<cron>' } }))
  assert.match(send.text(), /from pc\/&lt;cron&gt;/)
  pickSend(send, 'a|pc|a1')
  sendStart(send)
  assert.match(send.els.todosendsheet.innerHTML, /Written by pc\/&lt;cron&gt;: read the prompt before Send<\/div><textarea/)
})

for (const action of ['Start', 'Send']) {
  test(`${action} from the edit form saves first and uses the saved todo`, async () => {
    let save
    const page = await openTodoSend({ todoUpdate: () => new Promise(resolve => { save = resolve }) }, '#/todo/' + TID)
    if (action === 'Send') pickSend(page, 'a|pc|a1')
    page.els.todotitle.value = 'Edited title'
    page.els.todohandoff.value = 'Typed handoff'
    page.els.todonode.value = 'mac'
    sendStart(page)
    assert.equal(page.hash(), '#/todo/' + TID, 'no navigation while saving')
    assert.equal(page.run('todoSend.open'), false, 'no sheet while saving')
    const update = page.calls.find(c => c.method === 'POST' && c.path === '/v1/chat/todos/update')
    assert.deepEqual(update.body, { id: TID, title: 'Edited title', handoff: 'Typed handoff', target: { node: 'mac' } })
    save(json(200, { ok: true, todo: todo({ title: 'Saved title', handoff: 'Saved handoff', target: { node: 'mac' } }) }))
    const prompt = `Saved title\n\nSaved handoff\n\n${FOOTER}`
    if (action === 'Start') {
      await until(() => page.hash() === '#/new/mac', 'Start on the saved machine')
      assert.equal(page.run('pendingTodoPrefill.prompt'), prompt)
    } else {
      await until(() => page.run('todoSend.open'), 'the Send sheet')
      assert.equal(page.run('todoSend.text'), prompt)
    }
  })
}

test('a failed edit save prevents Send and keeps the typed values', async () => {
  const page = await openTodoSend({ todoUpdate: () => json(400, { error: 'bad_target' }) }, '#/todo/' + TID)
  pickSend(page, 'a|pc|a1')
  page.els.todotitle.value = 'Keep my edit'
  sendStart(page)
  await until(() => page.els.toast.textContent === 'bad_target', 'the save error')
  assert.equal(page.hash(), '#/todo/' + TID)
  assert.equal(page.els.todotitle.value, 'Keep my edit')
  assert.equal(page.run('todoSend.open'), false)
})

test('the Send to select lists New session and the live sessions grouped by machine, a merged peer once', async () => {
  const page = await openTodoSend()
  const html = page.text()
  assert.match(html, /<option value="new" selected>New session<\/option>/, 'New session is the default')
  assert.match(html, /<optgroup label="mac"><option value="p\|mac\/build">build<\/option><\/optgroup>/, 'the online peer of mac')
  assert.match(html, /<optgroup label="pc"><option value="a\|pc\|a1">Dev<\/option><\/optgroup>/, 'the running agentd session, labeled by title')
  assert.doesNotMatch(html, /pc\/dev/, 'the peer merged into the agentd session is not a second option')
  assert.doesNotMatch(html, />Old</, 'a session that is not running, starting or idle is not offered')
  assert.doesNotMatch(html, />away</, 'an offline peer is not offered')
})

test('a chosen session switches the button from Start to Send and survives a poll redraw', async () => {
  const page = await openTodoSend()
  assert.match(page.text(), /data-todostart="td_000000000001">Start</, 'Start for New session')
  pickSend(page, 'a|pc|a1')
  assert.match(page.text(), /<option value="a\|pc\|a1" selected>Dev<\/option>/, 'the choice is drawn')
  assert.match(page.text(), /data-todostart="td_000000000001">Send</, 'Send for a session')
  await page.run('loadTodos()')
  assert.match(page.text(), /<option value="a\|pc\|a1" selected>Dev<\/option>/, 'a redraw keeps the choice')
  assert.match(page.text(), /data-todostart="td_000000000001">Send</)
})

test('Send to an agentd session posts /v1/agentd/send with the node, id, text and todo', async () => {
  const page = await openTodoSend()
  pickSend(page, 'a|pc|a1')
  sendStart(page)
  assert.equal(page.run('todoSend.open'), true, 'the confirm sheet opens')
  assert.match(page.run('todoSendEl.innerHTML'), /Send to <b>Dev<\/b>/)
  assert.equal(page.run('todoSend.text'), `Fix the build\n\n${FOOTER}`, 'the textarea is prefilled with the todo prompt')
  assert.match(page.run('todoSendEl.innerHTML'), /maxlength="8000"/)
  assert.doesNotMatch(page.run('todoSendEl.innerHTML'), /Written by/)
  page.run("todoSend.text = 'Please build it'")
  page.run('todoSendGo()')
  await until(() => page.calls.some(c => c.method === 'POST' && c.path === '/v1/agentd/send'), 'the agentd send')
  const call = page.calls.find(c => c.method === 'POST' && c.path === '/v1/agentd/send')
  assert.deepEqual(call.body, { node: 'pc', id: 'a1', text: 'Please build it', todo: TID })
  await until(() => page.els.toast.textContent === 'Sent to Dev', 'the toast')
  assert.equal(page.run('todoSend.open'), false, 'the sheet closes')
})

test('Send to a mesh peer posts /v1/send with to, text, from_session and todo', async () => {
  const page = await openTodoSend()
  pickSend(page, 'p|mac/build')
  sendStart(page)
  assert.equal(page.run('todoSend.open'), true)
  assert.match(page.run('todoSendEl.innerHTML'), /Send to <b>build<\/b>/)
  page.run("todoSend.text = 'Go'")
  page.run('todoSendGo()')
  await until(() => page.calls.some(c => c.method === 'POST' && c.path === '/v1/send'), 'the peer send')
  const call = page.calls.find(c => c.method === 'POST' && c.path === '/v1/send')
  assert.deepEqual(call.body, { to: 'mac/build', text: 'Go', from_session: 'mobile', todo: TID })
  await until(() => page.els.toast.textContent === 'Sent to build', 'the toast')
})

test('an empty message is not sent and the sheet says so', async () => {
  const page = await openTodoSend()
  pickSend(page, 'a|pc|a1')
  sendStart(page)
  page.run("todoSend.text = '   '")
  page.run('todoSendGo()')
  assert.equal(page.calls.filter(c => c.method === 'POST' && c.path === '/v1/agentd/send').length, 0, 'nothing is posted')
  assert.equal(page.run('todoSend.open'), true, 'the sheet stays open')
  assert.equal(page.run('todoSend.err'), 'Message is empty')
  assert.match(page.run('todoSendEl.innerHTML'), /Message is empty/)
})

test('a failed send keeps the sheet open with the hub error', async () => {
  const page = await openTodoSend({ agentdSend: () => json(400, { error: 'unknown_session' }) })
  pickSend(page, 'a|pc|a1')
  sendStart(page)
  page.run("todoSend.text = 'Go'")
  page.run('todoSendGo()')
  await until(() => page.run('todoSend.err') === 'unknown_session', 'the hub error in the sheet')
  assert.equal(page.run('todoSend.open'), true)
  assert.match(page.run('todoSendEl.innerHTML'), /unknown_session/)
})

test('Cancel is disabled during Send and a stale response cannot close a newer sheet', async () => {
  let finish
  const page = await openTodoSend({ agentdSend: () => new Promise(resolve => { finish = resolve }) })
  pickSend(page, 'a|pc|a1')
  sendStart(page)
  const pending = page.run('todoSendGo()')
  assert.match(page.els.todosendsheet.innerHTML, /data-todosendcancel="1" disabled/)
  page.els.todosendsheet.fire('click', tap('data-todosendcancel', '1'))
  assert.equal(page.run('todoSend.open'), true, 'Cancel has no effect while sending')

  page.go('#/todo/' + TID)
  page.go('#/todo')
  pickSend(page, 'p|mac/build')
  sendStart(page)
  assert.match(page.els.todosendsheet.innerHTML, /Send to <b>build<\/b>/)
  finish(json(200, { ok: true }))
  await pending
  assert.equal(page.els.todosendsheet.hidden, false)
  assert.match(page.els.todosendsheet.innerHTML, /Send to <b>build<\/b>/)
  assert.match(page.els.todosendsheet.innerHTML, /data-todosendcancel="1">Cancel/)
})

test('Send shows a reachability error for status -1', async () => {
  const page = await openTodoSend()
  pickSend(page, 'p|mac/build')
  sendStart(page)
  page.run('authed = function () { return Promise.resolve({ status: -1, body: {} }); }')
  await page.run('todoSendGo()')
  assert.equal(page.run('todoSend.open'), true)
  assert.match(page.els.todosendsheet.innerHTML, /Could not reach the hub/)
})

test('a peer run renders the peer and its online state and opens the chat thread', async () => {
  const item = todo({ runs: [{ node: 'pc', id: 'm1', at: 1790000000000, peer: 'pc/dev' }] })
  const page = await openTodoSend({}, '#/todo', item)
  await until(() => /-&gt; pc\/dev/.test(page.text()), 'the peer run')
  assert.match(page.text(), /-&gt; pc\/dev · online/, 'the online state comes from the peer list')
  assert.match(page.text(), /data-todorunpeer="pc\/dev"/)
  page.els.view.fire('click', tap('data-todorunpeer', 'pc/dev'))
  assert.equal(page.hash(), '#/peer/pc%2Fdev', 'the tap opens that peer thread')
})

test('APP_VERSION and SW_VERSION are equal date versions', () => {
  const app = /var APP_VERSION = '([^']+)'/.exec(chatAppJs())
  const sw = /var SW_VERSION = '([^']+)'/.exec(CHAT_SW)
  assert.match(app[1], /^\d{4}-\d{2}-\d{2}-\d+$/)
  assert.equal(sw[1], app[1])
})

test('-> Todo on a report opens the add form with its title, body and source filled', async () => {
  const rep = {
    report_id: 'rep_abc123', title: 'Build <i>failed</i> on my-desktop', body: 'The build failed.\nLine two.',
    project: '/home/me/proj', from_node: 'pc', from_session: 'dev', format: 'md',
    created_at: 1790000000000, updated_at: 1790000000000, read_at: 1790000000000,
  }
  const { routes } = hubOf({
    reports: () => json(200, { reports: [rep], counts: { unread: 0, total: 1, archived: 0 } }),
    report: () => json(200, { report: rep }),
  })
  const page = openPage({ hash: '#/reports/rep_abc123', routes })
  await until(() => /class="startbtn alt reptodo"/.test(page.text()), 'the report action')
  page.els.view.fire('click', tapCls('.reptodo'))
  assert.equal(page.hash(), '#/todo/new', 'the add form opens')

  await until(() => page.els.todotitle.value !== '', 'the prefilled form')
  assert.equal(page.els.todotitle.value, 'Build <i>failed</i> on my-desktop', 'the title is the report title')
  assert.match(page.els.todohandoff.value, /The build failed\./, 'the body is the handoff')
  assert.match(page.els.todohandoff.value, /Source: report rep_abc123 from pc\/dev/, 'a Source line names the report and the session')
  assert.equal(page.els.todonode.value, 'pc', 'the sending machine')
  assert.equal(page.els.tododir.value, '/home/me/proj', 'the project directory')
  assert.match(page.text(), /From report rep_abc123/, 'the form says where it came from')
})

test('-> Todo on an ask opens the add form with its question, context and source filled', async () => {
  const ask = { ask_id: 'ask_abc123', kind: 'ask', status: 'open', group: 'open', from: 'pc/dev', from_node: 'pc', from_session: 'dev',
    question: 'Which branch?\nPick one for the build.', context: ['CI is red.'], options: [], project: '/work', created_at: 1790000000000 }
  const { routes } = hubOf({ asks: () => json(200, { asks: [ask], counts: { open: 1, badge: 1 } }) })
  const page = openPage({ hash: '#/asks', routes })
  await until(() => /class="askchg asktodo"/.test(page.text()), 'the ask action')
  const card = { getAttribute: () => ask.ask_id }
  const button = { closest: sel => sel === '[data-askcard]' ? card : null }
  page.els.view.fire('click', { target: { closest: sel => sel === '.asktodo' ? button : null } })
  assert.equal(page.hash(), '#/todo/new')
  assert.equal(page.els.todotitle.value, 'Which branch?')
  assert.equal(page.els.todohandoff.value, `${ask.question}\nCI is red.\n\nSource: ask ask_abc123 from pc/dev`)
  assert.equal(page.els.todonode.value, 'pc')
  assert.equal(page.els.tododir.value, '/work')
  assert.match(page.text(), /From ask ask_abc123/)
})

test('the notify time: the card shows it, the edit form fills it in local time, and Save sends it only when it changed', async () => {
  const at = new Date(2030, 4, 6, 14, 30).getTime()      // 2030-05-06 14:30 on this machine's clock
  const page = await openTodoSend({ todos: () => json(200, { todos: [todo({ notify_at: at })] }) }, '#/todo')
  assert.match(page.text(), /<span class="chip">Notify 5\/6 14:30<\/span>/)
  assert.match(page.text(), /<button class="todohead" type="button" data-todohead="td_000000000001" aria-expanded="false"><span class="todot">Fix the build<\/span>/, 'the title is in the head that opens the card')
  assert.match(page.text(), /<button type="button" data-todoedit="td_000000000001">Edit<\/button>/, 'Edit opens the edit screen')
  const edit = await openTodoSend({ todos: () => json(200, { todos: [todo({ notify_at: at })] }), todoUpdate: () => json(200, { ok: true, todo: todo() }) }, '#/todo/' + TID)
  assert.match(edit.text(), /type="datetime-local" id="todonotify" value="2030-05-06T14:30"/)
  assert.match(edit.text(), /data-todonotifyclear="1"/)
  const updates = () => edit.calls.filter(c => c.method === 'POST' && c.path === '/v1/chat/todos/update')
  edit.els.todotitle.value = 'Renamed'
  edit.els.view.fire('click', tap('data-todosave', '1'))
  await until(() => updates().length === 1, 'the first update')
  assert.equal('notify_at' in updates()[0].body, false, 'an unchanged time is not sent')
  await until(() => edit.hash() === '#/todo', 'back to the list')

  const edit2 = await openTodoSend({ todos: () => json(200, { todos: [todo({ notify_at: at })] }), todoUpdate: () => json(200, { ok: true, todo: todo() }) }, '#/todo/' + TID)
  const updates2 = () => edit2.calls.filter(c => c.method === 'POST' && c.path === '/v1/chat/todos/update')
  edit2.els.todonotify.value = '2031-01-02T03:04'
  edit2.els.view.fire('click', tap('data-todosave', '1'))
  await until(() => updates2().length === 1, 'the changed time')
  assert.equal(updates2()[0].body.notify_at, new Date(2031, 0, 2, 3, 4).getTime(), 'the phone local time becomes UTC milliseconds')

  const edit3 = await openTodoSend({ todos: () => json(200, { todos: [todo({ notify_at: at })] }), todoUpdate: () => json(200, { ok: true, todo: todo() }) }, '#/todo/' + TID)
  const updates3 = () => edit3.calls.filter(c => c.method === 'POST' && c.path === '/v1/chat/todos/update')
  edit3.els.view.fire('click', tap('data-todonotifyclear', '1'))
  edit3.els.view.fire('click', tap('data-todosave', '1'))
  await until(() => updates3().length === 1, 'the cleared time')
  assert.equal(updates3()[0].body.notify_at, null)
})
