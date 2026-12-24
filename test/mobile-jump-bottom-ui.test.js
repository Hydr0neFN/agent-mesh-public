// The jump-to-latest button of the phone page: a round "down" button over a session thread / an agent's feed while the view is
// scrolled away from the bottom, with the number of messages that came in since; hidden at the bottom and on every other screen.
// The page script runs against a DOM shim (the scroll geometry is set by the test) and a real hub.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { startHub } from './helpers.js'
import { chatPage } from '../hub/chat.js'

const NODES = { phone: { trust: 'auto' }, pc: { trust: 'ask-human' } }
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until(fn, what = 'condition', ms = 3000) {
  const end = Date.now() + ms
  for (;;) {
    let v
    try { v = fn() } catch { v = false }
    if (v) return v
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`)
    await sleep(15)
  }
}

class El {
  constructor(id) { Object.assign(this, { id, innerHTML: '', textContent: '', className: '', hidden: false, value: '', disabled: false, title: '', style: {}, scrollTop: 0, scrollHeight: 0, clientHeight: 0, listeners: {} }) }
  addEventListener(t, f) { (this.listeners[t] ??= []).push(f) }
  fire(t, ev = {}) { for (const f of this.listeners[t] ?? []) f({ preventDefault() { ev.prevented = true }, ...ev }); return ev }
  focus() {}
  click() { this.fire('click') }
  requestSubmit() { this.fire('submit') }
}
const tap = (attr, value) => ({ target: { closest: sel => (sel === `[${attr}]` ? { getAttribute: () => value } : null) } })

function openPage({ url, node = 'phone' }) {
  const ids = ['view', 'input', 'composer', 'back', 'title', 'conn', 'toast', 'send', 'staged', 'camera', 'attach', 'photo', 'pick', 'bell', 'scope', 'logout', 'ptr', 'filter', 'agentchips', 'ctxmeter', 'ctxtxt', 'ctxfill', 'ctxtick', 'jump', 'jumpn']
  const els = Object.fromEntries(ids.map(id => [id, new El(id)]))
  els.composer.hidden = true
  els.jump.hidden = true
  els.jumpn.hidden = true
  const win = new El('window')
  win.matchMedia = () => ({ matches: false })
  const location = {}
  let hash = ''
  Object.defineProperty(location, 'hash', { get: () => hash, set: v => { hash = v.startsWith('#') || v === '' ? v : '#' + v; win.fire('hashchange') } })
  const store = {}
  const ctx = vm.createContext({
    document: { getElementById: id => els[id], title: 'Mesh chat', body: { appendChild() {}, removeChild() {} }, createElement: () => ({}) },
    window: win, location, console, innerHeight: 800, crypto: globalThis.crypto, atob: globalThis.atob,
    localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v) } },
    AbortController, TextDecoder, Blob, Uint8Array,
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
    setInterval: () => 1, setTimeout: () => 0, clearTimeout: () => {},
    fetch: (p, init = {}) => fetch(url + p, { ...init, headers: { ...init.headers, 'x-test-node': node } }),
  })
  const html = chatPage()
  vm.runInContext(html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>')), ctx)
  const view = els.view
  return {
    els, ctx, run: code => vm.runInContext(code, ctx),
    go: h => { location.hash = h },
    text: () => view.innerHTML,
    tick: () => vm.runInContext('lastSig = ""; tick()', ctx),
    // the user scrolls: the view is `total` px tall, `shown` px of it visible, `top` px from the top; the scroll event follows
    scroll: (top, total = 3000, shown = 600) => { Object.assign(view, { scrollHeight: total, clientHeight: shown, scrollTop: top }); view.fire('scroll') },
    // a new screen replaces the content, so the browser starts it unscrolled and short
    fresh: () => Object.assign(view, { scrollHeight: 0, clientHeight: 0, scrollTop: 0 }),
    // the jump button as the user sees it
    jump: () => ({ visible: !els.jump.hidden, count: els.jumpn.hidden ? 0 : /^\d+$/.test(els.jumpn.textContent) ? Number(els.jumpn.textContent) : els.jumpn.textContent }),
  }
}
const hdr = r => ({ 'x-mesh-token': r.token, 'x-mesh-session-id': r.session_id })
async function session(h, node, name) {
  const r = await h.call(node, 'POST', '/v1/register', { session: name, session_id: `sid-${node}-${name}` })
  return { ...r.body, headers: hdr(r.body) }
}
const say = (h, dev, text) => h.call('pc', 'POST', '/v1/send', { to: 'phone/mobile', text, from_session: 'dev' }, dev.headers)

test('markup: a round button with the accessible label "Jump to latest", hidden at first, above the composer area, safe-area aware', () => {
  const html = chatPage()
  assert.match(html, /<button id="jump" type="button" aria-label="Jump to latest" hidden>/)
  const css = html.match(/#jump\{[^}]*\}/)[0]
  assert.match(css, /position:fixed/)
  assert.match(css, /border-radius:50%/)
  assert.match(css, /env\(safe-area-inset-bottom\)/)
  assert.match(html, /#jump\[hidden\][^{]*\{display:none\}/)
})

test('thread: shown only while scrolled away from the bottom, counts what arrived meanwhile, a tap scrolls down and clears it; auto-scroll at the bottom still works', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const dev = await session(h, 'pc', 'dev')
    const page = openPage({ url: h.phoneUrl })
    await until(() => page.text().includes('data-peer="pc/dev"'), 'list')
    await say(h, dev, 'first')
    await page.tick()
    assert.deepEqual(page.jump(), { visible: false, count: 0 }, 'list: hidden')
    page.scroll(1500)
    assert.equal(page.jump().visible, false, 'the list is never offered a jump, however far it is scrolled')

    page.fresh()
    page.els.view.fire('click', tap('data-peer', 'pc/dev'))
    await until(() => page.text().includes('first'), 'thread')
    assert.deepEqual(page.jump(), { visible: false, count: 0 }, 'a thread that is at its bottom')

    // at the bottom (within 80 px): a new message scrolls the view down and the button stays away
    page.scroll(3000 - 600 - 79)
    assert.equal(page.jump().visible, false, '79 px from the bottom is still the bottom')
    await say(h, dev, 'second')
    await page.tick()
    await until(() => page.text().includes('second'), 'second')
    assert.equal(page.els.view.scrollTop, page.els.view.scrollHeight, 'auto-scroll to the bottom kept')
    assert.deepEqual(page.jump(), { visible: false, count: 0 })

    // scrolled away: the button appears (no count yet); new messages are counted, not scrolled to
    page.scroll(3000 - 600 - 81)
    assert.deepEqual(page.jump(), { visible: true, count: 0 }, '81 px from the bottom is away')
    await say(h, dev, 'third')
    await say(h, dev, 'fourth')
    await page.tick()
    await until(() => page.text().includes('fourth'), 'fourth')
    assert.equal(page.els.view.scrollTop, 3000 - 600 - 81, 'the reading position is kept')
    assert.deepEqual(page.jump(), { visible: true, count: 2 })
    await page.tick()                                                         // a redraw of the same entries counts nothing more
    assert.deepEqual(page.jump(), { visible: true, count: 2 })
    await say(h, dev, 'fifth')
    await page.tick()
    await until(() => page.text().includes('fifth'), 'fifth')
    assert.deepEqual(page.jump(), { visible: true, count: 3 })

    // a tap: to the bottom, count cleared, button gone
    page.els.jump.click()
    assert.equal(page.els.view.scrollTop, page.els.view.scrollHeight)
    assert.deepEqual(page.jump(), { visible: false, count: 0 })

    // scrolling back to the bottom by hand clears the count too
    page.scroll(100)
    await say(h, dev, 'sixth')
    await page.tick()
    await until(() => page.text().includes('sixth'), 'sixth')
    assert.deepEqual(page.jump(), { visible: true, count: 1 })
    page.scroll(3000 - 600)
    assert.deepEqual(page.jump(), { visible: false, count: 0 })
    page.scroll(100)
    assert.deepEqual(page.jump(), { visible: true, count: 0 }, 'a new stretch of reading starts from zero')

    // leaving the thread hides it (the list, the new-session screen)
    page.els.back.click()
    assert.equal(page.run('location.hash'), '')
    assert.deepEqual(page.jump(), { visible: false, count: 0 })
  } finally { await h.stop() }
})

test('thread: my own messages are not counted; a long count shows 99+; opening another thread starts clean', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const dev = await session(h, 'pc', 'dev')
    await session(h, 'pc', 'other')
    const page = openPage({ url: h.phoneUrl })
    await until(() => page.text().includes('data-peer="pc/dev"'), 'list')
    await say(h, dev, 'hello')
    await page.tick()
    page.fresh()
    page.els.view.fire('click', tap('data-peer', 'pc/dev'))
    // the bubble, not the word: the empty thread's "Say hello." has it too
    await until(() => page.text().includes('>hello</div>'), 'thread')
    page.scroll(100)
    page.els.input.value = 'my reply'
    page.els.input.fire('keydown', { key: 'Enter' })
    await until(() => page.text().includes('my reply'), 'my reply shown')
    assert.equal(page.jump().count, 0, 'sent by the phone: not new')
    for (let i = 0; i < 101; i++) page.run(`entries.push({ id: 'x${i}', dir: 'in', at: Date.now(), text: 'bulk ${i}' })`)
    page.run('renderThread()')
    assert.deepEqual(page.jump(), { visible: true, count: '99+' })
    page.fresh()
    page.go('#/peer/pc%2Fother')
    await until(() => page.run('peer') === 'pc/other', 'other thread')
    assert.deepEqual(page.jump(), { visible: false, count: 0 })
  } finally { await h.stop() }
})

test('agent feed: the same button, counting new events of that agent; not on the agents list', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const dev = await session(h, 'pc', 'dev')
    const push = events => h.call('pc', 'POST', '/v1/activity', { session: 'dev', events }, dev.headers)
    const t = Date.now()
    await push([
      { id: 'a1', t: t - 8000, k: 'agent', aid: 'toolu_A', ph: 'start', status: 'running', name: 'builder-x', atype: 'builder', text: 'Phase 2', bg: true },
      { id: 'a2', t: t - 7900, k: 'agent', aid: 'toolu_A', ph: 'link', sub: 'a111' },
      { id: 's1', t: t - 6000, k: 'tool', name: 'Read', arg: 'lib/a.js', sub: 'a111' },
    ])
    const page = openPage({ url: h.phoneUrl })
    await until(() => page.text().includes('data-peer="pc/dev"'), 'list')
    page.go('#/peer/pc%2Fdev/agents')
    await until(() => page.text().includes('data-agent="toolu_A"'), 'agents list')
    page.scroll(1000)
    assert.equal(page.jump().visible, false, 'the agents list has no jump button')

    page.fresh()
    page.go('#/peer/pc%2Fdev/agent/toolu_A')
    await until(() => /lib\/a\.js/.test(page.text()), 'agent feed')
    assert.deepEqual(page.jump(), { visible: false, count: 0 })
    page.scroll(3000 - 600 - 80)
    assert.deepEqual(page.jump(), { visible: true, count: 0 })
    await push([{ id: 's2', t: Date.now(), k: 'assistant', text: 'one more', sub: 'a111' }, { id: 's3', t: Date.now() + 1, k: 'tool', name: 'Grep', arg: 'needle', sub: 'a111' }])
    await page.tick()
    await until(() => /needle/.test(page.text()), 'new events')
    assert.deepEqual(page.jump(), { visible: true, count: 2 })
    assert.equal(page.els.view.scrollTop, 3000 - 600 - 80, 'position kept')
    page.els.jump.click()
    assert.equal(page.els.view.scrollTop, page.els.view.scrollHeight)
    assert.deepEqual(page.jump(), { visible: false, count: 0 })
    // at the bottom the feed follows
    await push([{ id: 's4', t: Date.now() + 2, k: 'tool', name: 'Edit', arg: 'lib/z.js', sub: 'a111' }])
    await page.tick()
    await until(() => /lib\/z\.js/.test(page.text()), 'follow')
    assert.equal(page.els.view.scrollTop, page.els.view.scrollHeight)
    assert.deepEqual(page.jump(), { visible: false, count: 0 })
    page.fresh()
    page.go('#/peer/pc%2Fdev/agents')
    assert.equal(page.jump().visible, false)
  } finally { await h.stop() }
})

test('tap: the latest message element of the thread is scrolled into view', async () => {
  const h = await startHub({ nodes: NODES })
  try {
    const dev = await session(h, 'pc', 'dev')
    const page = openPage({ url: h.phoneUrl })
    await until(() => page.text().includes('data-peer="pc/dev"'), 'list')
    await say(h, dev, 'first')
    await page.tick()
    page.fresh()
    page.els.view.fire('click', tap('data-peer', 'pc/dev'))
    await until(() => page.text().includes('first'), 'thread')
    const asked = []
    const seen = []
    page.els.view.querySelector = sel => { asked.push(sel); return { scrollIntoView: o => seen.push(o.block) } }
    page.scroll(100)
    assert.equal(page.jump().visible, true)
    page.els.jump.click()
    assert.deepEqual(asked, ['.msgs > :last-child'])
    assert.deepEqual(seen, ['end'], 'the last child of the message list is brought into view')
    assert.equal(page.jump().visible, false)
  } finally { await h.stop() }
})
