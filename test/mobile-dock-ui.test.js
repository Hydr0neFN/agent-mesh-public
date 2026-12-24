// The bottom dock of the phone session view: the task lists and the running agent tree in one collapsible block above
// the input, collapsed to a one-line summary by default. The page's inline script runs in a vm against a DOM shim
// (same approach as tasks-ui.test.js / mobile-agents-ui.test.js); no hub is needed, the state and the data are set
// directly and renderDock()/renderTasks() are called.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { chatPage } from '../hub/chat.js'

class El {
  constructor(id) { Object.assign(this, { id, innerHTML: '', textContent: '', className: '', hidden: false, value: '', disabled: false, title: '', style: {}, scrollTop: 0, scrollHeight: 0, clientHeight: 0, listeners: {}, attrs: {} }) }
  addEventListener(t, f) { (this.listeners[t] ??= []).push(f) }
  fire(t, ev = {}) { for (const f of this.listeners[t] ?? []) f({ preventDefault() { ev.prevented = true }, ...ev }); return ev }
  setAttribute(k, v) { this.attrs[k] = String(v) }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null }
  querySelector(sel) { return sel === '.dkchev' ? (this.chev ?? null) : null }
  focus() {}
  click() { this.fire('click') }
  requestSubmit() { this.fire('submit') }
}
// a click on an element carrying one data attribute
const tap = (attr, value) => ({ target: { closest: sel => (sel === `[${attr}]` ? { getAttribute: () => value } : null) } })

function openPage({ store = {} } = {}) {
  const ids = ['view', 'input', 'composer', 'back', 'title', 'conn', 'toast', 'send', 'staged', 'camera', 'attach', 'photo', 'pick', 'bell', 'scope', 'logout', 'ptr', 'filter', 'agentchips', 'taskchips', 'ctxmeter', 'ctxtxt', 'ctxfill', 'ctxtick', 'dock', 'dockbar', 'dockbody', 'docksum', 'dockind', 'jump', 'jumpn']
  const els = Object.fromEntries(ids.map(id => [id, new El(id)]))
  els.composer.hidden = true
  for (const id of ['agentchips', 'taskchips', 'ctxmeter', 'dock', 'dockbody']) els[id].hidden = true
  els.jump.hidden = true
  els.jumpn.hidden = true
  els.dockbar.chev = new El('dkchev')
  const win = new El('window')
  win.isSecureContext = true
  win.matchMedia = () => ({ matches: false })
  const location = {}
  let hash = ''
  Object.defineProperty(location, 'hash', { get: () => hash, set: v => { hash = v.startsWith('#') || v === '' ? v : '#' + v; win.fire('hashchange') } })
  const ctx = vm.createContext({
    document: { getElementById: id => els[id], title: 'Mesh chat', body: { appendChild() {}, removeChild() {} }, createElement: () => ({}) },
    window: win, location, console, innerHeight: 800, crypto: globalThis.crypto, atob: globalThis.atob,
    localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v) } },
    AbortController, TextDecoder, Blob, Uint8Array,
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
    setInterval: () => 1, setTimeout: () => 0, clearTimeout: () => {},
    navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 14)' },
    fetch: () => new Promise(() => {}),      // the page boots into a register() that never answers: the test drives the renders
  })
  const html = chatPage()
  vm.runInContext(html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>')), ctx)
  return { els, ctx, run: code => vm.runInContext(code, ctx), go: h => { location.hash = h }, store }
}

const now = Date.now()
const item = (id, title, status, order) => ({ id, title, status, order, owner: null, updated_at: now, completed_at: null })
const own = (counts, items) => ({ session: 'dev', project: 'proj', scope: '', revision: 1, updated_at: now, touched_at: now, active: true, stale: false, counts, items })
const run = (i = 0) => ({ aid: `a${i}`, name: `w${i}`, atype: 'builder', text: `task ${i}`, status: 'running', t0: 1000 + i })
const tasks7 = n => Array.from({ length: n }, (_, i) => run(i))
const T = (counts, items, others = []) => ({ peer: 'pc/dev', active: true, own: own(counts, items), others })
const OTHERS = extra => ({ peer: 'pc/dev', active: true, own: null, others: extra })

function show(page, { peer = 'pc/dev', screen = 'feed', agents = [], tasks = null } = {}) {
  page.run('peer = ' + JSON.stringify(peer) + '; screen = ' + JSON.stringify(screen) + '; agents = ' + JSON.stringify(agents) + '; tasks = ' + JSON.stringify(tasks) + '; renderDock()')
}
const dock = page => ({ hidden: page.els.dock.hidden, body: page.els.dockbody.hidden, aria: page.els.dockbar.getAttribute('aria-expanded'), sum: page.els.docksum.textContent, chev: page.els.dockbar.chev.textContent })

test('page: one dock wraps the tasks panel and the agent tree in the composer, above the context meter, with aria wiring', () => {
  const html = chatPage()
  assert.match(html, /<div id="dock" hidden>/)
  assert.match(html, /<button id="dockbar" type="button" aria-expanded="false" aria-controls="dockbody">/)
  assert.match(html, /<span class="dkchev"><\/span><span id="docksum"><\/span>/)
  assert.match(html, /<div id="dockbody" hidden><div id="taskchips" hidden><\/div><div id="agentchips" hidden><\/div><\/div>/)
  assert.ok(html.indexOf('id="dock"') < html.indexOf('id="taskchips"'), 'the dock holds the tasks panel')
  assert.ok(html.indexOf('id="agentchips"') < html.indexOf('id="ctxmeter"'), 'the meter stays below the dock')
  assert.ok(html.indexOf('id="dock"') < html.indexOf('<textarea id="input"'), 'inside the composer, above the input')
  assert.match(html, /#dock\{[^}]*flex-basis:100%/)
  assert.match(html, /#dock\[hidden\],#dockbody\[hidden\]\{display:none\}/)
})

test('css: one scrolling body capped at 35vh, one-line task rows, no old 144px/180px strip caps', () => {
  const html = chatPage()
  assert.match(html, /#dockbody\{[^}]*max-height:35vh/)
  assert.match(html, /#dockbody\{[^}]*max-height:35dvh/)
  assert.match(html, /#dockbody\{[^}]*overflow-y:auto/)
  assert.match(html, /#dockbody\{[^}]*overscroll-behavior:contain/)
  assert.match(html, /#dockbody\{[^}]*overflow-scrolling:touch/)
  assert.match(html, /\.tkitem\{[^}]*white-space:nowrap/)
  assert.match(html, /\.tkitem\{[^}]*text-overflow:ellipsis/)
  assert.match(html, /\.tktitle\{[^}]*white-space:nowrap/)
  assert.match(html, /\.tktitle\{[^}]*text-overflow:ellipsis/)
  assert.match(html, /\.tkitem\.full[^{]*\{[^}]*white-space:normal/)
  assert.match(html, /#docksum\{[^}]*white-space:nowrap/)
  assert.match(html, /#docksum\{[^}]*text-overflow:ellipsis/)
  assert.match(html, /#dockbar\{[^}]*min-height:36px/)
  assert.doesNotMatch(html, /max-height:144px|max-height:180px/)
})

test('collapsed by default: the exact one-line summary for each case, and no dock without tasks or running agents', () => {
  const page = openPage()

  // tasks + doing + 3 agents
  show(page, { agents: tasks7(3), tasks: T({ open: 1, total: 3 }, [item('i1', 'Write the report', 'doing', 1), item('i2', 'finished', 'done', 2)]) })
  assert.deepEqual(dock(page), { hidden: false, body: true, aria: 'false', sum: 'step 3/3 · doing: Write the report', chev: '▸' })
  assert.match(page.els.dockind.innerHTML, /aria-label="3 agents running"/)

  // one agent: singular
  show(page, { agents: tasks7(1), tasks: null })
  assert.equal(dock(page).sum, '')
  assert.match(page.els.dockind.innerHTML, /aria-label="1 agent running".*<span>1 agent<\/span>/)

  // only agents
  show(page, { agents: tasks7(2), tasks: null })
  assert.deepEqual(dock(page), { hidden: false, body: true, aria: 'false', sum: '', chev: '▸' })
  assert.match(page.els.dockind.innerHTML, /aria-label="2 agents running".*<span>2 agents<\/span>/)

  // only tasks, no doing and no blocked
  show(page, { agents: [], tasks: T({ open: 2, total: 4 }, [item('i1', 'one', 'todo', 1), item('i2', 'two', 'todo', 2)]) })
  assert.equal(dock(page).sum, 'step 2/4')
  assert.equal(page.els.dockind.innerHTML, '', 'tasks only: no dots, also after agents were shown')
  assert.equal(page.els.dockbar.className, '', 'nothing blocked: no warning')

  // blocked takes the place of doing
  show(page, { agents: [], tasks: T({ open: 1, total: 2 }, [item('i1', 'queued', 'todo', 1), item('i2', 'Fix the build', 'blocked', 2)]) })
  assert.equal(dock(page).sum, 'step 1/2 · blocked: Fix the build', 'blocked only when nothing is doing')
  show(page, { agents: [], tasks: T({ open: 1, total: 2 }, [item('i1', 'Fix the build', 'blocked', 1), item('i2', 'now', 'doing', 2)]) })
  assert.equal(dock(page).sum, 'step 2/2 · doing: now')
  assert.equal(page.els.dockind.innerHTML, '')
  assert.equal(page.els.dockbar.className, 'warn', 'a blocked item behind a doing one still turns the collapsed bar red')

  // a long title is cut to 28 characters with an ellipsis
  show(page, { agents: [], tasks: T({ open: 1, total: 1 }, [item('i1', 'x'.repeat(100), 'doing', 1)]) })
  assert.equal(dock(page).sum, 'step 1/1 · doing: ' + 'x'.repeat(19) + '…')

  // no own list: the sums over the other sessions' lists
  show(page, { agents: [], tasks: OTHERS([{ counts: { open: 1, total: 2 } }, { counts: { open: 2, total: 3 } }]) })
  assert.equal(dock(page).sum, 'Tasks 3/5')
  assert.equal(page.els.dockind.innerHTML, '')

  // neither tasks nor running agents: hidden
  show(page, { agents: [], tasks: null })
  assert.deepEqual(dock(page), { hidden: true, body: true, aria: 'false', sum: '', chev: '▸' })
  show(page, { agents: [], tasks: T({ open: 0, total: 0 }, []) })
  assert.equal(page.els.dock.hidden, false, 'an own list is a task list even while empty')
  assert.equal(dock(page).sum, 'step 0/0')
  assert.equal(page.els.dockind.innerHTML, '')
  show(page, { screen: 'agents', agents: tasks7(2), tasks: T({ open: 1, total: 1 }, [item('i1', 'x', 'todo', 1)]) })
  assert.equal(page.els.dock.hidden, true, 'only on the feed screen')
})

test('dock line: agent dots and panel dots; a panel alone shows the dock with nothing to open; at most 12 panel dots', () => {
  const page = openPage()
  const panel = p => page.run('actPanel = ' + JSON.stringify(p) + '; renderDock()')
  const ind = () => page.els.dockind.innerHTML
  const dots = () => { const h = ind().slice(ind().indexOf('ind pn')); return [(h.match(/<i[ >]/g) || []).length, (h.match(/<i class="fin">/g) || []).length] }

  show(page)
  panel({ done: 3, total: 7 })
  assert.deepEqual(dock(page), { hidden: false, body: true, aria: 'false', sum: '', chev: '' })
  assert.match(ind(), /^<span class="ind pn" role="img" aria-label="panel 3 of 7"><span>Panel<\/span>.*<span>3\/7<\/span><\/span>$/)
  assert.deepEqual(dots(), [7, 3])
  page.els.dockbar.click()
  assert.equal(page.els.dockbody.hidden, true, 'nothing to open')
  assert.equal(page.store['agentMeshChat.dock'], undefined)

  for (const [done, total, want] of [[0, 12, [12, 0]], [15, 20, [12, 9]], [19, 20, [12, 11]], [20, 20, [12, 12]]]) {
    panel({ done, total })
    assert.deepEqual(dots(), want, done + '/' + total)
    assert.match(ind(), new RegExp('<span>' + done + '/' + total + '</span>'))
  }

  show(page, { agents: tasks7(7) })
  assert.match(ind(), /^<span class="ind ag" role="img" aria-label="7 agents running"><span class="dots" aria-hidden="true">(<i><\/i>){5}<\/span><span>7 agents<\/span><\/span><span class="ind pn"/)
  assert.equal(dock(page).chev, '▸')
  show(page, { agents: tasks7(7), tasks: T({ open: 1, total: 1 }, [item('i1', 'x', 'doing', 1)]) })
  assert.match(ind(), /aria-label="7 agents running">.*?<\/span><span>7<\/span><\/span><span class="ind pn"/, 'beside a task text and a panel the number stands alone')

  show(page)
  panel(null)
  assert.equal(page.els.dock.hidden, true)
  assert.equal(ind(), '')
  assert.ok(chatPage().includes('.pn .dots i:not(.fin){opacity:.4}'), 'an unfinished engine is lighter in a still picture too')
})

test('a focused composer does not keep finished dots jumping: the dots follow at once, the box moves on blur', () => {
  const page = openPage()
  const panel = p => page.run('actPanel = ' + JSON.stringify(p) + '; renderDock()')
  const ind = () => page.els.dockind.innerHTML
  const focus = () => page.run('document.activeElement = input; inputEngage()')
  const blur = () => { page.run('document.activeElement = null'); page.els.input.fire('blur') }

  // a panel alone ends: the box would hide
  show(page)
  panel({ done: 1, total: 3 })
  focus()
  panel(null)
  assert.equal(ind(), '')
  assert.equal(page.els.dock.hidden, false, 'the box itself stays until blur')
  blur()
  assert.equal(page.els.dock.hidden, true)

  // the dock is expanded: the counts move, then the panel and the agents end
  show(page, { agents: tasks7(2) })
  panel({ done: 1, total: 3 })
  page.els.dockbar.click()
  focus()
  panel({ done: 2, total: 3 })
  assert.match(ind(), /aria-label="panel 2 of 3"/)
  show(page, { agents: tasks7(1) })
  assert.match(ind(), /aria-label="1 agent running"/)
  panel(null)
  assert.doesNotMatch(ind(), /ind pn/)
  show(page)
  assert.equal(ind(), '')
  blur()
  assert.equal(page.els.dock.hidden, true)
})

test('a panel alone: the dock line is marked disabled, a tap opens nothing; with a card it is enabled', () => {
  const page = openPage()
  const off = () => page.els.dockbar.getAttribute('aria-disabled')
  show(page)
  page.run('actPanel = { done: 1, total: 3 }; renderDock()')
  assert.equal(off(), 'true')
  show(page, { agents: tasks7(1) })
  assert.equal(off(), 'false')
})

test('tap: expands and collapses; chevron and aria-expanded follow; the state is written to localStorage', () => {
  const page = openPage()
  show(page, { agents: tasks7(1), tasks: T({ open: 1, total: 1 }, [item('i1', 'x', 'doing', 1)]) })
  assert.equal(page.els.dockbody.hidden, true)

  page.els.dockbar.click()
  assert.deepEqual({ body: page.els.dockbody.hidden, aria: page.els.dockbar.getAttribute('aria-expanded'), chev: page.els.dockbar.chev.textContent }, { body: false, aria: 'true', chev: '▾' })
  assert.deepEqual(JSON.parse(page.store['agentMeshChat.dock']), { 'pc/dev': 1 })
  assert.equal(page.els.docksum.textContent, 'step 1/1', 'expanded: the bar is the header, no "doing: ..." text (the card lists it)')
  assert.match(page.els.dockind.innerHTML, /aria-label="1 agent running"/)

  page.els.dockbar.click()
  assert.deepEqual({ body: page.els.dockbody.hidden, aria: page.els.dockbar.getAttribute('aria-expanded'), chev: page.els.dockbar.chev.textContent }, { body: true, aria: 'false', chev: '▸' })
  assert.equal(page.els.docksum.textContent, 'step 1/1 · doing: x')
  assert.match(page.els.dockind.innerHTML, /aria-label="1 agent running"/)
  assert.deepEqual(JSON.parse(page.store['agentMeshChat.dock']), {})
})

test('state per peer: each session shows its own; a fresh page load restores it', () => {
  const store = {}
  const a = openPage({ store })
  show(a, { agents: tasks7(1), tasks: null })
  a.els.dockbar.click()                                                   // pc/dev expanded
  show(a, { peer: 'pc/other', agents: tasks7(1), tasks: null })
  assert.equal(a.els.dockbody.hidden, true, 'another session starts collapsed')
  show(a, { agents: tasks7(1), tasks: null })
  assert.equal(a.els.dockbody.hidden, false, 'back: its own state')

  const b = openPage({ store })                                           // a fresh load reads localStorage
  show(b, { agents: tasks7(1), tasks: null })
  assert.equal(b.els.dockbody.hidden, false, 'pc/dev restored')
  assert.equal(b.els.dockbar.getAttribute('aria-expanded'), 'true')
  show(b, { peer: 'pc/other', agents: tasks7(1), tasks: null })
  assert.equal(b.els.dockbody.hidden, true, 'pc/other still collapsed')
})

test('state: a corrupt or foreign localStorage value is tolerated (collapsed, then writable)', () => {
  for (const bad of ['{oops', '[]', '5', '"x"', 'null', '[1,2]']) {
    const page = openPage({ store: { 'agentMeshChat.dock': bad } })
    show(page, { agents: tasks7(1), tasks: null })
    assert.equal(page.els.dockbody.hidden, true, bad)
    assert.equal(page.els.dock.hidden, false)
    page.els.dockbar.click()
    assert.equal(page.els.dockbody.hidden, false, bad)
    assert.deepEqual(JSON.parse(page.store['agentMeshChat.dock']), { 'pc/dev': 1 }, bad)
  }
})

test('state: at most 100 peers are kept, the oldest-inserted dropped first', () => {
  const store = {}
  const many = {}
  for (let i = 0; i < 100; i++) many['p' + i] = 1
  store['agentMeshChat.dock'] = JSON.stringify(many)
  const page = openPage({ store })
  show(page, { agents: tasks7(1), tasks: null })
  page.els.dockbar.click()                                                // pc/dev is the 101st
  const kept = JSON.parse(page.store['agentMeshChat.dock'])
  assert.equal(Object.keys(kept).length, 100)
  assert.equal(kept['p0'], undefined, 'the oldest-inserted is gone')
  assert.equal(kept['p99'], 1)
  assert.equal(kept['pc/dev'], 1)
})

test('task rows: one line; a tap wraps that row (class full) and survives a re-render; a peer change forgets it', () => {
  const page = openPage()
  page.run("peer = 'pc/dev'; screen = 'feed'; taskFold = Object.create(null); tasks = " + JSON.stringify(T({ open: 2, total: 2 }, [item('i1', 'a very long task title that would run off the line', 'todo', 1), item('i2', 'second', 'todo', 2)])) + '; renderTasks()')
  assert.match(page.els.taskchips.innerHTML, /class="tkitem" data-taskitem="own\|0"/)
  assert.match(page.els.taskchips.innerHTML, /class="tkitem" data-taskitem="own\|1"/)

  page.els.taskchips.fire('click', tap('data-taskitem', 'own|0'))
  assert.match(page.els.taskchips.innerHTML, /class="tkitem full" data-taskitem="own\|0"/)
  assert.match(page.els.taskchips.innerHTML, /class="tkitem" data-taskitem="own\|1"/, 'only the tapped row')

  page.run('renderTasks()')                                               // a re-render keeps it
  assert.match(page.els.taskchips.innerHTML, /class="tkitem full" data-taskitem="own\|0"/)

  page.els.taskchips.fire('click', tap('data-taskitem', 'own|0'))
  assert.match(page.els.taskchips.innerHTML, /class="tkitem" data-taskitem="own\|0"/)

  page.els.taskchips.fire('click', tap('data-taskitem', 'own|0'))
  page.run("peer = 'pc/other'; renderTasks()")
  assert.doesNotMatch(page.els.taskchips.innerHTML, /tkitem full/, 'another peer starts with every row on one line')
})

test('toggle: at the bottom the view stays at the bottom; scrolled away it is left alone; jumpUpdate runs', () => {
  const page = openPage()
  show(page, { agents: tasks7(1), tasks: null })
  Object.assign(page.els.view, { scrollHeight: 3000, clientHeight: 600, scrollTop: 2400 })
  assert.equal(page.run('nearBottom()'), true)
  page.els.dockbar.click()
  assert.equal(page.els.view.scrollTop, 3000, 'kept at the bottom')
  assert.equal(page.els.dockbody.hidden, false)

  Object.assign(page.els.view, { scrollTop: 100 })
  page.els.dockbar.click()
  assert.equal(page.els.view.scrollTop, 100, 'the reading position is left alone')
  assert.equal(page.els.dockbody.hidden, true)
  assert.equal(page.els.jump.hidden, false, 'jumpUpdate saw the view away from the bottom')
})
