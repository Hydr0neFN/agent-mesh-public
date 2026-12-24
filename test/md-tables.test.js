// GFM pipe tables in mdHtml: valid header + separator rows render as <table>, everything else keeps the code box.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mdHtml, chatPage, chatAppCss } from '../hub/chat.js'

const COPY = '<button class="md-copy" type="button" data-copy="1" aria-label="Copy code">Copy</button>'
const BOX = s => '<div class="md-code">' + COPY + '<pre class="md-pre">' + s + '</pre></div>'

test('tables: header, separator and rows render as a table with inline cell markup', () => {
  const out = mdHtml('| id | note |\n|---|---|\n| ef3a56f | `ef3a56f` |')
  assert.equal(out, '<div class="md-tblw"><table class="md-tbl"><thead><tr><th>id</th><th>note</th></tr></thead><tbody><tr><td>ef3a56f</td><td><code>ef3a56f</code></td></tr></tbody></table></div>')
  assert.match(out, /<table class="md-tbl">/)
  assert.match(out, /<code>ef3a56f<\/code>/)
  assert.doesNotMatch(out, /md-code|md-pre|md-copy/)
  assert.equal(out.includes('|'), false, 'cell pipes are consumed, not echoed')
})

test('tables: alignment comes from the separator row', () => {
  assert.equal(mdHtml('| l | c | r |\n|:---|:---:|---:|\n| 1 | 2 | 3 |'),
    '<div class="md-tblw"><table class="md-tbl"><thead><tr><th class="al-l">l</th><th class="al-c">c</th><th class="al-r">r</th></tr></thead><tbody><tr><td class="al-l">1</td><td class="al-c">2</td><td class="al-r">3</td></tr></tbody></table></div>')
})

test('tables: an escaped pipe stays in one cell', () => {
  assert.equal(mdHtml('| a | b |\n|---|---|\n| x \\| y | z |'),
    '<div class="md-tblw"><table class="md-tbl"><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>x | y</td><td>z</td></tr></tbody></table></div>')
})

test('tables: short rows are padded and long rows truncated to the header width', () => {
  assert.equal(mdHtml('| a | b | c |\n|---|---|---|\n| 1 |\n| 1 | 2 | 3 | 4 |'),
    '<div class="md-tblw"><table class="md-tbl"><thead><tr><th>a</th><th>b</th><th>c</th></tr></thead><tbody><tr><td>1</td><td></td><td></td></tr><tr><td>1</td><td>2</td><td>3</td></tr></tbody></table></div>')
})

test('tables: a header-only table has no tbody', () => {
  const out = mdHtml('| a | b |\n|---|---|')
  assert.equal(out, '<div class="md-tblw"><table class="md-tbl"><thead><tr><th>a</th><th>b</th></tr></thead></table></div>')
  assert.doesNotMatch(out, /<tbody>/)
})

test('tables: header/separator cell-count mismatch falls back to the code box', () => {
  assert.equal(mdHtml('| a | b |\n|---|'), BOX('| a | b |\n|---|'))
})

test('tables: cell HTML is escaped and only http(s) links become links', () => {
  const out = mdHtml('| h1 | h2 |\n|---|---|\n| <script>alert(1)</script> | <img src=x onerror=alert(1)> |\n| [bad](javascript:alert(1)) | [q](https://e.com/"onmouseover=x) |\n| `<b>` | ok |')
  assert.doesNotMatch(out, /<script|<img/)
  assert.match(out, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
  assert.match(out, /&lt;img src=x onerror=alert\(1\)&gt;/)
  assert.match(out, /\[bad\]\(javascript:alert\(1\)\)/)
  assert.doesNotMatch(out, /href="javascript/)
  assert.doesNotMatch(out, /href="[^"]*"onmouseover/)
  assert.match(out, /<code>&lt;b&gt;<\/code>/)
})

test('tables: bold and links render inside cells', () => {
  assert.equal(mdHtml('| b | l |\n|---|---|\n| **bold** | [l](https://e.com/x) |'),
    '<div class="md-tblw"><table class="md-tbl"><thead><tr><th>b</th><th>l</th></tr></thead><tbody><tr><td><b>bold</b></td><td><a href="https://e.com/x" target="_blank" rel="noopener noreferrer">l</a></td></tr></tbody></table></div>')
})

test('tables: report images use the same placeholder as elsewhere', () => {
  const opts = { images: ['a.png'], src: () => 'loading' }
  const out = mdHtml('| a |\n|---|\n| ![x](img:a.png) |', opts)
  const plain = mdHtml('![x](img:a.png)', opts)
  const placeholder = '<span class="md-imgalt">x&hellip;</span>'
  assert.match(plain, new RegExp(placeholder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.equal(out, '<div class="md-tblw"><table class="md-tbl"><thead><tr><th>a</th></tr></thead><tbody><tr><td>' + placeholder + '</td></tr></tbody></table></div>')
})

test('tables: paragraphs and lists around a table keep rendering', () => {
  const out = mdHtml('before\n\n| a |\n|---|\n| 1 |\n\nafter')
  assert.match(out, /<div class="md-p">before<\/div>/)
  assert.match(out, /<table class="md-tbl">/)
  assert.match(out, /<div class="md-p">after<\/div>/)
  const withList = mdHtml('| a |\n|---|\n| 1 |\n- x')
  assert.match(withList, /<table class="md-tbl">/)
  assert.match(withList, /<ul class="md-l"><li>x<\/li><\/ul>/)
})

test('tables: pipe lines inside a fence stay code', () => {
  const out = mdHtml('```\n| a | b |\n|---|---|\n| 1 | 2 |\n```')
  assert.equal(out, '<div class="md-code">' + COPY + '<pre class="md-pre"><code>| a | b |\n|---|---|\n| 1 | 2 |</code></pre></div>')
  assert.doesNotMatch(out, /<table/)
})

test('tables: an ASCII box-drawing diagram in a fence stays code with Copy', () => {
  const out = mdHtml('```\n+---+\n| x |\n+---+\n```')
  assert.equal(out, '<div class="md-code">' + COPY + '<pre class="md-pre"><code>+---+\n| x |\n+---+</code></pre></div>')
  assert.match(out, /md-copy/)
  assert.doesNotMatch(out, /<table/)
})

test('tables: pipe lines without a separator stay the code box', () => {
  assert.equal(mdHtml('| a |\n| b |'), BOX('| a |\n| b |'))
})

test('tables: a table interrupts a paragraph (no blank line needed)', () => {
  assert.equal(mdHtml('text\n| a |\n|---|\n| 1 |'),
    '<div class="md-p">text</div><div class="md-tblw"><table class="md-tbl"><thead><tr><th>a</th></tr></thead><tbody><tr><td>1</td></tr></tbody></table></div>')
})

test('tables: the page CSS gives the wrapper its own horizontal scroll', () => {
  const m = /\.md \.md-tblw\{([^}]*)\}/.exec(chatPage())
  assert.ok(m, '.md .md-tblw rule exists in chatPage() CSS')
  assert.match(m[1], /overflow-x:auto/)
  assert.match(m[1], /max-width:100%/)
})

test('mdHtml tables: a long run of spaces in a pipe line stays linear', () => {
  const t0 = Date.now()
  mdHtml('|' + ' '.repeat(60000) + 'a\n|--|')
  mdHtml('| a |\n|--|\n|' + ' '.repeat(60000) + 'a')
  assert.ok(Date.now() - t0 < 500, 'no quadratic whitespace trim')
})

test('tables: as wide as their text, a long cell wraps at 200 px', () => {
  const css = chatAppCss()
  assert.match(css, /\n\.md \.md-tbl\{width:max-content;/)
  assert.match(css, /\n\.md \.md-tbl th,\.md \.md-tbl td\{[^}]*max-width:200px;/)
})
