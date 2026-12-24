// The phone's ask card turns a config-approval page URL into a tappable same-origin link (iOS does not auto-link card text).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { chatAppJs, escapeHtml } from '../hub/chat.js'
import { CONFIG_PAGE } from '../hub/configpage.js'

const src = chatAppJs()
const fn = /function askQuestionHtml\(q\) \{[\s\S]*?\n\}\n/.exec(src)
const ctx = vm.createContext({ escapeHtml })

test('ask card: config page URL becomes a same-origin link; other text and urls stay escaped text', () => {
  assert.ok(fn, 'askQuestionHtml exists in the chat app script')
  vm.runInContext(fn[0], ctx)
  const q = ctx.askQuestionHtml
  assert.equal(q('Open https://remote.example.org/chat/config?id=cfg_c1950fe00e now'), 'Open <a class="cfglink" href="/chat/config?id=cfg_c1950fe00e">Open the config approval page</a> now')
  assert.equal(q('list https://x.org/chat/config end'), 'list <a class="cfglink" href="/chat/config">Open the config approval page</a> end')
  assert.equal(q('see https://evil.test/other?id=cfg_c1950fe00e <b>x</b>'), 'see https://evil.test/other?id=cfg_c1950fe00e &lt;b&gt;x&lt;/b&gt;')
  assert.equal(q('https://x.org/chat/config?id="><script>'), 'https://x.org/chat/config?id=&quot;&gt;&lt;script&gt;'.replace('https://x.org/chat/config?id=&quot;&gt;&lt;script&gt;', '<a class="cfglink" href="/chat/config">Open the config approval page</a>?id=&quot;&gt;&lt;script&gt;'))
})

test('config page has a way back to the chat (standalone home screen app has no browser back)', () => {
  assert.match(CONFIG_PAGE, /<a href="\/chat">Back to chat<\/a>/)
})
