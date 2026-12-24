// mdHtml: the Markdown subset the phone renders for what sessions write. Escapes first, emits only its own tags.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mdHtml } from '../hub/chat.js'

// the Copy button of a code block: it sits beside the <pre>, and the page's click handler copies the <pre> text
const COPY = '<button class="md-copy" type="button" data-copy="1" aria-label="Copy code">Copy</button>'

test('mdHtml: bold, italic, inline code, headings, lists, fences and tables', () => {
  assert.equal(mdHtml('**done** run `npm test` *now*'), '<div class="md-p"><b>done</b> run <code>npm test</code> <i>now</i></div>')
  assert.equal(mdHtml('# Title\n- a\n- **b**\n\n1. one\n2. two'),
    '<div class="md-h">Title</div><ul class="md-l"><li>a</li><li><b>b</b></li></ul><ol class="md-l"><li>one</li><li>two</li></ol>')
  assert.equal(mdHtml('line 1\nline 2'), '<div class="md-p">line 1<br>line 2</div>')
  assert.equal(mdHtml('```\nif (a < b) **x**\n```'), '<div class="md-code">' + COPY + '<pre class="md-pre"><code>if (a &lt; b) **x**</code></pre></div>')
  assert.equal(mdHtml('| a | b |\n|---|---|'), '<div class="md-tblw"><table class="md-tbl"><thead><tr><th>a</th><th>b</th></tr></thead></table></div>')
  assert.equal(mdHtml('| a | b |\n| c | d |'), '<div class="md-code">' + COPY + '<pre class="md-pre">| a | b |\n| c | d |</pre></div>')
  assert.equal(mdHtml('`**not bold**`'), '<div class="md-p"><code>**not bold**</code></div>')
})

test('mdHtml: identifiers and arithmetic stay as they are', () => {
  assert.equal(mdHtml('snake_case_name a*b*c 2 * 3 * 4'), '<div class="md-p">snake_case_name a*b*c 2 * 3 * 4</div>')
})

test('mdHtml: HTML is escaped everywhere, only http(s) links become links', () => {
  const out = mdHtml('<img src=x onerror=alert(1)> **<script>x</script>** `<b>` [ok](https://example.com/a?b=1&c=2) [bad](javascript:alert(1)) [q](https://e.com/"onmouseover=x)')
  assert.doesNotMatch(out, /<img|<script|javascript:alert\(1\)"|href="javascript/)
  assert.match(out, /&lt;img src=x onerror=alert\(1\)&gt;/)
  assert.match(out, /<b>&lt;script&gt;x&lt;\/script&gt;<\/b>/)
  assert.match(out, /<code>&lt;b&gt;<\/code>/)
  assert.match(out, /<a href="https:\/\/example\.com\/a\?b=1&amp;c=2" target="_blank" rel="noopener noreferrer">ok<\/a>/)
  assert.match(out, /\[bad\]\(javascript:alert\(1\)\)/)
  assert.doesNotMatch(out, /href="[^"]*"onmouseover/, 'a quote cannot end the href')
  assert.equal(mdHtml(null), '')
})

test('mdHtml: a numbered list broken by blank lines or other text keeps its numbers', () => {
  assert.equal(mdHtml('1. one\n\n2. two\n\n3. three'), '<ol class="md-l"><li>one</li></ol><ol start="2" class="md-l"><li>two</li></ol><ol start="3" class="md-l"><li>three</li></ol>')
  assert.equal(mdHtml('4) four\nmore\n5) five'), '<ol start="4" class="md-l"><li>four</li></ol><div class="md-p">more</div><ol start="5" class="md-l"><li>five</li></ol>')
  assert.doesNotMatch(mdHtml('- a\n\n- b'), /start=/)
})

const link = u => `<a href="${u}" target="_blank" rel="noopener noreferrer">${u}</a>`

test('mdHtml: a plain http(s) address is a link, its final punctuation is not part of it', () => {
  assert.equal(mdHtml('see https://example.org/a_b?x=1&y=*2*#f.'), `<div class="md-p">see ${link('https://example.org/a_b?x=1&amp;y=*2*#f')}.</div>`)
  assert.equal(mdHtml('(http://pi.local:8080/x), **https://a.example**'), `<div class="md-p">(${link('http://pi.local:8080/x')}), <b>${link('https://a.example')}</b></div>`)
  assert.equal(mdHtml('網址：https://a.example/x路'), `<div class="md-p">網址：${link('https://a.example/x')}路</div>`)
  assert.equal(mdHtml('- https://a.example'), `<ul class="md-l"><li>${link('https://a.example')}</li></ul>`)
})

test('mdHtml: plain links stay safe with hostile input', () => {
  for (const s of ['javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'ftp://a.example', 'xhttps://a.example', 'https://', '`https://a.example`'])
    assert.doesNotMatch(mdHtml(s), /<a /, s)
  const out = mdHtml('https://a.example/"onmouseover="alert(1) https://b.example/<script>x</script> \u00010\u0002')
  assert.equal(out, `<div class="md-p">${link('https://a.example/')}&quot;onmouseover=&quot;alert(1) ${link('https://b.example/')}&lt;script&gt;x&lt;/script&gt; 0</div>`)
  assert.equal(mdHtml('[see https://a.example here](https://b.example)').match(/<a /g).length, 1, 'no link inside a link')
})

test('mdHtml: quote, checkbox and rule', () => {
  assert.equal(mdHtml('> one\n> **two**\nafter'), '<blockquote class="md-q">one<br><b>two</b></blockquote><div class="md-p">after</div>')
  assert.equal(mdHtml('- [ ] open\n- [x] done\n- [link](https://e.com/)'),
    '<ul class="md-l"><li class="md-task">&#9744;&#65038; open</li><li class="md-task">&#9745;&#65038; done</li><li><a href="https://e.com/" target="_blank" rel="noopener noreferrer">link</a></li></ul>')
  assert.equal(mdHtml('a\n\n---\n* * *\nb'), '<div class="md-p">a</div><hr class="md-hr"><hr class="md-hr"><div class="md-p">b</div>')
  assert.equal(mdHtml('> <img src=x onerror=alert(1)>\n- [ ] <script>'),
    '<blockquote class="md-q">&lt;img src=x onerror=alert(1)&gt;</blockquote><ul class="md-l"><li class="md-task">&#9744;&#65038; &lt;script&gt;</li></ul>')
})


test('mdHtml: a long run of punctuation inside an address does not freeze the page', () => {
  const t = performance.now()
  mdHtml('http://a' + '.'.repeat(60000) + 'z')
  assert.ok(performance.now() - t < 1000, `${Math.round(performance.now() - t)} ms`)
})

test('mdHtml: a plain address is linked whole or not at all', () => {
  assert.equal(mdHtml('https://en.example/wiki/Foo_(bar) (https://a.example/x_(y)z).'),
    `<div class="md-p">${link('https://en.example/wiki/Foo_(bar)')} (${link('https://a.example/x_(y)z')}).</div>`)
  for (const s of ['https://a.example/a(b', 'https://a.example/café']) {
    assert.doesNotMatch(mdHtml(s), /<a /, s)
  }
  assert.equal(mdHtml('https://a.example/,然後'), `<div class="md-p">${link('https://a.example/')},然後</div>`)
})

test('mdHtml: a final "&" is not part of a plain address', () => {
  assert.equal(mdHtml('see https://a.example/?q=1& now'), `<div class="md-p">see ${link('https://a.example/?q=1')}&amp; now</div>`)
  assert.equal(mdHtml('https://a.example/?q=1&.'), `<div class="md-p">${link('https://a.example/?q=1')}&amp;.</div>`)
})

test('mdHtml: Chinese written without spaces around a plain address still gets the link', () => {
  const p = (before, url, after) => `<div class="md-p">${before}${link(url)}${after}</div>`
  assert.equal(mdHtml('見https://a.com/x的說明'), p('見', 'https://a.com/x', '的說明'))
  assert.equal(mdHtml('請看，https://a.com，然後'), p('請看，', 'https://a.com', '，然後'))
  assert.equal(mdHtml('https://a.com的說明'), p('', 'https://a.com', '的說明'))
  assert.equal(mdHtml('官網https://a.com/x(備註)'), p('官網', 'https://a.com/x', '(備註)'))
  assert.equal(mdHtml('これはhttps://a.jp/yです'), p('これは', 'https://a.jp/y', 'です'))
  assert.equal(mdHtml('舊https://a.com/1和https://b.com/2。').match(/<a /g).length, 2)
})

test('mdHtml: no link to part of a host name', () => {
  for (const s of ['https://café.example', 'https://www.例え.jp', 'https://a.中国', 'https://my-網站.tw', 'https://例え.jp']) {
    assert.doesNotMatch(mdHtml(s), /<a /, s)
  }
  const t = performance.now()
  mdHtml('https://' + 'a.'.repeat(60000) + '中 ' + '見https://a.com/x的'.repeat(3000))
  assert.ok(performance.now() - t < 1000, `${Math.round(performance.now() - t)} ms`)
})

test('mdHtml: Chinese in the host, or right after "/" or "?", keeps the whole address as text', () => {
  for (const s of ['https://abc中文.com', 'https://a中.com/x', 'https://user@ex中.com', 'https://abc中文.中國', 'https://a中.b.com',
    'https://a.com/中文', 'https://en.example/wiki/中文', 'https://a.com/?中', 'https://a.com/x?中', 'https://a.com/?q=中',
    'https://a.com/?a=1&中', 'https://a.com/x-中', 'https://a.com/x_(中文)', 'https://a.com/x#中', '見https://a.com/的說明']) {
    assert.doesNotMatch(mdHtml(s), /<a /, s)
  }
  const href = s => [...mdHtml(s).matchAll(/href="([^"]*)"/g)].map(m => m[1])
  assert.deepEqual(href('見https://a.com/x的說明'), ['https://a.com/x'])
  assert.deepEqual(href('見https://a.com的說明'), ['https://a.com'])
  assert.deepEqual(href('https://a.com/wiki中文'), ['https://a.com/wiki'])
  assert.deepEqual(href('看https://a.com/，很好'), ['https://a.com/'])
  assert.deepEqual(href('看https://a.com/。'), ['https://a.com/'])
  const t = performance.now()
  mdHtml('https://a' + '中'.repeat(60000) + ' ' + 'https://a.com的'.repeat(3000))
  assert.ok(performance.now() - t < 1000, `${Math.round(performance.now() - t)} ms`)
})
