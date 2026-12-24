// The Copy button on code blocks of the phone chat (docs/MOBILE.md "Copy button"): mdHtml emits one per fenced block / table
// beside the <pre>, the page's click handler copies the <pre> text (never the button's own text) with the Clipboard API or,
// when that is missing or refuses, a hidden readonly textarea + execCommand('copy') (iOS Safari), then says "Copied" for a moment.
// The page script runs against a DOM shim, as in test/mobile-asks-ui.test.js; nothing here talks to a hub.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { mdHtml, chatPage, chatAppJs, chatAppCss } from '../hub/chat.js'

class El {
  constructor(id) { Object.assign(this, { id, innerHTML: '', textContent: '', className: '', hidden: false, value: '', disabled: false, title: '', style: {}, scrollTop: 0, scrollHeight: 0, clientHeight: 0, listeners: {} }) }
  addEventListener(t, f) { (this.listeners[t] ??= []).push(f) }
  fire(t, ev = {}) { for (const f of this.listeners[t] ?? []) f({ preventDefault() {}, ...ev }); return ev }
  focus() {}
}

// `clipboard`: the navigator.clipboard stand-in (or undefined); `exec`: what document.execCommand('copy') returns.
function openPage({ clipboard, exec = true, remote = true } = {}) {
  const ids = ['view', 'input', 'composer', 'back', 'title', 'conn', 'toast', 'send', 'staged', 'camera', 'attach', 'photo', 'pick', 'bell', 'scope', 'logout', 'ptr', 'filter', 'agentchips']
  const els = Object.fromEntries(ids.map(id => [id, new El(id)]))
  els.composer.hidden = true
  els.agentchips.hidden = true
  const win = new El('window')
  win.matchMedia = () => ({ matches: false })
  const log = []                 // what the legacy path did, in order
  const body = { appendChild: n => log.push(['append', n.className, n.getAttribute('readonly'), n.value]), removeChild: n => log.push(['remove', n.value]) }
  const timers = []
  const doc = {
    getElementById: id => els[id], title: 'Mesh chat', body,
    createElement: tag => ({ tag, value: '', className: '', attrs: {}, setAttribute(k, v) { this.attrs[k] = v }, getAttribute(k) { return this.attrs[k] }, focus() { log.push(['focus']) }, select() { log.push(['select']) }, setSelectionRange(a, b) { log.push(['range', a, b]) } }),
    execCommand: cmd => { log.push(['exec', cmd]); return typeof exec === 'function' ? exec() : exec },
  }
  const ctx = vm.createContext({
    document: doc, window: win, location: { hash: '' }, console, innerHeight: 800, crypto: globalThis.crypto,
    navigator: { clipboard }, localStorage: { getItem: () => null, setItem() {} },
    AbortController, TextDecoder, Blob, Uint8Array, URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
    setInterval: () => 1, setTimeout: (f, ms) => { timers.push([f, ms]); return timers.length }, clearTimeout: () => {},
    fetch: async () => new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } }),
  })
  const html = chatPage()
  vm.runInContext(remote ? chatAppJs() : html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>')), ctx)
  timers.length = 0
  return { els, log, timers, run: code => vm.runInContext(code, ctx) }
}

// a Copy button as the click handler finds it: inside a wrapper that also holds the <pre>
const block = (text) => {
  const btn = { textContent: 'Copy', parentNode: { querySelector: sel => (sel === 'pre' ? { textContent: text } : null) } }
  return { btn, ev: { target: { closest: sel => (sel === '[data-copy]' ? btn : null) } } }
}
const tick = () => new Promise(r => setImmediate(r))

test('mdHtml: one Copy button per fenced block, beside the <pre> and not inside it; a table has none; everything stays escaped; no inline handler', () => {
  const out = mdHtml('before\n```js\nif (a < b) { x("</pre><script>") }\n```\ntext\n```\nsecond\n```\n| a | b |\n|---|---|')
  assert.equal((out.match(/<button /g) || []).length, 2, 'two fences; the table has no Copy button')
  assert.equal((out.match(/<div class="md-code"><button class="md-copy" type="button" data-copy="1" aria-label="Copy code">Copy<\/button><pre class="md-pre">/g) || []).length, 2)
  assert.match(out, /<table class="md-tbl">/, 'the pipe table renders as a table')
  assert.doesNotMatch(out, /<pre[^>]*>(?:(?!<\/pre>)[\s\S])*<button/, 'no button inside a <pre>')
  assert.doesNotMatch(out, /<script|\son[a-z]+=|style=/, 'escaped, no inline handler, no inline style')
  assert.match(out, /x\(&quot;&lt;\/pre&gt;&lt;script&gt;&quot;\)/)
  assert.doesNotMatch(mdHtml('just `inline` and **bold**\n- list'), /button|md-code/, 'no code block, no button')
  assert.doesNotMatch(chatPage(), /onclick=/, 'the page has no inline handler')
})

test('css: the button is a 32 px touch target, the fallback textarea is off-screen without an inline style', () => {
  const css = chatAppCss()
  assert.match(css, /\.md \.md-copy\{[^}]*min-height:32px/)
  assert.match(css, /\.md \.md-copy\{[^}]*min-width:56px/)
  assert.match(css, /\.copyta\{[^}]*position:fixed[^}]*opacity:0[^}]*font-size:16px/, '16 px: iOS does not zoom on focus')
})

test('click on Copy: the <pre> text goes to navigator.clipboard.writeText (not the button text); "Copied" shows, then "Copy" again', async () => {
  const written = []
  const page = openPage({ clipboard: { writeText: async t => { written.push(t) } } })
  const { btn, ev } = block('npm test\nline two')
  page.els.view.fire('click', ev)
  await tick()
  assert.deepEqual(written, ['npm test\nline two'])
  assert.equal(btn.textContent, 'Copied')
  assert.deepEqual(page.log, [], 'the fallback was not needed')
  const mine = page.timers.filter(t => t[1] === 1500)     // the page sets other timers too (toast, polling)
  assert.equal(mine.length, 1)
  mine[0][0]()
  assert.equal(btn.textContent, 'Copy')
})

test('no Clipboard API: hidden readonly textarea, select + setSelectionRange(0, length) for iOS, execCommand("copy"), then the textarea is removed', async () => {
  const page = openPage({ clipboard: undefined })
  const { btn, ev } = block('héllo\n"q" <b>')
  page.els.view.fire('click', ev)
  await tick()
  assert.deepEqual(page.log, [['append', 'copyta', '', 'héllo\n"q" <b>'], ['focus'], ['select'], ['range', 0, 'héllo\n"q" <b>'.length], ['exec', 'copy'], ['remove', 'héllo\n"q" <b>']])
  assert.equal(btn.textContent, 'Copied')
})

test('Clipboard API refuses (permission, insecure context): the textarea fallback runs; when that fails too the button says "Copy failed"', async () => {
  const refuse = { writeText: async () => { throw new Error('NotAllowedError') } }
  const a = openPage({ clipboard: refuse })
  const one = block('abc')
  a.els.view.fire('click', one.ev)
  await tick()
  assert.ok(a.log.some(l => l[0] === 'exec'), 'fallback tried')
  assert.equal(one.btn.textContent, 'Copied')
  const b = openPage({ clipboard: refuse, exec: false })
  const two = block('abc')
  b.els.view.fire('click', two.ev)
  await tick()
  assert.equal(two.btn.textContent, 'Copy failed')
  assert.ok(b.log.some(l => l[0] === 'remove'), 'the textarea is removed even when the copy failed')
  const c = openPage({ clipboard: undefined, exec: () => { throw new Error('boom') } })
  const three = block('abc')
  c.els.view.fire('click', three.ev)
  await tick()
  assert.equal(three.btn.textContent, 'Copy failed')
})

test('a Copy button without a <pre> beside it copies nothing; other taps do not copy', async () => {
  const written = []
  const page = openPage({ clipboard: { writeText: async t => { written.push(t) } } })
  const btn = { textContent: 'Copy', parentNode: { querySelector: () => null } }
  page.els.view.fire('click', { target: { closest: sel => (sel === '[data-copy]' ? btn : null) } })
  page.els.view.fire('click', { target: { closest: () => null } })
  await tick()
  assert.deepEqual(written, [])
  assert.equal(btn.textContent, 'Copy')
})
