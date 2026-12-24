// Mobile chat (prototype): the history store behind the phone UI, and the page itself.
//
// The phone is an ordinary tailnet node that registers one pseudo-session (`<phone-node>/mobile`)
// through the normal /v1/register, /v1/send and /v1/reply APIs. What the normal APIs cannot give a
// chat is history: a message body is dropped from the hub as soon as it is read. So the hub keeps a
// small per-phone chat log (text only, no files) for the messages that go to or from such a chat
// session. It lives in chat.jsonl, is capped, and expires with the message TTL.
import fs from 'node:fs'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { stripOptionPrefix } from './asks.js'
import { snippetOf } from './reports.js'

// Only sessions called mobile, mobile-2, mobile.pixel ... may ask for a chat log.
export const CHAT_SESSION_RE = /^mobile(?:[._-][A-Za-z0-9._-]{0,40})?$/
export const MAX_CHAT_ENTRIES = 1000          // per phone session
export const MAX_ENTRY_TEXT = 16 * 1024        // chars kept per entry (the message itself may be longer)
const MAX_PEER_LEN = 140

// Also embedded verbatim into the page (via toString), so the UI and the tests use the same code.
export function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  })
}

// A small Markdown subset for what sessions write (also embedded via toString). Everything is escaped first;
// the only tags it emits are its own: blocks with <br>, headings, lists, code, b, i and http(s) links, plus
// (with opts) <img> for blob: report images and <span> for their alt text while one loads or cannot be shown.
export function mdHtml(s, opts) {
  var imgs = opts && Array.isArray(opts.images) ? opts.images : null;
  var src = opts && typeof opts.src === 'function' ? opts.src : null;
  var imgsOut = [];
  function imgHtml(name, alt) {
    var at = alt || name, known = false, u = null;
    for (var k = 0; k < imgs.length; k++) if (imgs[k] === name) known = true;
    if (known && src) u = src(name);
    // alt comes from the already escaped text, so it must not be escaped a second time
    if (typeof u === 'string' && u.indexOf('blob:') === 0) return '<img class="md-img" data-imgopen="' + escapeHtml(name) + '" alt="' + at + '" src="' + escapeHtml(u) + '">';
    if (u === 'loading') return '<span class="md-imgalt">' + at + '&hellip;</span>';
    return '<span class="md-imgalt">' + at + '</span>';
  }
  function inline(t) {
    return t.split('`').map(function (part, i) {
      if (i % 2) return '<code>' + escapeHtml(part) + '</code>'
      var x = escapeHtml(part)
      // report images first, as an opaque slot: the bold/italic/link rules below must never see the tag
      x = x.replace(/[\u0001\u0002]/g, '')
      if (imgs) {
        x = x.replace(/!\[([^\]\n]{0,200})\]\(img:([A-Za-z0-9][A-Za-z0-9._-]{0,59})\)/g, function (m, alt, name) {
          imgsOut.push(imgHtml(name, alt))
          return '\u0001' + (imgsOut.length - 1) + '\u0002'
        })
      }
      x = x
        .replace(/\[([^\]\n]{1,300})\]\((https?:\/\/[^\s)"]{1,2000})\)/g, function (m, label, url) { return '<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + label + '</a>' })
        // plain http(s) addresses (the text is escaped already): an opaque slot too, so the rules below leave the href alone;
        // a [text](url) link above is skipped as a whole
        .split(/(<a [^>]*>.*?<\/a>)/).map(function (seg, j) {
          return j % 2 ? seg : seg.replace(/(^|[\s(*\u3000-\u303F\uFF00-\uFF0F\uFF1A-\uFF20\p{scx=Han}\p{scx=Hira}\p{scx=Kana}\p{scx=Hang}\p{scx=Bopo}])(https?:\/\/[A-Za-z0-9\-._~:\/?#@!$&'*+,;=%]+(?:\([A-Za-z0-9\-._~:\/?#@!$&'*+,;=%]*\)[A-Za-z0-9\-._~:\/?#@!$&'*+,;=%]*)*)/gu, function (m, pre, url, at, all) {
            // {1,64}: an unbounded run is retried from each of its characters and freezes the phone on a long one
            var u = url.split(/&(?:quot|lt|gt);/)[0].replace(/(?:&#39;|&amp;|[.,;:!?'*]){1,64}$/, '')
            // Chinese is written without spaces: a CJK character ends the address ("(" before one opens a note). Plain text
            // when that would cut it short: in the host ("www." + more, or "a" + more + ".com"), or right after "/", "?" and the
            // like (/wiki/ + a Chinese title). Before "(" or another letter (café) the address goes on: no link to a part of it
            var rest = all.slice(at + m.length), cjk = /^\(?[\p{scx=Han}\p{scx=Hira}\p{scx=Kana}\p{scx=Hang}\p{scx=Bopo}]/u.test(rest)
            var word = cjk && /^\(?\p{L}/u.test(rest), bare = /^https?:\/\/[^\/?#]*$/.test(url)      // word: a letter, not punctuation
            var cut = cjk ? (bare && /[.\-]$/.test(url)) || (word && (/(?:[\/?#=+@_~\-]|&amp;)$/.test(url) || (bare && /^[\p{L}\p{N}\-]+\.\p{L}/u.test(rest))))
              : u === url && /^[(\p{L}\p{N}]/u.test(rest)
            if (/^https?:\/\/$/.test(u) || cut) return m
            imgsOut.push('<a href="' + u + '" target="_blank" rel="noopener noreferrer">' + u + '</a>')
            return pre + '\u0001' + (imgsOut.length - 1) + '\u0002' + url.slice(u.length)
          })
        }).join('')
        .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
        .replace(/(^|[^*\w])\*([^*\s][^*\n]*?)\*(?!\w)/g, '$1<i>$2</i>')
      x = x.replace(/\u0001(\d+)\u0002/g, function (m, n) { return imgsOut[Number(n)] })
      return x
    }).join('')
  }
  // split a pipe-table row on unescaped "|"; a "\|" stays in its cell (and loses its backslash later)
  function splitCells(line) {
    var t = String(line).trim()
    var parts = [], cur = '', j, c
    for (j = 0; j < t.length; j++) {
      c = t.charAt(j)
      if (c === '\\' && j + 1 < t.length) { cur += c + t.charAt(j + 1); j++ }
      else if (c === '|') { parts.push(cur); cur = '' }
      else cur += c
    }
    parts.push(cur)
    if (parts.length && parts[0] === '') parts.shift()
    if (parts.length && parts[parts.length - 1] === '') parts.pop()
    return parts.map(function (p) { return p.replace(/\\\|/g, '|').trim() })
  }
  // the Copy button sits next to the <pre>, never inside it; the page's click handler copies that <pre>'s text
  var copyBtn = '<button class="md-copy" type="button" data-copy="1" aria-label="Copy code">Copy</button>'
  var out = [], lines = String(s == null ? '' : s).replace(/\r\n?/g, '\n').split('\n'), i = 0, para = [], list = null, cells = 0, big = false
  function flush() {
    if (para.length) { out.push('<div class="md-p">' + para.map(inline).join('<br>') + '</div>'); para = [] }
    if (list) { out.push('<' + list.tag + (list.start > 1 ? ' start="' + list.start + '"' : '') + ' class="md-l">' + list.items.map(function (x) {
      var k = /^\[([ xX])\](?:\s+(.*))?$/.exec(x)      // "- [x] done": a box in place of the bullet
      return k ? '<li class="md-task">' + (k[1] === ' ' ? '&#9744;' : '&#9745;') + '&#65038; ' + inline(k[2] || '') + '</li>' : '<li>' + inline(x) + '</li>'
    }).join('') + '</' + list.tag + '>'); list = null }
  }
  while (i < lines.length) {
    var l = lines[i], m
    if (/^\s*```/.test(l)) {
      flush()
      var code = [], mm = /^\s*```\s*mermaid(\s|$)/i.test(l)
      for (i++; i < lines.length && !/^\s*```/.test(lines[i]); i++) code.push(lines[i])
      // a mermaid block the page may draw (mmdScan): only once its fence is closed, so a half-written one stays code
      var src = code.join('\n'), big = false
      if (mm) { mm = i < lines.length; big = mm && src.length > 20000 }
      out.push('<div class="md-code' + (mm && !big ? ' md-mmd' : '') + '">' + copyBtn + (big ? '<div class="mmd-msg">Diagram could not be drawn</div>' : '') + '<pre class="md-pre"><code>' + escapeHtml(src) + '</code></pre></div>'); i++; continue
    }
    if (/^\s*\|/.test(l)) {
      var hc = splitCells(l), sc = i + 1 < lines.length ? splitCells(lines[i + 1]) : null, isTbl = !!sc && sc.length > 0 && sc.length === hc.length, q
      if (isTbl) for (q = 0; q < sc.length; q++) if (!/^:?-{1,}:?$/.test(sc[q])) { isTbl = false; break }
      if (isTbl) {
        // header columns x rows, counted before any HTML: a few KB of bare "|" rows under a wide header is 100 MB of cells
        var e = i + 2
        while (e < lines.length && /^\s*\|/.test(lines[e])) e++
        cells += hc.length * (e - i - 1)
        if (cells > 20000) { isTbl = false; big = true }
      }
      if (isTbl) {
        flush()
        var als = sc.map(function (c) {
          var lf = c.charAt(0) === ':', rt = c.charAt(c.length - 1) === ':'
          return lf && rt ? 'al-c' : lf ? 'al-l' : rt ? 'al-r' : ''
        })
        var cell = function (tag, txt, k) { return '<' + tag + (als[k] ? ' class="' + als[k] + '"' : '') + '>' + inline(txt) + '</' + tag + '>' }
        var hrow = '<tr>' + hc.map(function (c, k) { return cell('th', c, k) }).join('') + '</tr>'
        var b = i + 2, rws = []
        for (; b < lines.length && /^\s*\|/.test(lines[b]); b++) {
          var rc = splitCells(lines[b])
          if (rc.length < hc.length) { while (rc.length < hc.length) rc.push('') }
          else if (rc.length > hc.length) rc = rc.slice(0, hc.length)
          rws.push('<tr>' + rc.map(function (c, k) { return cell('td', c, k) }).join('') + '</tr>')
        }
        out.push('<div class="md-tblw"><table class="md-tbl"><thead>' + hrow + '</thead>' + (rws.length ? '<tbody>' + rws.join('') + '</tbody>' : '') + '</table></div>')
        i = b; continue
      }
      flush()
      var rows = []
      for (; i < lines.length && /^\s*\|/.test(lines[i]); i++) rows.push(lines[i])
      out.push('<div class="md-code">' + copyBtn + '<pre class="md-pre">' + escapeHtml(rows.join('\n')) + '</pre></div>'); continue
    }
    if ((m = /^\s{0,3}(#{1,6})\s+(.*)$/.exec(l))) { flush(); out.push('<div class="md-h">' + inline(m[2]) + '</div>'); i++; continue }
    if (/^\s{0,3}>/.test(l)) {
      flush()
      var qs = []
      for (; i < lines.length && /^\s{0,3}>/.test(lines[i]); i++) qs.push(lines[i].replace(/^\s{0,3}>\s?/, ''))
      out.push('<blockquote class="md-q">' + qs.map(inline).join('<br>') + '</blockquote>'); continue
    }
    if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(l)) { flush(); out.push('<hr class="md-hr">'); i++; continue }
    if ((m = /^\s*([-*+]|\d+[.)])\s+(.*)$/.exec(l))) {
      var tag = /\d/.test(m[1]) ? 'ol' : 'ul'
      if (para.length || (list && list.tag !== tag)) flush()
      if (!list) list = { tag: tag, items: [], start: tag === 'ol' ? Math.min(parseInt(m[1], 10) || 1, 99999) : 1 }
      list.items.push(m[2]); i++; continue
    }
    if (!l.trim()) { flush(); i++; continue }
    if (list) flush()
    para.push(l); i++
  }
  flush()
  return big && opts && opts.whole ? '' : out.join('')      // whole: '' tells the file viewer to show the file as text
}

export function createChatLog({ file, now = Date.now, ttlMs, logger = () => {} }) {
  const byPhone = new Map()     // "node/mobile" -> entry[] (oldest first)
  let dirty = 0

  function prune(t = now()) {
    let removed = 0
    for (const [phone, list] of byPhone) {
      const keep = list.filter(e => t - e.at <= ttlMs()).slice(-MAX_CHAT_ENTRIES)
      removed += list.length - keep.length
      if (keep.length) byPhone.set(phone, keep); else byPhone.delete(phone)
    }
    return removed
  }

  function rewrite() {
    const lines = []
    for (const list of byPhone.values()) for (const e of list) lines.push(JSON.stringify(e) + '\n')
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, lines.join(''))
    fs.renameSync(tmp, file)
    dirty = 0
  }

  if (fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue
      try {
        const e = JSON.parse(line)
        if (typeof e.phone !== 'string' || typeof e.id !== 'string') continue
        if (!byPhone.has(e.phone)) byPhone.set(e.phone, [])
        byPhone.get(e.phone).push(e)
      } catch { logger('meshd', 'skipping unreadable line in chat.jsonl') }
    }
    prune()
    try { rewrite() } catch (e) { logger('meshd', `chat log compaction failed: ${e.message}`) }
  }

  return {
    // entry: { id, phone, peer, conv?, dir: 'in'|'out', text, files, reply_to, at }   (conv: the conversation id of the agent side)
    add(entry) {
      const e = { ...entry, text: String(entry.text ?? '').slice(0, MAX_ENTRY_TEXT) }
      if (!byPhone.has(e.phone)) byPhone.set(e.phone, [])
      const list = byPhone.get(e.phone)
      list.push(e)
      fs.appendFileSync(file, JSON.stringify(e) + '\n')
      if (list.length > MAX_CHAT_ENTRIES * 1.2) { prune(); try { rewrite() } catch { /* next time */ } } else dirty++
    },
    // A rename: what belongs to conversation `fromConv` belongs to `toConv`, and what was said under peer `fromPeer` (null: the name
    // is someone else's now) is filed under `toPeer`. Entries from before conversation tags move by name, from `since` on only.
    move({ node, fromPeer, toPeer, fromConv, toConv, since }) {
      const at = c => node + '/@' + c
      let changed = 0
      for (const list of byPhone.values()) for (const e of list) {
        if (e.conv ? e.conv !== fromConv : !(e.peer === fromPeer && e.at >= since)) continue
        const peer = e.peer === fromPeer ? toPeer : e.peer === at(fromConv) ? at(toConv) : e.peer
        if (peer === e.peer && e.conv === toConv) continue
        e.peer = peer; e.conv = toConv; changed++
      }
      if (changed) try { rewrite() } catch (e) { logger('meshd', `chat log rewrite failed: ${e.message}`) }
      return changed
    },
    // opt.conv (B2): only the entries tagged with that conversation (any peer name, so a rename keeps its history), plus the entries
    // without a tag (written before B2) of this peer name when opt.legacy. opt.convOf resolves the live conversation for an entry.
    thread(phone, peer, limit = 200, opt = null) {
      const convOf = opt?.convOf ?? (e => e.conv)
      const keep = opt?.conv ? e => { const c = convOf(e); return c === opt.conv || (opt.legacy === true && !c && e.peer === peer) } : e => e.peer === peer
      return (byPhone.get(phone) ?? []).filter(keep).slice(-limit)
    },
    // Full-text search over this phone's log, newest first: every token (lower case) must be a substring of the text.
    search(phone, tokens, limit = 20, opt = null) {
      const convOf = opt?.convOf ?? (e => e.conv)
      const out = []
      const list = byPhone.get(phone) ?? []
      for (let i = list.length - 1; i >= 0 && out.length < limit; i--) {
        const e = list[i]
        const low = String(e.text ?? '').toLowerCase()
        if (!tokens.every(t => low.includes(t))) continue
        out.push({ peer: e.peer, conv: convOf(e) ?? null, id: e.id, at: e.at, dir: e.dir, snippet: snippetOf(e.text, tokens) })
      }
      return out
    },
    // One row per peer and conversation, newest first (the caller merges the rows of one conversation name where it must).
    summary(phone, opt = null) {
      const convOf = opt?.convOf ?? (e => e.conv)
      const rows = new Map()
      for (const e of byPhone.get(phone) ?? []) {
        const c = convOf(e)
        rows.set(e.peer + '\n' + (c ?? ''), { peer: e.peer, ...(c ? { conv: c } : {}), last_text: e.text.slice(0, 200), last_dir: e.dir, last_at: e.at })
      }
      return [...rows.values()].sort((a, b) => b.last_at - a.last_at)
    },
    sweep() { if (prune() > 0) try { rewrite() } catch { /* next time */ } },
    validPeer: p => typeof p === 'string' && p.length > 0 && p.length <= MAX_PEER_LEN,
  }
}

// ---- the page ---------------------------------------------------------------------------------

// Served on the tailnet listener as GET /chat. The client code must not contain backticks or
// dollar-brace sequences (it lives in a String.raw template).
const PAGE = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" content="#0a6cff">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="Mesh chat">
<link rel="manifest" href="/chat/manifest.webmanifest">
<link rel="icon" href="/chat/icon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/chat/icon-192.png">
<title>Mesh chat</title>
<style>
:root{--bg:#f2f2f7;--panel:#fff;--text:#1c1c1e;--muted:#6e6e73;--line:rgba(60,60,67,.18);--accent:#0a6cff;--accent-bg:#0a6cff;--accent-text:#fff;--in:rgba(118,118,128,.12);--ok:#1f9d55;--warn:#c27c0e;--bad:#d1342b;--card:#fff;--fill:rgba(118,118,128,.12);--hairline:rgba(60,60,67,.18);--line-strong:rgba(60,60,67,.3);--amber:#9a5b00;--amber-bg:#fff1d6;--amber-edge:#f0a21a;--accent-soft:#e5efff;--r-card:16px;--r-ctl:12px;--shadow:0 1px 2px rgba(0,0,0,.08),0 0 0 .5px rgba(0,0,0,.04);--t0-bg:#e9e4ff;--t0-fg:#5b43c9;--t1-bg:#dcebff;--t1-fg:#0a58d1;--t2-bg:#d9f3ec;--t2-fg:#0c7a62;--t3-bg:#ffe8d6;--t3-fg:#b4540a;--t4-bg:#ececf0;--t4-fg:#5a5a60;--ok-bg:#dff5e7;--bad-bg:#fdecea;--code-bg:#1c1c1e;--code-text:#e5e5ea;--code-muted:#98989f}
@media (prefers-color-scheme:dark){:root{--bg:#000;--panel:#1c1c1e;--text:#f2f2f7;--muted:#98989f;--line:rgba(84,84,88,.5);--accent:#3d8bff;--accent-text:#fff;--in:rgba(118,118,128,.24);--ok:#34c76b;--warn:#e0a23a;--bad:#ff6259;--card:#1c1c1e;--fill:rgba(118,118,128,.24);--hairline:rgba(84,84,88,.5);--line-strong:rgba(84,84,88,.8);--amber:#f0b44a;--amber-bg:#4a3510;--amber-edge:#f0a21a;--accent-soft:#14305a;--r-card:16px;--r-ctl:12px;--shadow:none;--t0-bg:#2b2350;--t0-fg:#c9bfff;--t1-bg:#1d3358;--t1-fg:#cfe0ff;--t2-bg:#16402a;--t2-fg:#c8f0d6;--t3-bg:#4a2f1a;--t3-fg:#ffd6b0;--t4-bg:#2c2c2e;--t4-fg:#d1d1d6;--ok-bg:#123d22;--bad-bg:#4a1a18;--code-bg:#2c2c2e;--code-text:#e5e5ea;--code-muted:#98989f}}
*{box-sizing:border-box}
html,body{margin:0;height:100%;background:var(--bg);color:var(--text);font:16px/1.4 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;-webkit-text-size-adjust:100%}
body{display:flex;flex-direction:column;height:100dvh}
header{display:flex;align-items:center;gap:8px;padding:10px 16px;padding-top:max(10px,env(safe-area-inset-top));background:var(--panel);border-bottom:1px solid var(--line);min-height:52px}
header h1{flex:1;margin:0;font-size:17px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
header small{display:block;font-weight:400;font-size:12px;color:var(--muted)}
.routelbl{font-size:12px;color:var(--muted);text-align:center;margin:8px 16px 4px}
button{font:inherit;color:inherit}
#back{border:0;background:none;color:var(--accent);font-size:28px;line-height:1;padding:4px 0;margin-left:-6px;width:44px;min-width:44px;min-height:44px}
#conn{width:10px;height:10px;border-radius:50%;background:var(--muted);flex:none}
#conn.ok{background:var(--ok)}#conn.bad{background:var(--bad)}
main{flex:1;overflow-y:auto;-webkit-overflow-scrolling:touch;overscroll-behavior-y:contain;padding:0 0 12px}
#filter{flex:none;margin:8px 16px}
#filter[hidden]{display:none}
#searchq[hidden]{display:none}
#ptr{height:0;overflow:hidden;text-align:center;color:var(--muted);font-size:13px;line-height:40px;transition:height .2s}
#ptr.pull{transition:none}
.banner{margin:12px 16px;padding:10px 12px;border-radius:10px;background:var(--panel);border:1px solid var(--line);color:var(--muted);font-size:14px}
.banner.bad{color:var(--bad);border-color:var(--bad)}
.banner.offl{color:var(--muted);border-style:dashed}
h2{margin:16px 16px 6px;font-size:13px;font-weight:600;text-transform:uppercase;letter-spacing:.04em;color:var(--muted)}
.row{-webkit-touch-callout:none;-webkit-user-select:none;user-select:none;display:flex;align-items:center;gap:12px;width:100%;padding:12px 16px;border:0;border-bottom:1px solid var(--line);background:var(--panel);text-align:left;min-height:56px}
.row:active{background:var(--in)}
.row.off{opacity:.6}
.dot{width:10px;height:10px;border-radius:50%;background:var(--muted);flex:none}
.dot.on{background:var(--ok)}
.rowmain{flex:1;min-width:0}
button.rowmain{border:0;background:none;text-align:left;padding:0;color:inherit}
.name{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sub{color:var(--muted);font-size:14px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.signrow{margin:-14px 16px 24px;text-align:center}
.signout{border:0;background:none;color:var(--accent);font-size:13px;min-height:44px;padding:0 16px}
.ver{margin:18px 16px 24px;padding:8px;text-align:center;color:var(--muted);font-size:11px;opacity:.7;cursor:pointer;-webkit-user-select:none;user-select:none}
.stopbtn{border:1px solid var(--bad);border-radius:10px;background:none;color:var(--bad);font-weight:600;padding:6px 12px;min-height:40px;flex:none}
.stopbtn.arm{background:var(--bad);color:#fff}
.startbtn{display:block;margin:12px 16px;width:calc(100% - 32px);border:0;border-radius:14px;background:var(--accent-bg);color:var(--accent-text);font-weight:600;font-size:17px;padding:12px;min-height:48px}
.startbtn:disabled{opacity:.5}
.field{display:block;box-sizing:border-box;width:calc(100% - 32px);margin:8px 16px 0;font:inherit;font-size:16px;color:var(--text);background:var(--bg);border:1px solid var(--line);border-radius:12px;padding:10px 12px}
textarea.field{min-height:120px;resize:vertical}
/* WebKit draws its own menu button 21 px high whatever the CSS says: drop it and draw the arrow */
select.field{-webkit-appearance:none;appearance:none;min-height:44px;padding-right:34px;background-image:url("data:image/svg+xml,%3Csvg xmlns='http%3A//www.w3.org/2000/svg' width='14' height='9' fill='none' stroke='%238e8e93' stroke-width='2'%3E%3Cpath d='m2 2 5 5 5-5'/%3E%3C/svg%3E");background-repeat:no-repeat;background-position:right 12px center}
.badge{background:var(--accent-bg);color:var(--accent-text);border-radius:999px;font-size:13px;font-weight:600;padding:1px 8px;flex:none}
.msgs{display:flex;flex-direction:column;gap:6px;padding:12px 16px}
.bubble{max-width:85%;padding:8px 12px;border-radius:16px;background:var(--in);align-self:flex-start;white-space:pre-wrap;overflow-wrap:anywhere}
.bubble.out{align-self:flex-end;background:var(--accent-bg);color:var(--accent-text)}
.bubble .quote{display:block;margin-bottom:4px;padding-left:8px;border-left:3px solid currentColor;opacity:.7;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.meta{font-size:12px;color:var(--muted);margin:-2px 6px 4px}
.meta.out{align-self:flex-end}
.meta .bad{color:var(--bad)}.meta .ok{color:var(--ok)}
.meta .outbtn{border:0;background:none;color:var(--bad);font:inherit;padding:6px 8px;min-height:32px;text-decoration:underline}
.bubble.pend{opacity:.7}
form{display:flex;flex-wrap:wrap;gap:8px;align-items:flex-end;padding:8px 16px;padding-bottom:max(8px,env(safe-area-inset-bottom));background:var(--panel);border-top:1px solid var(--line)}
form[hidden],#back[hidden],#staged[hidden],#newstaged[hidden]{display:none}
#newstaged{margin:8px 16px 0}
.newatt{display:flex;gap:8px;margin:8px 16px 0}
.newatt button{flex:1;min-height:44px;border:1px solid var(--line);border-radius:12px;background:var(--in);color:var(--text);font:inherit;font-size:15px}
.newatt button:disabled{opacity:.5}
#staged,#newstaged{flex-basis:100%;display:flex;flex-wrap:wrap;align-items:center;gap:6px;font-size:14px;color:var(--muted)}
:is(#staged,#newstaged) .chip{display:flex;align-items:center;gap:4px;max-width:100%;padding:2px 4px 2px 10px;border:1px solid var(--line);border-radius:16px;background:var(--in);color:var(--text)}
:is(#staged,#newstaged) .chip.err{border-color:var(--bad)}
:is(#staged,#newstaged) .chip .nm{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
:is(#staged,#newstaged) .chip .st{font-size:12px;color:var(--muted);white-space:nowrap}
:is(#staged,#newstaged) .chip.err .st{color:var(--bad);white-space:normal}
:is(#staged,#newstaged) .chip button{border:0;background:none;color:var(--bad);font-size:18px;min-width:32px;min-height:32px}
:is(#staged,#newstaged) .chip button.retry{color:var(--accent);font-size:13px}
:is(#staged,#newstaged) .total{flex-basis:100%;font-size:12px}
#atstrip{flex-basis:100%;display:flex;gap:6px;overflow-x:auto;white-space:nowrap}
#atstrip[hidden]{display:none}
#quick{flex-basis:100%;display:flex;gap:6px;overflow-x:auto;white-space:nowrap}
#quick.off{opacity:.35}
#quick button{border:1px solid var(--line);border-radius:16px;padding:4px 12px;min-height:36px;font-size:13px;background:var(--in);color:var(--text);flex:none}
#atstrip .atitem{border:1px solid var(--line);border-radius:16px;padding:4px 12px;min-height:36px;font-size:14px;background:var(--in);color:var(--text);flex:none;white-space:nowrap}
.tool-btn{border:0;background:none;font-size:22px;min-width:40px;min-height:40px;padding:0;line-height:1}
.tool-btn:disabled{opacity:.4}
.act{margin:0 16px;padding:2px 0;font-size:14px;color:var(--muted);overflow-wrap:anywhere}
.act.tool{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.act.tool b{color:var(--text);font-weight:600}
.act.asst{color:var(--text);white-space:pre-wrap;padding:6px 0}
.act.user{color:var(--text);white-space:pre-wrap;padding:6px 10px;border-left:3px solid var(--accent);background:var(--panel);border-radius:4px}
.act.err{color:var(--bad)}
.act.notice{display:block;width:100%;text-align:left;border:0;background:none;color:var(--muted);font-size:12.5px;padding:3px 0;min-height:24px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.act.notice .ndot{font-style:normal;font-size:8px;vertical-align:middle;margin-right:2px}
.act.noticebody{margin-bottom:4px}
.act.fold{display:block;width:100%;text-align:left;border:0;background:none;color:var(--muted);font-size:13px;padding:4px 0;min-height:28px}
.foldbody{border-left:2px solid var(--line);padding-left:8px;margin-bottom:4px}
.md{white-space:normal;overflow-wrap:anywhere}
.md .md-p{margin:0 0 6px}.md .md-p:last-child{margin-bottom:0}
.md .md-h{font-weight:700;margin:8px 0 4px}
.md .md-l{margin:0 0 6px;padding-left:22px}
.md .md-task{list-style:none;margin-left:-18px}
.md .md-q{margin:4px 0 6px;padding-left:10px;border-left:3px solid var(--line);opacity:.75}
.md .md-hr{border:0;border-top:1px solid var(--line);margin:10px 0}
.md code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.9em;background:var(--in);border-radius:4px;padding:0 3px}
.md .md-pre{margin:4px 0 6px;padding:8px;background:var(--in);border-radius:8px;overflow-x:auto;white-space:pre;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px}
.md .md-pre code{background:none;padding:0}
.md .md-code{margin:4px 0 6px}
.md .md-code .md-pre{margin:0}
.md .md-tblw{max-width:100%;overflow-x:auto;margin:4px 0 6px;-webkit-overflow-scrolling:touch}
/* as wide as its text (the wrapper scrolls), a long cell wraps at 200 px: else the text column is squeezed into tall rows */
.md .md-tbl{width:max-content;border-collapse:collapse;font-size:13px;overflow-wrap:normal}
.md .md-tbl th,.md .md-tbl td{border:1px solid var(--line);padding:5px 8px;text-align:left;vertical-align:top;min-width:48px;max-width:200px;white-space:normal}
.md .md-tbl th{font-weight:700;background:var(--in)}
.md .md-tbl th.al-c,.md .md-tbl td.al-c{text-align:center}
.md .md-tbl th.al-r,.md .md-tbl td.al-r{text-align:right}
.md .md-tbl th.al-l,.md .md-tbl td.al-l{text-align:left}
.md .md-copy{display:block;margin:0 0 4px auto;min-width:56px;min-height:32px;padding:0 12px;border:1px solid var(--line);border-radius:8px;background:var(--panel);color:var(--text);font-size:13px}
.md .md-copy:active{background:var(--in)}
.md .mmd-msg{color:var(--code-muted);font-size:12px;padding:6px 12px 0}
.md .md-code .mmd-src{display:block;margin:6px 0 0 auto;height:32px;padding:0 10px;border:0;border-radius:8px;background:transparent;color:var(--code-muted);font-size:12px;font-weight:500;position:relative}
.mmd-src::after,.mmd-draw::after{content:"";position:absolute;left:0;right:0;top:-6px;bottom:-6px}
.md .md-code.mmd-ok,.md .md-code.mmd-off{display:flex;flex-wrap:wrap;justify-content:flex-end}
.md .mmd-ok .md-copy,.md .mmd-ok .mmd-src,.md .mmd-off .md-copy{margin:6px 0}
.md .mmd-ok .md-copy,.md .mmd-off .md-copy{order:1}
.mmd-ok .mmd-pic,.mmd-ok .md-pre,.mmd-off .md-pre{order:2;flex:0 0 100%;min-width:0}
.md .md-code .mmd-draw{margin:6px 0;height:32px;padding:0 10px;border:1px solid var(--code-muted);border-radius:8px;background:transparent;color:var(--code-text);font-size:12px;font-weight:500;position:relative}
.mmd-pic{display:block;width:100%;margin:0;padding:8px;border:0;background:var(--card);cursor:zoom-in}
.mmd-pic img{display:block;max-width:100%;height:auto;max-height:70vh;object-fit:contain;margin:0 auto}
.md .mmd-ok:not(.mmd-code) .md-pre,.mmd-ok.mmd-code .mmd-pic{display:none}
/* a shown diagram in the light theme: the bar above the white picture takes the page's colours (the code colours are dark) */
@media (prefers-color-scheme:light){.md .md-code.mmd-ok:not(.mmd-code){background:var(--card)}
.md .mmd-ok:not(.mmd-code) .md-copy,.md .mmd-ok:not(.mmd-code) .mmd-src{color:var(--muted)}}
.mmd-frame{position:fixed;left:-10000px;top:0;width:640px;height:600px;border:0;visibility:hidden}
.mmdbox{position:fixed;inset:0;z-index:60;background:var(--card);overflow:hidden;touch-action:none;overscroll-behavior:contain}
.mmdbox img{position:absolute;left:0;top:0;max-width:none;user-select:none;-webkit-user-select:none;-webkit-user-drag:none;-webkit-touch-callout:none}
.mmdbox button{position:absolute;right:max(10px,env(safe-area-inset-right));top:max(10px,env(safe-area-inset-top));min-width:64px;min-height:44px;border:1px solid var(--line);border-radius:12px;background:var(--panel);color:var(--text);font-size:15px}
.copyta{position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;font-size:16px;border:0;padding:0}
.md a{color:var(--accent)}
.md .md-img{display:block;width:100%;max-width:100%;height:auto;border-radius:8px;margin:6px 0}
.md .md-imgalt{color:var(--muted);font-style:italic}
.imgbox{position:fixed;inset:0;z-index:60;background:rgba(0,0,0,.92);display:flex;align-items:center;justify-content:center;padding:8px}
.imgbox img{max-width:100%;max-height:100%;object-fit:contain}
.filebox{position:fixed;inset:0;z-index:60;display:flex;flex-direction:column;background:var(--bg);color:var(--text)}
.filebox .fhead{display:flex;align-items:center;gap:8px;padding:8px 12px;padding-top:max(8px,env(safe-area-inset-top));background:var(--panel);border-bottom:1px solid var(--line)}
.filebox .fhead b{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.filebox button[data-f]{min-height:44px;padding:0 12px;border:1px solid var(--line);border-radius:10px;background:var(--panel);color:var(--accent)}
.filebox .fbody{flex:1;overflow:auto;overscroll-behavior:contain;padding:12px 16px;padding-bottom:max(12px,env(safe-area-inset-bottom))}
.filebox pre.ftext{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font:13px/1.45 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
#toast{z-index:70}
.chip{font-size:12px;font-weight:600;border-radius:999px;padding:0 7px;margin-left:6px;vertical-align:1px;background:var(--in);color:var(--muted)}
.chip.busy{background:var(--warn);color:#fff}
.working{margin:6px 16px;color:var(--muted);font-size:14px}
.loadold{display:block;margin:8px auto;padding:8px 16px;border-radius:16px;border:1px solid var(--line);background:var(--panel);color:var(--muted);font-size:14px}
.working i{display:inline-block;width:6px;height:6px;margin-right:3px;border-radius:50%;background:var(--accent);animation:blink 1.2s infinite both}
.working i:nth-child(2){animation-delay:.2s}.working i:nth-child(3){animation-delay:.4s}
@keyframes blink{0%,80%,100%{opacity:.2}40%{opacity:1}}
.agentsbar{display:block;width:calc(100% - 32px);margin:8px 16px 0;padding:8px 12px;border:1px solid var(--line);border-radius:10px;background:var(--panel);text-align:left;font-size:14px;color:var(--text)}
.agentsbar b{color:var(--accent)}
.agentsbar{position:relative}
.agentsbar::after{content:"";position:absolute;left:0;right:0;top:-4px;bottom:-4px}
.acard{align-items:flex-start;flex-direction:column;gap:2px}
.acard .sub.wrap{white-space:normal;overflow-wrap:anywhere}
.acard.arow{flex-direction:row;flex-wrap:wrap;align-items:center;gap:2px 6px;min-height:44px;padding:8px 12px}
.arow .name{flex:0 1 auto;min-width:0;max-width:100%}
.arow .chip{margin-left:0}
.arow .sub.el{flex:1 1 auto;min-width:0;text-align:right}
.arow .sub.mono{flex:1 0 100%;min-width:0}
.atree{margin-left:14px;border-left:2px solid var(--line);min-width:0}
.adone{display:block;width:100%;margin:0;padding:8px 12px;border:0;border-bottom:1px solid var(--line);background:var(--panel);text-align:left;font-size:14px;color:var(--muted);min-height:40px}
.adonebody[hidden]{display:none}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.5px}
.chip.st-running{background:var(--accent-bg);color:#fff}.chip.st-done{background:var(--ok);color:#fff}.chip.st-failed{background:var(--bad);color:#fff}
#bell{border:0;background:none;font-size:20px;min-width:36px;min-height:36px;padding:0;line-height:1}
#bell[hidden]{display:none}
#scope,#mute,#stopturn,#namebtn,#repobtn,#exportbtn,#mcfgbtn{border:1px solid var(--line);border-radius:10px;background:none;color:var(--accent);font-size:12px;min-height:28px;padding:0 8px}
#scope[hidden],#mute[hidden],#stopturn[hidden],#repobtn[hidden],#exportbtn[hidden],#namebtn[hidden],#mcfgbtn[hidden],#mcfgpanel[hidden]{display:none}
#mcfgbtn.ro{color:var(--muted)}
#mcfgpanel{border-bottom:1px solid var(--line);padding-bottom:10px}
#mcfgpanel .hint{margin:8px 16px 0;font-size:12px;color:var(--muted)}
#mute.on{border-color:var(--warn);color:var(--warn)}
#stopturn.arm{border-color:var(--bad);background:var(--bad);color:#fff}
#stopturn.dis{opacity:.5;color:var(--muted)}
.thumb{display:block;max-width:100%;max-height:260px;border-radius:10px;margin-top:4px}
.thumb.ph{padding:20px 40px;background:var(--in);color:var(--muted);font-size:13px}
.filebtn{display:block;margin-top:4px;padding:6px 10px;border:1px solid currentColor;border-radius:10px;background:none;font-size:14px;text-align:left;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
textarea{flex:1;font:inherit;font-size:16px;color:var(--text);background:var(--bg);border:1px solid var(--line);border-radius:18px;padding:8px 14px;max-height:30vh;resize:none;min-height:40px}
#send{border:0;border-radius:18px;background:var(--accent-bg);color:var(--accent-text);font-weight:600;padding:0 16px;min-height:40px}
#send:disabled{opacity:.5}
#toast{position:fixed;left:16px;right:16px;bottom:calc(70px + env(safe-area-inset-bottom));padding:10px 14px;border-radius:10px;background:var(--text);color:var(--bg);font-size:14px;opacity:0;pointer-events:none;transition:opacity .2s}
#toast.show{opacity:.95}
#toast.act{pointer-events:auto}
#jump{position:fixed;right:16px;bottom:calc(76px + env(safe-area-inset-bottom));width:44px;height:44px;padding:0;border-radius:50%;border:1px solid var(--line);background:var(--panel);color:var(--text);font-size:22px;line-height:1;box-shadow:0 2px 8px rgba(0,0,0,.28)}
#jump[hidden],#jumpn[hidden]{display:none}
#jumpn{position:absolute;top:-6px;right:-6px;min-width:20px;height:20px;padding:0 5px;border-radius:10px;background:var(--accent-bg);color:var(--accent-text);font-size:12px;font-style:normal;font-weight:600;line-height:20px}
:root{--warn-bg:#fdebc8;--warn-fg:#5c3a00;--k0-bg:#dbe8ff;--k0-fg:#0b3a8c;--k0-dot:#2f6fe4;--k1-bg:#d6f2e0;--k1-fg:#0d4a26;--k1-dot:#1f9d55;--k2-bg:#fdebc8;--k2-fg:#5c3a00;--k2-dot:#c27c0e;--k3-bg:#e8e0fb;--k3-fg:#3f2a8c;--k3-dot:#7a5ae0;--k4-bg:#fbdde5;--k4-fg:#7a1632;--k4-dot:#d6416b;--k5-bg:#d3f0f0;--k5-fg:#07494b;--k5-dot:#14a3a6}
@media (prefers-color-scheme:dark){:root{--warn-bg:#4a3510;--warn-fg:#fbe3b0;--k0-bg:#1d3358;--k0-fg:#cfe0ff;--k0-dot:#6ea0ff;--k1-bg:#16402a;--k1-fg:#c8f0d6;--k1-dot:#4ccf85;--k2-bg:#4a3510;--k2-fg:#fbe3b0;--k2-dot:#f0b44a;--k3-bg:#33294f;--k3-fg:#ddd3fb;--k3-dot:#a58cff;--k4-bg:#4d1f2d;--k4-fg:#ffd3de;--k4-dot:#ff7f9f;--k5-bg:#12403f;--k5-fg:#c4eeee;--k5-dot:#4fd1d3}}
.chip.lim{background:var(--warn-bg);color:var(--warn-fg)}
.chip.need{background:var(--warn-bg);color:var(--warn-fg)}
.balline{margin:6px 16px 0;font-size:13px;line-height:20px;color:var(--text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.balline.warn{color:var(--warn)}.balline.bad{color:var(--bad);font-weight:600}.balline.stale{color:var(--muted)}
.meta.lim{color:var(--warn-fg)}
#agentchips{flex-basis:100%;display:flex;flex-direction:column;overflow:hidden;min-width:0}
#agentchips[hidden],#ctxmeter[hidden],#taskchips[hidden]{display:none}
#taskchips{flex-basis:100%;display:flex;flex-direction:column;overflow-y:auto;min-width:0}
#dock{flex-basis:100%;min-width:0}
#dockbar.warn{border-color:var(--bad)}
#dock[hidden],#dockbody[hidden]{display:none}
#dockbar{display:flex;align-items:center;gap:6px;width:100%;min-width:0;min-height:36px;padding:0 6px;border:1px solid var(--line);border-radius:8px;background:var(--panel);color:var(--text);font-size:13px;text-align:left}
.dkchev{flex:none;width:12px;color:var(--muted);font-size:12px;line-height:1}
#docksum{flex:0 1 auto;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#dockind{flex:none;display:flex;align-items:center;gap:8px}
#dockind:empty{display:none}
#dockbody{display:flex;flex-direction:column;gap:4px;min-width:0;min-height:0;max-height:35vh;max-height:35dvh;overflow-y:auto;overscroll-behavior:contain;-webkit-overflow-scrolling:touch}
.tkwrap{border:1px solid var(--line);border-radius:8px;background:var(--panel);min-width:0}
.tkbar{display:flex;align-items:center;min-height:24px}
.tkbar .tkname{font-size:11px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;color:var(--muted)}
.tkdiv{border-top:1px solid var(--line);min-width:0}
.tkbar+.tkdiv{border-top:0}
.tkhead{display:flex;flex-wrap:wrap;align-items:center;gap:0 6px;width:100%;min-width:0;min-height:26px;padding:2px 6px;border:0;background:none;color:var(--text);font-size:13px;line-height:18px;text-align:left}
.tkname{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600}
.tknum{flex:none;color:var(--muted);font-variant-numeric:tabular-nums;font-size:12px}
.tkago{flex:none;color:var(--muted);font-size:12px}
.tkstale{flex:none;color:var(--warn);font-size:12px}
.tkchev{flex:none;width:10px;color:var(--muted);font-size:10px}
.tkscope{padding:0 6px 2px 22px;color:var(--muted);font-size:12px;overflow-wrap:anywhere}
.tkbody{display:flex;flex-direction:column;gap:1px;padding:0 6px 4px 22px;min-width:0}
.tkitem{display:flex;align-items:flex-start;gap:6px;min-width:0;font-size:12.5px;line-height:17px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tktitle{flex:1 1 auto;min-width:0;overflow-wrap:anywhere;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tkitem.full,.tkitem.full .tktitle{white-space:normal;overflow:visible;text-overflow:clip}
.towner{flex:none;max-width:38%;color:var(--muted);font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tk{flex:none;width:13px;text-align:center;font-weight:700}
.tk.todo{color:var(--muted)}.tk.doing{color:var(--accent)}.tk.blocked{color:var(--bad)}
.sincemark{display:flex;align-items:center;gap:8px;margin:10px 0 4px;color:var(--accent);font-size:12px}.sincemark::before,.sincemark::after{content:"";flex:1;border-top:1px solid currentColor;opacity:.5}
.tkdiv.stale .tkname,.tkdiv.stale .tkago,.tkdiv.stale .tkstale{color:var(--warn)}
.atr{display:flex;align-items:center;gap:6px;flex:none;width:100%;min-width:0;height:24px;padding:0 6px 0 4px;border:0;border-radius:6px;background:none;color:var(--text);font-size:13px;line-height:24px;text-align:left}
.atr i{flex:none;width:8px;height:8px;border-radius:50%;background:var(--muted)}
.atr b{flex:none;max-width:55%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600}
.atr .adesc{flex:1 1 0;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--muted);font-size:12px}
.atr .abr{flex:none;color:var(--muted);margin-right:-2px}
.atr.d1{padding-left:18px}.atr.d2{padding-left:32px}.atr.d3{padding-left:46px}.atr.d4{padding-left:60px}
.atr.more{color:var(--accent);font-weight:600}
.atr.k0 i{background:var(--k0-dot)}.atr.k1 i{background:var(--k1-dot)}.atr.k2 i{background:var(--k2-dot)}.atr.k3 i{background:var(--k3-dot)}.atr.k4 i{background:var(--k4-dot)}.atr.k5 i{background:var(--k5-dot)}
#ctxmeter{flex-basis:100%;min-width:0;display:flex;align-items:center;gap:8px;margin-bottom:4px}
#ctxtxt{flex:none;width:40px;text-align:right;font-size:11px;line-height:12px;color:var(--muted);font-variant-numeric:tabular-nums}
#ctxline{position:relative;flex:1 1 0;min-width:0;height:3px;border-radius:2px;background:var(--in)}
#ctxfill{display:block;height:100%;width:0;border-radius:2px;background:var(--accent)}
#ctxtick{position:absolute;top:-3px;width:2px;height:9px;margin-left:-1px;background:var(--muted)}
#ctxmeter.warn #ctxfill{background:var(--warn)}#ctxmeter.bad #ctxfill{background:var(--bad)}
.achip{position:relative;display:inline-flex;align-items:center;gap:6px;min-width:0;max-width:100%;min-height:28px;padding:0 10px;border:0;border-radius:14px;font-size:13px;line-height:28px;text-align:left}
.achip::after{content:"";position:absolute;left:-3px;right:-3px;top:-4px;bottom:-4px}
.achip i{flex:none;width:8px;height:8px;border-radius:50%}
.achip span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.achip.k0{background:var(--k0-bg);color:var(--k0-fg)}.achip.k0 i{background:var(--k0-dot)}
.achip.k1{background:var(--k1-bg);color:var(--k1-fg)}.achip.k1 i{background:var(--k1-dot)}
.achip.k2{background:var(--k2-bg);color:var(--k2-fg)}.achip.k2 i{background:var(--k2-dot)}
.achip.k3{background:var(--k3-bg);color:var(--k3-fg)}.achip.k3 i{background:var(--k3-dot)}
.achip.k4{background:var(--k4-bg);color:var(--k4-fg)}.achip.k4 i{background:var(--k4-dot)}
.achip.k5{background:var(--k5-bg);color:var(--k5-fg)}.achip.k5 i{background:var(--k5-dot)}
html,body{max-width:100vw;overflow-x:hidden}
main{min-width:0;overflow-x:hidden}
.msgs>*,.bubble{min-width:0}
.act,.md,.foldbody,.agentsbar,.acard{min-width:0;max-width:100%}
.arow,.atree,.adone,.adonebody{min-width:0;max-width:100%}
.act.fold{width:calc(100% - 32px)}
.act.notice{width:calc(100% - 32px)}
.act,.bubble,.md,.md-p,.md-h,.md li,.md a{overflow-wrap:anywhere}
.md .md-pre{max-width:100%;overflow-x:auto;overflow-wrap:normal}
.md .md-tbl{overflow-wrap:normal}
.dgcard{min-width:0;max-width:100%;padding:12px;background:var(--panel);border:1px solid var(--line);border-radius:12px;overflow-wrap:anywhere}
.dghead{font-weight:600}
.dgsub{color:var(--muted);font-size:13px}
.dgtools{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin:8px 0 4px}
.dgtools button{min-height:44px;padding:0 12px;border:1px solid var(--line);border-radius:10px;background:var(--bg);color:var(--text);font-size:14px}
.dgtools button.on{background:var(--accent-bg);border-color:var(--accent-bg);color:var(--accent-text)}
.dglbl{color:var(--muted);font-size:13px;margin-left:4px}
.dggrp{margin:10px 0 2px;font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:.04em;color:var(--muted)}
.dgrow{display:flex;align-items:flex-start;gap:10px;width:100%;min-width:0;min-height:44px;padding:10px 0;border:0;border-top:1px solid var(--line);background:none;color:var(--text);text-align:left}
.dgbox{flex:none;width:24px;height:24px;border:2px solid var(--muted);border-radius:6px;text-align:center;line-height:20px;font-weight:700}
.dgrow.on .dgbox{background:var(--accent-bg);border-color:var(--accent-bg);color:var(--accent-text)}
.dgmain{flex:1;min-width:0}
.dgt{display:block;overflow-wrap:anywhere}
.dgx{display:block;margin-top:2px;font-size:12.5px;color:var(--muted);overflow-wrap:anywhere}
.dgm{display:flex;flex-wrap:wrap;align-items:center;gap:4px 6px;margin-top:4px;font-size:12.5px;color:var(--muted)}
.dgb{border:1px solid var(--line);border-radius:999px;padding:0 7px;font-size:12px;font-weight:600;background:var(--in);color:var(--text);max-width:100%;overflow-wrap:anywhere}
.dgb.sev-high{background:var(--panel);border-color:var(--bad);color:var(--bad)}
.dgb.sev-med{background:var(--warn-bg);border-color:var(--warn-bg);color:var(--warn-fg)}
textarea.dgnote{display:block;flex:none;width:100%;min-height:72px;max-height:none;margin:10px 0 0;border-radius:12px;resize:vertical}
.dgact{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}
.dgact .startbtn{flex:1 1 140px;width:auto;margin:0;font-size:15px}
.dgact .startbtn.alt{background:var(--in);color:var(--text)}
.dgmsg{margin-top:8px;font-size:14px;font-weight:600}
.dgmsg.bad{color:var(--bad)}
.askc{margin:8px 16px;padding:10px 12px;border:1px solid var(--line);border-radius:12px;background:var(--panel);overflow-wrap:anywhere}
.askc.blk{border-color:var(--bad)}
.askc.focus{border-color:var(--accent);box-shadow:0 0 0 2px var(--accent)}
.askc.off{opacity:.55}
.inask{padding:4px 0 8px}
.askh{display:flex;flex-wrap:wrap;align-items:center;gap:4px 6px}
.askh .achip{max-width:100%}
.askq{margin-top:8px;font-weight:600;white-space:pre-wrap}
.askctx{margin-top:4px;color:var(--muted);font-size:14px;white-space:pre-wrap}
.askans{margin-top:8px}
.askopts{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}
.askopts .startbtn{flex:1 1 140px;width:auto;margin:0;font-size:15px}
.askopts .todosend{flex:1 1 100%;width:auto;margin:0;font-size:15px}
.askopts.abc{counter-reset:abc}
.askopts.abc .startbtn{counter-increment:abc}
.askopts.abc .startbtn::before{content:counter(abc,upper-alpha) ". ";font-weight:800;opacity:.85}
.askc .field{width:100%;margin:8px 0 0}
.askc .askh .achip{font-size:12px;min-height:24px;line-height:24px;opacity:.75}
.todohint{display:block;margin:10px 2px 0;font-size:12px;color:var(--muted)}
.askopts>.todohint{flex-basis:100%;margin:0 2px}
.todosum{margin:10px 16px 0;font-size:14px;color:var(--muted)}
.todohead{position:relative;display:block;width:100%;min-height:44px;margin:0;padding:0 28px 0 0;border:0;background:none;color:inherit;font:inherit;text-align:left;cursor:pointer}
.todohead[aria-expanded="true"]{position:sticky;top:0;z-index:2;width:calc(100% + 32px);margin:-14px -16px 0;padding:14px 44px 10px 16px;background:var(--card);border-bottom:1px solid var(--line);border-radius:var(--r-card) var(--r-card) 0 0}
.todocaret{width:20px;height:20px;flex:none;color:var(--muted);pointer-events:none}
.todohead .todocaret{position:absolute;right:0;top:50%;margin-top:-10px}
.todohead[aria-expanded="true"] .todocaret{right:16px}
[aria-expanded="true"]>.todocaret{transform:rotate(180deg)}
@media (prefers-reduced-motion:no-preference){.todocaret{transition:transform .2s}}
.todopeek{display:block;margin-top:2px;line-height:18px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;font-size:13px;color:var(--muted)}
.todopeek:empty,.todohead[aria-expanded="true"] .todopeek{display:none}
.todoc.shut{position:relative;margin-bottom:14px;padding-top:12px;padding-bottom:11px}
.todoc.shut::after{content:"";position:absolute;left:10px;right:10px;top:100%;height:5px;border:1px solid var(--line);border-top:0;border-radius:0 0 12px 12px;background:var(--card);pointer-events:none}
/* the folded answer message: the negative margins make the whole bubble the 44 px tap target */
.answerline{display:flex;align-items:center;box-sizing:border-box;width:calc(100% + 28px);min-height:44px;margin:-9px -14px;padding:0 14px;border:0;background:none;color:inherit;font:inherit;font-size:15px;text-align:left;white-space:nowrap;cursor:pointer}
.answerline .answert{overflow:hidden;text-overflow:ellipsis}
.answerline .answern{flex:none}
.answerline .todocaret{margin-left:6px;color:inherit}
.answerfull{margin-top:13px}
.answerline[aria-expanded="false"]+.answerfull{display:none}
.answercopy{display:block;min-height:44px;margin:4px 0 -9px auto;padding:0 4px;border:0;background:none;color:inherit;font:inherit;text-decoration:underline;cursor:pointer}
.todot{display:block;font-weight:600}
.todosub{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;margin-top:4px;font-size:13px;color:var(--muted)}
.todosub .achip{max-width:100%;font-weight:700}
.todoq{margin-top:12px;border-top:1px solid var(--line)}
/* the header's own line already separates a first question from it */
.todoc .askh:empty+.todoq{margin-top:0;border-top:0}
.todoq .askopts .startbtn{min-width:0;flex-wrap:wrap;gap:4px 8px;overflow-wrap:anywhere}
.todoq .askopts .startbtn[aria-pressed="true"]{background:var(--accent-bg);border-color:var(--accent-bg);color:var(--accent-text)}
.todoq .askopts .rectag{background:var(--accent-soft);color:var(--accent)}
.todoq .askopts.abc .startbtn[aria-pressed="true"]::before{background:var(--accent-text);color:var(--accent-bg)}
.askc .todoq textarea.field{min-height:44px;resize:none}
.todoc summary{min-height:44px;line-height:44px;color:var(--muted);cursor:pointer}
.todobar{margin-top:12px}
.todobar .startbtn{margin-top:8px}
.todoquiet{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:8px;margin-top:8px}
.todoquiet button{min-width:64px;min-height:44px;border:0;background:none;color:var(--muted);font:inherit;font-size:14px;cursor:pointer}
.asktitle{order:-1;flex:1 1 auto;min-width:0;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rectag{display:inline-block;margin-left:6px;padding:1px 6px;border-radius:999px;background:var(--accent-text);color:var(--accent);font-size:11px;font-weight:700;vertical-align:middle}
.askwhy{margin-top:4px;color:var(--muted);font-size:14px;white-space:pre-wrap}
.dgb.risk{background:var(--in);border-color:var(--line);color:var(--text)}
.dgb.risk.high{background:var(--panel);border-color:var(--bad);color:var(--bad)}
.askdec .startbtn{display:inline-block;width:auto;margin:8px 0 0;padding:8px 14px;font-size:15px}
.askdec .startbtn.alt{background:var(--in);color:var(--text)}
.askpend{margin-top:8px;color:var(--muted);font-weight:600}
.askorph{margin-top:8px;padding:8px 10px;border:1px solid var(--line);border-radius:10px;background:var(--in);color:var(--muted);font-size:14px}
.askorph .askopts{margin-top:6px}
.askorph .startbtn{justify-content:space-between;gap:8px}
.askdet{margin-top:8px}
.askdet .askchg{font-size:15px}
.askdetb{margin-top:6px;font-size:14px}
.askdetb h4{margin:8px 0 2px;font-size:14px}
.askdetb pre{margin:4px 0;padding:8px;background:var(--in);border-radius:8px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;line-height:1.4;white-space:pre-wrap;word-break:break-all}
.askans .recpt{font-weight:600}
.askauto{margin-top:6px;color:var(--muted);font-size:14px}
.askage{color:var(--muted)}
.retcard{cursor:pointer;font-weight:600}
.apvall{display:block;width:100%;margin:8px 0}
.apvsheet .apvrow{margin-top:8px}
.apvsheet .apvopt{color:var(--muted)}
.askchg{margin:0;padding:0 4px;border:0;background:none;color:var(--accent);font:inherit;font-weight:600;text-decoration:underline}
.askwarn{margin-top:8px;font-size:14px}
.askwarn .startbtn{display:inline-block;width:auto;margin:8px 8px 0 0;padding:8px 14px;font-size:15px}
.askwarn .startbtn.alt{background:var(--in);color:var(--text)}
.awayrow{align-items:flex-start}
.sub.awayex{white-space:normal;overflow:visible}
.banner.nightban{display:block;text-decoration:none;border-color:var(--amber-edge);background:var(--amber-bg);color:var(--amber);font-weight:600}
.nightc{border-color:var(--amber-edge)}
.nightgate{margin-top:6px;font-size:14px;font-weight:600}
.nightsess{margin-top:8px;display:flex;flex-direction:column;gap:4px}
.nightrow{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;font-size:13px;padding:4px 0;border-top:1px solid var(--line)}
.nightname{font-weight:600;overflow-wrap:anywhere}
.nightnote{color:var(--muted);overflow-wrap:anywhere}
.nightsheet{margin-top:8px;padding-top:8px;border-top:1px solid var(--line)}
.startbtn.danger{background:var(--bad);color:#fff}
.nightsheet .startbtn.alt{background:var(--in);color:var(--text)}
.sw{flex:none;min-width:64px;min-height:40px;border:1px solid var(--line);border-radius:999px;background:var(--in);color:var(--text);font-weight:700;padding:0 14px}
.sw.on{background:var(--accent-bg);border-color:var(--accent-bg);color:var(--accent-text)}
.sw:disabled{opacity:.5}
.intabs{display:flex;gap:8px;margin:10px 16px 2px}
.intab{flex:1 1 0;min-height:44px;border:1px solid var(--line);border-radius:12px;background:var(--in);color:var(--text);font-weight:600;font-size:15px;padding:0 12px}
.intab[aria-selected="true"]{background:var(--accent-bg);border-color:var(--accent-bg);color:var(--accent-text)}
.repc{align-items:flex-start}
.repdot{display:inline-block;flex:none;width:9px;height:9px;margin-right:7px;border-radius:50%;background:var(--accent);vertical-align:1px}
.repc .rtitle{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.repc.unread .rtitle{font-weight:800}
.repc:not(.unread) .rtitle{font-weight:500}
.repc .repprev{white-space:normal;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.repread{padding:4px 16px 16px;overflow-wrap:anywhere}
.reptitle{margin:10px 0 6px;font-size:21px;line-height:1.25;font-weight:700}
.repmeta{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;color:var(--muted);font-size:13px}
.repbody{margin-top:12px;font-size:16px;line-height:1.45}
.repread .dgact{margin-top:16px}
.repdel{color:var(--bad)}
.repask{margin-top:16px;font-weight:600}
.repchips{display:flex;flex-wrap:wrap;gap:8px;margin:8px 16px 4px}
.repchip{min-height:36px;border:1px solid var(--line);border-radius:999px;background:var(--in);color:var(--text);font-weight:600;font-size:14px;padding:0 14px}
.repchip[aria-pressed="true"]{background:var(--accent-bg);border-color:var(--accent-bg);color:var(--accent-text)}
.repsnz{display:flex;flex-wrap:wrap;gap:8px;margin:6px 16px 8px}
.repnote{margin-top:12px;color:var(--muted);font-size:13px}
.repframe{display:block;width:100%;height:70vh;min-height:60vh;margin-top:6px;border:1px solid var(--line);border-radius:8px;background:#fff}
.repomsg{margin:24px 16px;text-align:center;color:var(--muted);font-size:14px}
.repomsg.bad{color:var(--bad)}
.repohead{display:flex;align-items:center;gap:8px;margin:12px 16px 6px;min-width:0}
.repobranch{flex:1 1 auto;min-width:0;font-weight:600;font-size:14px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.repocount{flex:none;color:var(--muted);font-size:13px}
.reporefresh{flex:none;border:1px solid var(--line);border-radius:10px;background:none;color:var(--accent);font-size:13px;min-height:36px;padding:0 10px}
.reporetry{margin-top:10px;border:1px solid var(--line);border-radius:10px;background:none;color:var(--accent);font-size:14px;min-height:36px;padding:0 14px}
.reponote{margin:6px 16px;color:var(--muted);font-size:13px}
.frow{display:flex;align-items:center;gap:10px;width:100%;padding:10px 16px;border:0;border-bottom:1px solid var(--line);background:var(--panel);text-align:left;min-height:52px;color:var(--text)}
.frow:active{background:var(--in)}
.fst{flex:none;width:22px;text-align:center;font-weight:700;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.fst.M,.fst.R{color:var(--accent)}.fst.A{color:var(--ok)}.fst.D,.fst.U{color:var(--bad)}.fst.Q{color:var(--muted)}
.fmain{flex:1 1 auto;min-width:0}
.fname{display:block;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.fdir{display:block;color:var(--muted);font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.fnum{flex:none;font-size:13px;font-variant-numeric:tabular-nums;color:var(--muted)}
.fnum .fadd{color:var(--ok);font-weight:600}.fnum .fdel{color:var(--bad);font-weight:600}
pre.diff{margin:0;padding:8px 12px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;line-height:1.45;white-space:pre-wrap;word-break:break-all;background:var(--panel);color:var(--text)}
pre.diff .dadd{background:rgba(31,157,85,.16)}
pre.diff .ddel{background:rgba(209,52,43,.16)}
pre.diff .dhunk{color:var(--accent)}
pre.diff .dmeta{color:var(--muted)}
@media (prefers-color-scheme:dark){pre.diff .dadd{background:rgba(52,199,107,.2)}pre.diff .ddel{background:rgba(255,98,89,.2)}}
.fscrumbs{display:flex;gap:6px;margin:0 16px 6px;overflow-x:auto;white-space:nowrap;font-size:13px}
.fscrumb{flex:none;border:0;background:none;color:var(--accent);padding:2px 0;min-height:36px;font-size:13px}
span.fscrumb{color:var(--muted)}
.ficon{flex:none;width:18px;text-align:center;color:var(--muted)}
.frow.fhidden{opacity:.45;color:var(--muted)}
.filehead{display:flex;align-items:baseline;gap:8px;margin:12px 16px 6px;font-size:13px;color:var(--muted);min-width:0}
.fpath{flex:1 1 auto;min-width:0;overflow-wrap:anywhere}
.filewrap{overflow-x:auto;background:var(--panel)}
pre.fileview{margin:0;padding:8px 12px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;line-height:1.45;white-space:pre;color:var(--text)}
pre.fileview .ln{display:inline-block;width:4em;margin-right:10px;text-align:right;color:var(--muted);user-select:none;-webkit-user-select:none}
/* ---- refresh v1: Calm Inset ---- */
header{min-height:52px;height:auto;padding:8px 16px;padding-top:max(8px,env(safe-area-inset-top));background:var(--panel);border-bottom:.5px solid var(--hairline);gap:8px;flex-wrap:wrap}
header h1{flex:1 1 96px;min-width:0;margin:0;font-size:17px;font-weight:600;line-height:22px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
header:has(#back[hidden]) h1{font-size:28px;font-weight:700;line-height:32px;letter-spacing:-.4px}
header:has(#back[hidden]) h1 small{font-size:13px;line-height:18px;font-weight:400;color:var(--muted)}
#conn{width:8px;height:8px}
/* header hit areas: the box is 44px, a 6px transparent border leaves the visible fill at 32px (c3 phone ux) */
#bell{width:44px;height:44px;min-width:44px;min-height:44px;border:6px solid transparent;background-clip:padding-box;border-radius:50%;background-color:var(--fill);color:var(--muted);font-size:18px;line-height:1;display:grid;place-items:center;padding:0;flex:none}
#scope,#mute,#stopturn,#namebtn,#repobtn,#exportbtn,#mcfgbtn,#more{height:44px;min-height:44px;min-width:44px;padding:0 12px;border:solid transparent;border-width:6px 0;background-clip:padding-box;border-radius:999px;background-color:var(--fill);color:var(--accent);font-size:13px;font-weight:600;flex:none}
#repobtn,#exportbtn{width:44px;padding:0;border-width:6px;border-radius:50%;font-size:0;line-height:0;display:grid;place-items:center}
#repobtn::before,#exportbtn::before{content:"";display:block;width:16px;height:16px;background:currentColor;-webkit-mask:var(--ico) center/contain no-repeat;mask:var(--ico) center/contain no-repeat}
#repobtn{--ico:url("data:image/svg+xml,%3Csvg xmlns='http%3A//www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23000' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cline x1='6' y1='3' x2='6' y2='15'/%3E%3Ccircle cx='18' cy='6' r='3'/%3E%3Ccircle cx='6' cy='18' r='3'/%3E%3Cpath d='M18 9a9 9 0 0 1-9 9'/%3E%3C/svg%3E")}
#exportbtn{--ico:url("data:image/svg+xml,%3Csvg xmlns='http%3A//www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23000' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4'/%3E%3Cpath d='m7 10 5 5 5-5'/%3E%3Cpath d='M12 15V3'/%3E%3C/svg%3E")}
#mute.on,#more.on{background-color:var(--amber-bg);border-color:transparent;color:var(--amber)}
#more{font-size:17px}
#more.on{font-size:13px}
#more[hidden]{display:none}
/* a thread header is one row: scope, mute, changes and export wait behind "..." (a second row while it is open) */
header.th{flex-wrap:nowrap}
header.th h1{flex-basis:0;min-width:96px}
header.th h1.lim small{white-space:normal;line-height:14px}      /* the limit time is the news: never cut */
/* 320 px: bell, Stop and "..." all stay on the screen */
@media (max-width:359px){header.th{gap:4px;padding-left:8px;padding-right:8px}header.th #stopturn,header.th #more{padding:0 8px}}
header.th #mcfgbtn{flex:0 1 auto;max-width:30vw;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
header.th:not(.open) :is(#scope,#mute,#repobtn,#exportbtn,#namebtn){display:none}
header.th.open{flex-wrap:wrap}
header.th.open::before{content:"";order:1;flex-basis:100%}
header.th.open :is(#scope,#mute,#repobtn,#exportbtn,#namebtn){order:2}
/* while a turn runs, "Stop" takes the room of the model button: it waits behind "..." too */
header.th:not(.open) #stopturn:not([hidden])~#mcfgbtn{display:none}
header.th.open #stopturn:not([hidden])~#mcfgbtn{order:2}
#stopturn.arm{background-color:var(--bad);border-color:transparent;color:#fff}
#mcfgbtn.ro{color:var(--muted)}
.grp+.grp,.grp+h2+.grp{margin-top:12px}
.grp{margin:0 16px;background:var(--card);border-radius:var(--r-card);box-shadow:var(--shadow);overflow:hidden}
.row{position:relative;display:flex;align-items:center;gap:12px;width:100%;padding:12px 16px;border:0;border-bottom:.5px solid var(--hairline);background:var(--card);text-align:left;min-height:56px}
.grp>.row{border-bottom:0;background:none}
.grp>.row:active{background:var(--fill)}
.grp>.row+.row::before{content:"";position:absolute;top:0;left:16px;right:0;height:.5px;background:var(--hairline)}
.grp>.row:has(.av)+.row::before{left:72px}
.row.attn::after{content:"";position:absolute;left:0;top:0;bottom:0;width:3px;background:var(--amber-edge)}
.row.off{opacity:.6}
.row:has(.av){align-items:flex-start}
.row .rowmain{flex:1;min-width:0}
.rowtop{display:flex;align-items:baseline;justify-content:space-between;gap:8px}
.rowtop .name{font-size:17px;font-weight:600;line-height:22px;overflow:visible;white-space:normal;overflow-wrap:anywhere;min-width:0}
.pills .time{flex:none;align-self:center;font-size:13px;line-height:18px;color:var(--muted)}
.prev.sub{margin-top:1px;font-size:15px;line-height:20px;color:var(--muted);white-space:normal;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;text-overflow:clip}
.pills{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px}
.pills .chip{margin-left:0}
h2{margin:18px 32px 6px;font-size:13px;font-weight:600;color:var(--muted);text-transform:none;letter-spacing:0}
h2 .n{font-weight:500;opacity:.8}
.av{position:relative;width:44px;height:44px;border-radius:50%;flex:none;display:grid;place-items:center;font-size:18px;font-weight:600;line-height:1;background:var(--t4-bg);color:var(--t4-fg)}
.av.t0{background:var(--t0-bg);color:var(--t0-fg)}
.av.t1{background:var(--t1-bg);color:var(--t1-fg)}
.av.t2{background:var(--t2-bg);color:var(--t2-fg)}
.av.t3{background:var(--t3-bg);color:var(--t3-fg)}
.av.t4{background:var(--t4-bg);color:var(--t4-fg)}
.av .st{position:absolute;right:-2px;bottom:-2px;width:14px;height:14px;border-radius:50%;border:2.5px solid var(--card);background:var(--ok)}
.av .st.on{background:var(--ok)}
.av .st.busy{background:var(--accent)}
.av .st.off{background:#aeaeb2}
.chip{display:inline-flex;align-items:center;height:22px;padding:0 9px;border-radius:999px;font-size:12px;font-weight:600;line-height:1;margin-left:0;vertical-align:baseline;background:var(--fill);color:var(--muted)}
.chip.need,.chip.lim{background:var(--amber-bg);color:var(--amber)}
.chip.busy{background:var(--accent-soft);color:var(--accent)}
.chip.st-running{background:var(--accent-soft);color:var(--accent)}
.chip.st-done{background:var(--ok-bg);color:var(--ok)}
.chip.st-failed{background:var(--bad-bg);color:var(--bad)}
/* running indicator: purple = agents, teal = panel (the avatar dot is green / accent / grey) */
:root{--ag:#8944ab;--pn:#0b7285}
@media (prefers-color-scheme:dark){:root{--ag:#cf9bf5;--pn:#4dd0e1}}
.ind{display:inline-flex;align-items:center;gap:5px;white-space:nowrap;vertical-align:middle}
.ind.ag,.chip.ind.ag{color:var(--ag)}
.ind.pn,.chip.ind.pn{color:var(--pn);vertical-align:baseline}
.dots{display:inline-flex;gap:3px}
.dots i{width:6px;height:6px;border-radius:50%;background:currentColor;animation:hop 1.2s ease-in-out infinite;animation-delay:var(--jt,0ms)}
.dots i:nth-child(3n+2){animation-delay:calc(var(--jt,0ms) - .8s)}
.dots i:nth-child(3n){animation-delay:calc(var(--jt,0ms) - .4s)}
.dots i.fin{animation:none}
.pn .dots i:not(.fin){opacity:.4}
@keyframes hop{0%,50%,100%{transform:translateY(0)}25%{transform:translateY(-3px)}}
.still .dots i{animation:none}
@media (prefers-reduced-motion:reduce){.dots i{animation:none}.dots i:not(.fin){background:transparent;box-shadow:inset 0 0 0 1.5px currentColor}.pn .dots i:not(.fin){opacity:1}}
.badge{display:inline-flex;align-items:center;justify-content:center;height:20px;min-width:20px;padding:0 6px;border-radius:10px;background:var(--accent-bg);color:var(--accent-text);font-size:12px;font-weight:700;line-height:20px;flex:none}
.tiles{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin:8px 16px 4px}
.tile{position:relative;height:72px;border:0;border-radius:var(--r-card);background:var(--card);box-shadow:var(--shadow);display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;color:var(--accent)}
.tile svg{width:22px;height:22px;stroke:var(--accent);fill:none;stroke-width:1.75;stroke-linecap:round;stroke-linejoin:round}
.tile .tlab{font-size:13px;line-height:16px;font-weight:600;color:var(--text)}
.tile .badge{position:absolute;top:8px;left:50%;margin-left:6px}
.fchips{display:flex;gap:8px;margin:6px 16px 0;overflow-x:auto;white-space:nowrap;-webkit-overflow-scrolling:touch}
/* the chip box is 44px tall (hit area); the 32px pill is drawn behind the label */
.fchip{position:relative;isolation:isolate;flex:none;height:44px;padding:0 14px;border:0;background:none;color:var(--text);font-size:13px;font-weight:600;white-space:nowrap}
.fchip::before{content:"";position:absolute;left:0;right:0;top:6px;bottom:6px;z-index:-1;border-radius:999px;background:var(--card);box-shadow:var(--shadow)}
.fchip.on{color:var(--accent-text)}
.fchip.on::before{background:var(--accent-bg);box-shadow:none}
.intabs{display:flex;gap:0;margin:10px 16px 2px;padding:2px;border-radius:12px;background:var(--fill)}
.intabs .intab{flex:1 1 0;min-height:36px;border:0;border-radius:10px;background:transparent;color:var(--muted);font-size:14px;font-weight:500;padding:0 12px}
.intabs .intab[aria-selected="true"]{background:var(--card);color:var(--text);font-weight:600;box-shadow:0 1px 3px rgba(0,0,0,.12),0 0 0 .5px rgba(0,0,0,.04)}
.startbtn{border:0;border-radius:12px;background:var(--accent-bg);color:var(--accent-text);font-size:17px;font-weight:600;min-height:48px;padding:12px}
.startbtn.alt,.askdec .startbtn.alt,.askwarn .startbtn.alt,.dgact .startbtn.alt{background:var(--fill);color:var(--accent);border:0}
.stopbtn{height:36px;min-height:36px;padding:0 14px;border:1px solid var(--bad);border-radius:999px;background:none;color:var(--bad);font-weight:600}
.stopbtn.arm{background:var(--bad);color:#fff}
.field{font-size:16px;color:var(--text);background:var(--in);border:0;border-radius:12px;padding:10px 12px}
textarea.field{min-height:96px;resize:vertical}
.askc{margin:8px 16px;padding:14px 16px;background:var(--card);border:0;border-radius:var(--r-card);box-shadow:var(--shadow);overflow-wrap:anywhere}
.askc.blk{border:1.5px solid var(--bad);padding:12.5px 14.5px 14.5px}
.askc.focus{border-color:var(--accent);box-shadow:0 0 0 2px var(--accent)}
.askopts .startbtn{flex:1 1 140px;width:auto;height:auto;min-height:52px;margin:0;padding:8px 14px;display:flex;align-items:center;justify-content:flex-start;text-align:left;font-size:16px;font-weight:500;background:var(--card);color:var(--text);border:1px solid var(--line-strong);border-radius:12px}
.askopts.abc .startbtn::before{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;margin-right:12px;border-radius:8px;background:var(--fill);color:var(--muted);font-size:13px;font-weight:700;flex:none}
.startbtn.rec{background:var(--accent-soft);border:1px solid var(--accent);color:var(--accent)}
.askopts .startbtn.rec{flex-basis:100%;flex-wrap:wrap;gap:4px 8px}
.askopts .startbtn .rectag{flex:none;margin-left:0;white-space:nowrap}
.askopts .startbtn[data-asksend],.askopts .startbtn[data-askresend]{height:44px;min-height:44px;justify-content:center;background:var(--accent-bg);border-color:var(--accent-bg);color:var(--accent-text);font-weight:600}
.askopts .startbtn[data-askback]{height:44px;min-height:44px;justify-content:center}
.askc textarea.field{min-height:64px;border-radius:12px}
.bubble{max-width:85%;padding:9px 14px;border-radius:20px 20px 20px 6px;background:var(--in);color:var(--text)}
.bubble.out{border-radius:20px 20px 6px 20px;background:var(--accent-bg);color:var(--accent-text)}
.meta{font-size:12px;line-height:16px}
.act.asst{background:none;border:0;color:var(--text);font-size:16px;line-height:22px;padding:6px 0;white-space:pre-wrap}
.act.user{display:block;width:fit-content;max-width:82%;margin:2px 16px 2px auto;padding:9px 14px;background:var(--accent-bg);color:var(--accent-text);border-left:0;border-radius:20px 20px 6px 20px;white-space:pre-wrap}
.act.tool,.act.fold,.act.notice{font-size:13px;color:var(--muted)}
.md .md-pre{background:var(--code-bg);color:var(--code-text);border-radius:12px}
.md .md-code{background:var(--code-bg);border-radius:12px;overflow:hidden}
.md .md-code .md-pre{background:var(--code-bg);color:var(--code-text);border-radius:0;padding:10px 12px}
.md .md-copy{display:block;margin:0 0 0 auto;min-width:0;height:32px;min-height:32px;padding:0 10px;border:0;border-radius:8px;background:transparent;color:var(--code-muted);font-size:12px;font-weight:500}
.md .md-copy:active{background:var(--fill)}
.md code{background:var(--fill);border-radius:6px}
.racts{display:flex;margin:0 6px;height:44px}
.ract{width:44px;height:44px;border:0;background:transparent;color:var(--muted);display:grid;place-items:center;padding:0}
.ract svg{width:20px;height:20px}
.ract:active{background:var(--fill);border-radius:50%}
.ract.done{color:var(--ok,#1a9e55)}
.ract.fail{color:var(--bad)}
form{padding:8px 12px;padding-bottom:max(8px,env(safe-area-inset-bottom));background:var(--panel);border-top:.5px solid var(--hairline)}
#camera,#attach{width:44px;height:44px;min-width:44px;min-height:44px;border:0;border-radius:50%;background:var(--fill);color:var(--text);font-size:0;display:grid;place-items:center;padding:0;flex:none}
textarea{min-height:44px;border:0;border-radius:22px;background:var(--bg);padding:10px 16px}
#send{width:38px;height:38px;min-width:38px;min-height:38px;border:0;border-radius:50%;background:var(--accent-bg);color:var(--accent-text);padding:0;display:grid;place-items:center;flex:none}
#send:disabled{opacity:1;background:var(--fill);color:var(--muted)}
#send.resume:not(:disabled){background:var(--ok,#1a9e55)}
#send.notext{display:none}
#ctxmeter{margin:0 0 4px;gap:8px}
#dock{margin-bottom:4px}
#dockbar{border:0;border-radius:var(--r-ctl);background:var(--card);box-shadow:var(--shadow);font-size:13px}
.intabs .intab,.repchip,#send,.md .md-copy,#dockbar,.askchg{position:relative}
.intabs .intab::after,#dockbar::after{content:"";position:absolute;left:0;right:0;top:-4px;bottom:-4px}
.repchip::after{content:"";position:absolute;left:0;right:0;top:-5px;bottom:-5px}
#send::after{content:"";position:absolute;inset:-3px;border-radius:50%}
.md .md-copy{margin-top:6px}
.md .md-copy::after{content:"";position:absolute;left:0;right:0;top:-6px;bottom:-6px}
.askchg::after{content:"";position:absolute;left:0;right:0;top:-11px;bottom:-11px}
#toast{border-radius:14px}
#jump{border:0;background:var(--card);box-shadow:var(--shadow)}
.banner{margin:12px 16px;border:0;border-radius:12px;background:var(--card);box-shadow:var(--shadow)}
.ver{font-size:12px}
.dgcard{border:0;border-radius:var(--r-card);background:var(--card);box-shadow:var(--shadow)}
.repc{border-radius:var(--r-card)}
.frow{border:0;border-bottom:.5px solid var(--hairline);background:var(--card)}
.sw{border:0;border-radius:999px;background:var(--fill);color:var(--text);min-height:40px}
.sw.on{background:var(--accent-bg);color:var(--accent-text)}
.rectag,.ver,.tkbar .tkname,.towner,#ctxtxt{font-size:12px}
main{padding-bottom:env(safe-area-inset-bottom)}
.pend{flex-basis:100%;font-size:13px}
.pend .ph{margin:0 2px 4px;color:var(--muted);font-weight:600}
.pend .it{display:flex;align-items:center;gap:8px;margin:4px 0;padding:8px 12px;border-radius:var(--r-ctl);background:var(--card);box-shadow:var(--shadow)}
.pend .it .tx{flex:1;min-width:0;font-size:13px;color:var(--text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pend .it button{flex:none;min-height:36px;padding:0 10px;border:0;border-radius:10px;background:var(--fill);color:var(--accent);font-size:13px;font-weight:600}
.pend[hidden],.smodes[hidden],.branchsheet[hidden]{display:none}
.branchsheet{position:fixed;left:16px;right:16px;bottom:calc(72px + env(safe-area-inset-bottom));z-index:20;display:flex;flex-direction:column;gap:6px;padding:8px;border-radius:var(--r-card);background:var(--card);box-shadow:var(--shadow);font-size:13px}
.branchsheet .field{width:auto;margin:0;font-size:16px}
.branchsheet .bbtn{min-height:36px;padding:0 12px;border:0;border-radius:var(--r-ctl);background:var(--fill);color:var(--accent);font-size:13px;font-weight:600}
.branchsheet .bbtn.go{background:var(--accent-bg);color:var(--accent-text)}
.smodes{position:fixed;left:16px;right:16px;bottom:calc(72px + env(safe-area-inset-bottom));z-index:20;display:flex;flex-direction:column;gap:6px;padding:8px;border-radius:var(--r-card);background:var(--card);box-shadow:var(--shadow);font-size:13px}
.smodes button{min-height:36px;padding:0 12px;border:0;border-radius:var(--r-ctl);background:var(--fill);color:var(--accent);font-size:13px;font-weight:600;text-align:left}
.smodes button:first-child{background:var(--accent-bg);color:var(--accent-text)}
</style>
</head>
<body>
<header>
  <button id="back" type="button" aria-label="Back" hidden>&#8249;</button>
  <h1 id="title">Mesh chat</h1>
  <button id="bell" type="button" aria-label="Notifications" hidden>&#128277;</button>
  <button id="scope" type="button" aria-label="Notify for" hidden></button>
  <button id="mute" type="button" aria-label="Mute this session" hidden></button>
  <button id="stopturn" type="button" aria-label="Stop the current turn" hidden></button>
  <button id="repobtn" type="button" aria-label="Changes in this folder" hidden></button>
  <button id="exportbtn" type="button" aria-label="Export this thread" hidden></button>
  <button id="namebtn" type="button" aria-label="Name this session" hidden></button>
  <button id="mcfgbtn" type="button" aria-label="Model and effort of this session" hidden></button>
  <button id="more" type="button" aria-label="More actions" aria-expanded="false" hidden></button>
  <span id="conn" title="connection"></span>
</header>
<div id="mcfgpanel" hidden></div>
<input id="filter" class="field" type="search" placeholder="Filter by name or machine" autocomplete="off" hidden>
<input id="searchq" class="field" type="search" placeholder="Search sessions, messages, reports" autocomplete="off" enterkeyhint="search" hidden>
<div id="ptr" aria-hidden="true"></div>
<main id="view"></main>
<form id="composer" hidden>
  <div id="dock" hidden>
    <button id="dockbar" type="button" aria-expanded="false" aria-controls="dockbody"><span class="dkchev"></span><span id="docksum"></span><span id="dockind"></span></button>
    <div id="dockbody" hidden><div id="taskchips" hidden></div><div id="agentchips" hidden></div></div>
  </div>
  <div id="ctxmeter" hidden title="Context size"><div id="ctxline"><i id="ctxfill"></i><b id="ctxtick"></b></div><span id="ctxtxt"></span></div>
  <div id="atstrip" hidden></div>
  <div id="staged" hidden></div>
  <div id="pend" class="pend" hidden></div>
  <div id="quick"><button type="button" data-quick="Proceed">Proceed</button><button type="button" data-quick="Perm given">Perm given</button><button type="button" data-quick="Mesh report when done">Mesh report when done</button></div>
  <button id="camera" class="tool-btn" type="button" aria-label="Take photo"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg></button>
  <button id="attach" class="tool-btn" type="button" aria-label="Attach file"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg></button>
  <textarea id="input" rows="1" placeholder="Message" enterkeyhint="send" autocomplete="off"></textarea>
  <button id="send" type="submit" aria-label="Send"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5M5 12l7-7 7 7"/></svg></button>
  <input id="photo" type="file" accept="image/*" capture="environment" hidden>
  <input id="pick" type="file" multiple hidden>
</form>
<div id="smodes" class="smodes" hidden></div>
<div id="branchsheet" class="branchsheet" hidden></div>
<div id="todosendsheet" class="branchsheet" hidden></div>
<button id="jump" type="button" aria-label="Jump to latest" hidden>&#8595;<b id="jumpn" hidden></b></button>
<div id="toast" role="status"></div>
<script>
'use strict';
__ESCAPE_HTML__
__STRIP_OPTION__
__MD_HTML__

var SESSION = 'mobile';
var APP_VERSION = '2026-12-24-1';      // = SW_VERSION of the worker (CHAT_SW); the version line shows both (a test keeps them equal)
// The page's own JS errors go to the hub log, at most 5 per page load. A plain Error carries what the app or the
// server wrote, so only its name is sent; the engine's error types carry the engine's words.
var pageErrorsSent = 0;
function pageError(text, where) {
  if (!isRemote() || pageErrorsSent >= 5) return;
  pageErrorsSent++;
  try {
    fetch('/v1/chat/pageerror', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: String(text).slice(0, 500), at: where, version: APP_VERSION }) }).catch(function () {});
  } catch (e) {}
}
function errorText(x) { return x.name === 'Error' ? 'Error' : x.name + ': ' + x.message; }
function errorWhere(file, line, col) { return String(file || '').split('?')[0].split('/').pop() + ':' + (line || 0) + ':' + (col || 0); }
if (typeof window !== 'undefined' && window.addEventListener) {
  window.addEventListener('error', function (e) {
    var x = e.error;
    pageError(x && x.name ? errorText(x) : x ? 'thrown ' + typeof x : e.message, errorWhere(e.filename, e.lineno, e.colno));
  });
  window.addEventListener('unhandledrejection', function (e) {
    var x = e.reason, m = x && x.stack ? /([\w.-]+\.js)(?:\?[^:\s]*)?:(\d+):(\d+)/.exec(x.stack) : null;
    pageError(x && x.name ? errorText(x) : 'rejected ' + typeof x, m ? errorWhere(m[1], m[2], m[3]) : errorWhere());
  });
}
var ASK_RECEIPT_MS = 8000;             // an answered card keeps its receipt line (with Change) this long after the answer was accepted, then it is dismissed; tests override it
var ASK_GONE_MS = 8000;                // an expired / withdrawn card, or one that left the hub's list, stays on the Inbox page (greyed) this long, then it is hidden; tests override it
var ASK_RECEIPT_RECHECK = 2000;        // the card is in use (Change form, typing, sending): look again after this long
var ASK_UNDO_MS = 5000;                 // an answer waits this long before it is POSTed (the toast offers Undo); tests set it to 0
var KEY = 'agentMeshChat.v1';
// this page loaded, so the login page's jump back worked: the next return may jump again (a real loop never gets this far)
try { sessionStorage.removeItem('mesh-login-jump'); } catch (e) {}
var POLL_MS = 3000;
var mem = {};

function load() {
  try { var raw = localStorage.getItem(KEY); if (raw) return JSON.parse(raw) || {}; } catch (e) {}
  return mem;
}
function save(v) {
  mem = v;
  try { localStorage.setItem(KEY, JSON.stringify(v)); } catch (e) {}
}

var creds = load();            // { session_id, token }
var me = null;                 // our node name, from the hub
var peers = [], peersLive = false;      // live: the hub has named them; the list the phone stored does not count
var threads = [];
var entries = [];
var sess = {};                 // activity summary per session address, for the list
var activity = [];             // activity events of the open session, by seq
var actSeq = 0;
var VIEW_FIRST = 500;          // above what a first load can hold: 200 thread entries + 200 newest events + 60 older texts
var viewMax = VIEW_FIRST;      // feed rows shown; "Load older" raises it and fetches older activity from the hub
var fullFrom = 0;              // the loaded activity has no gap from this seq on; below it only text (0 = not said by the hub)
var ringOldest = 0;            // the hub's oldest activity seq for the open session (0 = unknown)
var olderDone = false;         // the hub has no activity older than what is loaded
var olderBusy = false;
var olderAnchor = null;        // px from the bottom to keep when older rows are added above
var actStatus = null;          // 'busy' | 'idle' | null (unknown) for the open session
var agents = [];              // subagents / background tasks of the open session
var actPanel = null;           // { done, total } of the open session's consult panel run, or null
var tasks = null;             // last GET /v1/chat/tasks answer: { peer, active, own, others } | null
var taskFold = Object.create(null);   // which task divisions are open (own and the panel default open, others default closed)
var agentFeed = [];            // activity events of the open agent
var agentSeq = 0;
var agentId = null;            // aid of the agent whose feed is open
var diffPath = null;           // repo-relative path of the file whose diff is open
var filesDir = null;           // repo-relative directory open in the Files screen ('' = the session folder)
var filePath = null;           // repo-relative path of the file open in the viewer
var screen = 'feed';           // 'feed' | 'agents' | 'agent' | 'changes' | 'diff' | 'files' | 'file' (inside the open session)
var repo = { gen: 0, loading: false, err: '', data: null, diffs: {}, fs: {}, files: {} };   // the Changes and Files screens of the open session; gen invalidates a late answer of a screen that was left
var peer = null;               // open conversation (address) or null for the list
var ctl = { machines: [], sessions: {}, at: 0, json: '' };   // session control (passkey origin only): machines running mesh-agentd, what they started
var newScreen = false;         // the New session flow: #/new, #/new/<node>
var newNode = null;
var newDirs = null;            // directory presets of newNode, as its agentd reports them
var newDir = null;             // the picked directory: a preset, or { path, label, permission_mode } from the browser
var newPerm = '';              // the machine's permission mode for directories without a preset
var newFreq = [];              // the most used directories of newNode, as the hub counts them: [{ dir, count }], at most 3
var newStep = '';              // the wizard step last drawn (a change of step starts the page at the top)
var newBrowsed = '';           // the folder the browser last listed
var newBrowse = null;          // the folder browser: { path, parent, entries, truncated } | { error } | null (loading)
var newBusy = false;
var newMode = '';              // 'headless' | 'window' chosen on the form ('' = the machine's default)
var newDefaultMode = 'headless';
var newModel = '';             // model alias chosen on the form ('' = default, 'other' = the typed name)
var newModelOther = '';        // the typed model name when 'other' is chosen
var newEffort = '';            // 'low' | 'medium' | 'high' | 'xhigh' | 'max' | '' (the CLI default)
var MODEL_CHOICES = ['opus', 'sonnet', 'haiku', 'fable'];
var EFFORT_CHOICES = ['low', 'medium', 'high', 'xhigh', 'max'];
var mcfg = { open: false, peer: '', busy: false };      // the model / effort panel of the open thread
var olderView = false;         // #/older: all offline sessions, with a filter
var ctlView = null;            // { node, id }: the detail screen of a session an agentd started (#/ctl/<node>/<id>)
var searchView = false;        // #/search: the search screen (passkey origin only)
var todoView = false;          // #/todo, #/todo/new, #/todo/<id>: the Todo screen (passkey origin only)
var todo = { list: [], loaded: false, loading: false, at: 0, form: null, formDrawn: null, busy: false, closed: false, sent: false, gen: 0 };
var todoSel = {};              // todo id -> "Send to" value ("new" or a target of todoTargets()); kept across redraws
var todoUi = {};               // todo id -> { open, busy, err, sel, pending }: every card on its own, several are open at once
var todoDrafts = {};           // todo id -> question id -> { q: the question text it answers, o: option, t: text }
try { todoDrafts = JSON.parse(localStorage.getItem('mesh.todoDrafts')) || {}; } catch (e) {}
var todoFill = null;           // { prompt, name } applied once when the new-session form step is drawn
var pendingTodoPrefill = null; // { todo, node, dir, prompt, name, model, effort, mode, title, origin, at }: Start on a todo, kept until the form starts or #/new* is left
var TODO_PREFILL_MS = 600000;
var MAX_PROMPT_CHARS = 8000;    // same as hub/control.js
var ctlBusy = false;
var limitAt = 0;               // epoch ms the open session's usage limit resets (0 = unknown)
var bal = { list: [], now: 0, got: 0, drawn: '', shown: '' };   // provider balances reported by a machine's agentd (hub GET /v1/agentd/balance); the key never reaches the phone
var stopArm = '';              // 'node|id' of the Stop button tapped once
var stopT = { node: '', list: null, at: 0, loading: false, err: false, armed: '', armTimer: null, busy: false };   // the open thread's agentd sessions (loaded on demand)
var intAt = {};                // peer -> Date.now() of a successful interrupt (the hub keeps a killed turn 'busy' for up to 3 minutes)
var pendT = { peer: '', node: '', id: '', items: [], running: false, limited: false, loading: false, at: 0 };   // waiting messages of the open headless session
var smodes = { open: false, peer: '', node: '', id: '', timer: null, fired: false, x: 0, y: 0, touchAt: 0 };   // the send-mode sheet of the open thread
var PEND_MS = 10000, SEND_LONGPRESS_MS = 450;
var busy = false;
var busyAt = 0;                // when the running tick started: a tick that hung (a suspended app) stops blocking after TICK_MAX
var tickGen = 0;               // a tick of an older generation (superseded by a resume) is ignored when it lands
var TICK_MAX = 30000;
var viewStale = false;         // after a resume, until the first tick answers: an empty thread or agents list says Loading, not that it is empty
var again = false;             // a refresh was asked for while a tick was running
var lastSig = '';
var registering = null;
var fatal = '';
var stream = null;             // AbortController of the open event stream
var streamOk = false;
var streamTimer = null;
var skipN = 0;
var staged = [];               // attachments waiting for Send: { cid, name, size, state: prep|up|ok|err, blob (upload id), data (Blob, until uploaded), err }
var stageGen = 0;             // bumped when the thread changes: an upload finishing for the old one is dropped
var stageSeq = 0;
var pick = null;               // ambiguous send waiting for the owner's choice: { id (outbox entry, held), to, cands }
var sending = false;           // a POST /v1/send is in flight: Send stays off, whatever is staged meanwhile
var sendWhenReady = false;     // Enter / submit while uploads run: send as soon as they are done
var stageChain = Promise.resolve();   // files are prepared and uploaded one at a time (memory on a phone)
var MAX_FILES = 10;
var thumbs = {};               // "msgid:n" -> blob: URL | 'loading' | 'fail'
var MAX_EDGE = 2048;           // photos are shrunk to this long edge and re-encoded as JPEG
var JPEG_Q = 0.85;
var MAX_UPLOAD = 25 * 1024 * 1024;

var $ = function (id) { return document.getElementById(id) || { addEventListener: function () {}, click: function () {}, style: {} }; };
var view = $('view'), input = $('input'), composer = $('composer'), back = $('back'), title = $('title'), conn = $('conn');
var filterEl = $('filter') || { value: '', hidden: true, addEventListener: function () {} };
var pendEl = $('pend') || { hidden: true, innerHTML: '', addEventListener: function () {} };
var smodesEl = $('smodes') || { hidden: true, innerHTML: '', addEventListener: function () {} };
var branchEl = $('branchsheet') || { hidden: true, innerHTML: '', addEventListener: function () {} };
var todoSendEl = $('todosendsheet') || { hidden: true, innerHTML: '', addEventListener: function () {} };
var branchS = { open: false, busy: false, peer: '', node: '', id: '' };   // the branch sheet (a first message for a forked session)
var searchEl = $('searchq');

function randomId() {
  var a = new Uint8Array(16);
  crypto.getRandomValues(a);
  var s = 'web-';
  for (var i = 0; i < a.length; i++) s += (a[i] < 16 ? '0' : '') + a[i].toString(16);
  return s;
}

function authHeaders() {
  var headers = {};
  if (creds.token) headers['x-mesh-token'] = creds.token;
  if (creds.session_id) headers['x-mesh-session-id'] = creds.session_id;
  return headers;
}

// raw: a Blob to upload as the body (application/octet-stream) instead of JSON; opts.keepalive: let the browser finish the request
// when the page goes away (only for bodies under 64 KiB, see the outbox)
function api(method, path, body, raw, opts) {
  var headers = authHeaders();
  if (raw !== undefined) headers['content-type'] = 'application/octet-stream';
  else if (body !== undefined || method !== 'GET') headers['content-type'] = 'application/json';
  var init = { method: method, headers: headers, body: raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body), cache: 'no-store' };
  if (opts && opts.keepalive) init.keepalive = true;
  var timed = method === 'GET' && (path.indexOf('/v1/peers') === 0 || path.indexOf('/v1/chat/asks/count') === 0);
  var t0 = timed ? Date.now() : 0;
  return fetch(path, init)
    .then(function (res) {
      if (timed) routeSample(Date.now() - t0, res.status);
      return res.json().catch(function () { return {}; }).then(function (b) { return { status: res.status, body: b }; });
    })
    .then(function (r) { if (r.status === 401 && r.body && r.body.error === 'login_required' && typeof REMOTE !== 'undefined') { offlineClear(); location.href = '/chat/login'; } return r; })
    .catch(function () { return { status: 0, body: {} }; });
}

var wasUp = true;
function setConn(ok) {
  conn.className = ok ? 'ok' : 'bad';
  if (!ok && wasUp) toast(isRemote() ? 'Hub unreachable. Check the connection. Retrying...' : 'Hub unreachable. Is Tailscale connected? Retrying...');
  if (ok && !wasUp) toast('Back online');
  wasUp = ok;
}

// ---- route + latency of the hub as seen from this phone (passive: sampled from the regular GET polls) ----

var routeMs = null;

function routeClass(host) {
  host = String(typeof host === 'string' ? host : (typeof location !== 'undefined' && location.hostname) || '');
  host = host.toLowerCase().replace(/^\[|\]$/g, '');
  var m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (m) {
    var a = +m[1], b = +m[2];
    if (a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)) return 'LAN';
    if (a === 100 && b >= 64 && b <= 127) return 'Tailscale';
    return 'Cloudflare';
  }
  if (/\.local$/.test(host) || host === 'localhost') return 'LAN';
  if (/\.ts\.net$/.test(host)) return 'Tailscale';
  return 'Cloudflare';
}

function routeText() {
  var c = routeClass();
  return routeMs == null ? 'Via ' + c : 'Via ' + c + ' - ' + routeMs + ' ms';
}

function routeUpdate() {
  if (!conn) return;
  var c = routeClass();
  conn.title = routeMs == null ? 'Connected via ' + c : 'Connected via ' + c + ' - ' + routeMs + ' ms';
}

function routeSample(ms, status) {
  if (status === 200) {
    ms = Math.max(0, Math.round(ms));
    routeMs = routeMs == null ? ms : Math.round(routeMs * 0.6 + ms * 0.4);
  }
  routeUpdate();
}

routeUpdate();

var toastTimer = null, toastAct = null;
function toast(msg, act) {
  var t = $('toast');
  toastAct = act && typeof act.fn === 'function' ? act : null;
  t.textContent = toastAct ? msg + ' \u00b7 Undo' : msg;
  t.className = toastAct ? 'show act' : 'show';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(function () { t.className = ''; toastAct = null; }, toastAct ? (toastAct.ms || 6000) : 4000);
}
function toastClear(ask) {      // hide the toast if it is the Undo of this ask (the answer left early, or was undone from the card)
  if (!toastAct || toastAct.ask !== ask) return;
  toastAct = null; clearTimeout(toastTimer); $('toast').className = '';
}
$('toast').addEventListener('click', function () {
  var a = toastAct, t = $('toast');
  toastAct = null;
  clearTimeout(toastTimer);
  t.className = '';
  if (a && typeof a.fn === 'function') a.fn();
});

// ---- copy button on code blocks (mdHtml's data-copy): the Clipboard API, else a hidden readonly textarea + execCommand (iOS Safari) ----

function copyText(text) {
  text = String(text);
  function legacy() {
    var ta = null, ok = false;
    try {
      ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.className = 'copyta';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      if (ta.setSelectionRange) ta.setSelectionRange(0, text.length);     // iOS ignores select() alone
      ok = !!document.execCommand('copy');
    } catch (e) { ok = false; }
    try { if (ta) document.body.removeChild(ta); } catch (e) {}
    return ok;
  }
  var cb = typeof navigator !== 'undefined' && navigator.clipboard;
  if (cb && cb.writeText) {
    try { return cb.writeText(text).then(function () { return true; }, function () { return legacy(); }); } catch (e) { /* fall through */ }
  }
  return Promise.resolve(legacy());
}

// the text of the <pre> beside the button (the button is not inside it), then a short "Copied" on the button
function copyBlock(btn) {
  var wrap = btn.parentNode, pre = wrap && wrap.querySelector ? wrap.querySelector('pre') : null;
  if (!pre) return Promise.resolve(false);
  return copyText(pre.textContent || '').then(function (ok) {
    btn.textContent = ok ? 'Copied' : 'Copy failed';
    clearTimeout(btn.copyTimer);
    btn.copyTimer = setTimeout(function () { btn.textContent = 'Copy'; }, 1500);
    return ok;
  });
}

// ---- mermaid diagrams (hub/diagram.js, docs/MOBILE.md "Diagrams"): mdHtml marks a closed block .md-mmd; after a draw of the view
// mmdScan() fills the ones already rendered and watches the rest. One hidden sandboxed frame renders them, one at a time.
var MMD_PER_VIEW = 30, MMD_MS = 10000, MMD_LOAD_MS = 60000, MMD_CACHE = 60;      // tests override the times
// Drawing can stop the page: the frame may share its thread, so no timer acts during a long loop (review 12-23: 660 chars of
// block-beta, 6 s). Only these types draw by themselves, only small sources, and never one whose last draw did not end.
var MMD_AUTO = /^(flowchart|graph|sequenceDiagram|stateDiagram(-v2)?|erDiagram|classDiagram|gantt|pie|xychart(-beta)?)$/;
var MMD_AUTO_CHARS = 4000, MMD_AUTO_LINES = 150, MMD_MARKS = 50, MMD_MARK_KEY = 'agentMeshMmd.started';
var MMD_SLOW_MS = 2000, MMD_CALM_MS = 2000, MMD_GAP_MS = 500, MMD_WAIT_MS = 30000;
var mmd = { watch: new Map(), vis: 0, hidAt: 0, cache: new Map(), asSource: new Map(), frame: null, ready: false, dead: false, job: null, queue: [], seq: 0, timer: 0, io: null };
function mmdTheme() { return typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'default'; }
function mmdText(card) { return card.querySelector('pre').textContent; }
// the keyword: the first word after front matter, %%{init}%% directives and %% comments
// One pass over the text: regexes over the whole of it were quadratic on blank lines (review 12-23: 30 messages, 4.6 s).
function mmdHead(text) {
  var lines = text.split(/\r\n?|\n/), i = 0, j;
  while (i < lines.length && !/\S/.test(lines[i])) i++;
  var front = /^([ \t]*)---[ \t]*$/.exec(lines[i] || '');      // front matter: up to the same indent and ---
  if (front) {
    for (j = i + 1; j < lines.length; j++) if (lines[j].startsWith(front[1] + '---') && /^[ \t]*$/.test(lines[j].slice(front[1].length + 3))) { i = j + 1; break; }
  }
  var s = lines.slice(i).join('\n'), space = /\s*/y, word = /[\w-]*/y, p = 0, open = true, end;
  for (;;) {      // over %%{ directives }%% and %% comment lines
    space.lastIndex = p; space.exec(s); p = space.lastIndex;
    if (!s.startsWith('%%', p)) break;
    if (open && s.charAt(p + 2) === '{') {
      end = s.indexOf('}%%', p + 3);
      if (end >= 0) { p = end + 3; continue; }
      open = false;      // no end anywhere after here: do not look again
    }
    end = s.indexOf('\n', p); p = end < 0 ? s.length : end;
  }
  word.lastIndex = p;
  return word.exec(s)[0];
}
// Block diagrams are never drawn, by themselves or on tap: a huge column span stops the page for minutes, and the widths
// cannot be read out of the source the way mermaid reads them (review 12-23: %%{x}%% and quoted labels hid one).
function mmdRefused(text) { return /^block/.test(mmdHead(text)); }
function mmdHash(text) {
  for (var h = 2166136261, i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return (h >>> 0).toString(36) + '.' + text.length;
}
// The "started" mark of a source: written before a draw, removed when the draw and then the picture proved harmless
// (mmdDone, mmdWatch). A freeze, a crash, a reload or a closed page before that leaves it.
function mmdMark(text, on) {
  try {
    var id = mmdHash(text), list = JSON.parse(localStorage.getItem(MMD_MARK_KEY) || '[]').filter(function (x) { return x !== id; });
    if (on) list.push(id);
    localStorage.setItem(MMD_MARK_KEY, JSON.stringify(list.slice(-MMD_MARKS)));
  } catch (e) {}
}
function mmdAuto(text) {
  if (text.length > MMD_AUTO_CHARS || text.split('\n').length > MMD_AUTO_LINES || !MMD_AUTO.test(mmdHead(text))) return false;
  try {      // no storage to keep a mark in: draw on tap only
    var raw = localStorage.getItem(MMD_MARK_KEY) || '[]';
    localStorage.setItem(MMD_MARK_KEY, raw);
    // a mark this page holds for a draw still under way or under watch does not stop it (theme change within the 2 s)
    return mmd.watch.has(text) || !!(mmd.job && mmd.job.text === text) || JSON.parse(raw).indexOf(mmdHash(text)) < 0;
  } catch (e) { return false; }
}
// not drawn by itself: the source stays, with a button; or with the reason, when it is not drawn at all
function mmdHold(card, text) {
  if (card.querySelector('.mmd-draw') || card.getAttribute('data-mmd')) return;
  var el;
  if (mmdRefused(text)) {
    card.setAttribute('data-mmd', '1');
    el = document.createElement('div'); el.className = 'mmd-msg'; el.textContent = 'Not drawn: block diagrams can freeze the page';
  } else {
    el = document.createElement('button'); el.type = 'button'; el.className = 'mmd-draw'; el.textContent = 'Draw diagram'; el.setAttribute('data-mmddraw', '1');
    card.classList.add('mmd-off');
  }
  card.insertBefore(el, card.querySelector('pre'));
}
function mmdTap(btn) {
  if (mmd.dead || typeof IntersectionObserver === 'undefined') return mmdShow(btn.parentNode, { err: true });
  btn.textContent = 'Drawing...';
  mmdWant(mmdText(btn.parentNode), true);
}
function mmdCards() {
  var all = view.querySelectorAll ? [].slice.call(view.querySelectorAll('.md-mmd')) : [];
  return screen === 'feed' || screen === 'agent' ? all.slice(-MMD_PER_VIEW) : all.slice(0, MMD_PER_VIEW);
}
// the picture (or the error line) goes before the <pre>, which stays: Copy and the Source button use it
function mmdShow(card, hit) {
  if (card.getAttribute('data-mmd')) return;
  card.setAttribute('data-mmd', '1');
  var pre = card.querySelector('pre'), draw = card.querySelector('.mmd-draw');
  if (draw) { card.removeChild(draw); card.classList.remove('mmd-off'); }
  if (hit.err) {
    var msg = document.createElement('div');
    msg.className = 'mmd-msg'; msg.textContent = 'Diagram could not be drawn';
    card.insertBefore(msg, pre);
    return;
  }
  var toggle = document.createElement('button'), open = document.createElement('button'), img = document.createElement('img'), asSource = mmd.asSource.has(mmdText(card));
  toggle.type = open.type = 'button';
  toggle.className = 'mmd-src'; toggle.textContent = asSource ? 'Diagram' : 'Source'; toggle.setAttribute('data-mmdsrc', '1');
  open.className = 'mmd-pic'; open.setAttribute('data-mmdfull', '1'); open.setAttribute('aria-label', 'Open diagram full screen');
  img.width = hit.w; img.height = hit.h; img.alt = 'Diagram'; img.src = hit.url;      // the size first: the height is reserved before it decodes
  open.appendChild(img);
  card.insertBefore(toggle, pre);
  card.insertBefore(open, pre);
  card.classList.add('mmd-ok');
  if (asSource) card.classList.add('mmd-code');
  mmdProve(img, mmdText(card));
}
// The draw ending is not the end: painting the picture can stop the page (review 12-23: 337 characters, no frame for 13 s).
// Frames are watched from the moment the picture is on the page, in view or not: a gap keeps the mark. The mark goes
// only when the picture then stayed in view and frames kept coming for MMD_CALM_MS. Not in view for MMD_WAIT_MS: the
// watch ends (no frames for nothing on a phone) and the mark stays.
function mmdUnwatch(text) {
  var w = mmd.watch.get(text);
  if (w) { w.io.disconnect(); mmd.watch.delete(text); }
}
function mmdWatch(text) {
  var w = { img: null, inView: false, running: false, start: 0, since: 0, last: 0, vis: 0 };
  var end = function () { mmdUnwatch(text); };
  w.frame = function () {
    if (mmd.watch.get(text) !== w) return;
    var now = performance.now();
    if (w.vis !== mmd.vis) {      // it was hidden: not a stall (unless frames had stopped before that), count again
      if (mmd.hidAt - w.last > MMD_GAP_MS) return end();
      w.vis = mmd.vis; w.start = w.since = now;
    } else if (now - w.last > MMD_GAP_MS) return end();      // a stall: the mark stays
    w.last = now;
    if (!w.img.isConnected) { w.running = false; return; }
    if (w.inView) w.since = now; else w.start = now;
    if (now - w.since > MMD_WAIT_MS) return end();
    if (now - w.start >= MMD_CALM_MS) { mmdMark(text, false); return end(); }
    requestAnimationFrame(w.frame);
  };
  w.io = new IntersectionObserver(function (seen) {
    seen.forEach(function (en) { if (en.target === w.img) w.inView = en.intersectionRatio >= 0.9 || en.intersectionRect.height >= window.innerHeight / 2; });
  }, { threshold: [0, 0.25, 0.5, 0.75, 0.9, 1] });
  mmd.watch.set(text, w);
}
// a picture of this text is on the page (again: the view redraws its cards)
function mmdProve(img, text) {
  var w = mmd.watch.get(text);
  if (!w) return;
  if (w.img) w.io.unobserve(w.img);
  w.img = img; w.io.observe(img);
  if (w.running) return;
  w.running = true; w.vis = mmd.vis; w.start = w.since = w.last = performance.now();
  requestAnimationFrame(w.frame);
}
function mmdScan() {
  if (mmd.io) mmd.io.disconnect();
  var theme = mmdTheme();
  mmdCards().forEach(function (card) {
    var text = mmdText(card), hit = mmd.cache.get(theme + '\n' + text);
    if (hit) return mmdShow(card, hit);
    if (mmdRefused(text) || !mmdAuto(text)) return mmdHold(card, text);
    if (mmd.dead || typeof IntersectionObserver === 'undefined') return mmdShow(card, { err: true });
    if (!mmd.io) mmd.io = new IntersectionObserver(function (seen) {
      seen.forEach(function (en) { if (en.isIntersecting) { mmd.io.unobserve(en.target); mmdWant(mmdText(en.target)); } });
    }, { rootMargin: '0px' });      // only what is seen: a picture drawn out of view keeps its mark until it is seen
    mmd.io.observe(card);
  });
}
// a finished render: into every card on screen with that text, without moving what he reads
function mmdApply(text, theme, hit) {
  if (theme !== mmdTheme()) return;
  var stick = (screen === 'feed' || screen === 'agent') && nearBottom();
  mmdCards().forEach(function (card) {
    if (card.getAttribute('data-mmd') || mmdText(card) !== text) return;
    var at = view.scrollTop, h = card.offsetHeight, above = card.getBoundingClientRect().top < view.getBoundingClientRect().top;
    mmdShow(card, hit);
    if (above && !stick) view.scrollTop = at + card.offsetHeight - h;
  });
  if (stick) { view.scrollTop = view.scrollHeight; if (screen === 'feed') feedStuck = view.scrollTop; }
}
function mmdWant(text, tapped) {
  var theme = mmdTheme(), key = theme + '\n' + text, same = function (j) { return j && j.key === key; };
  if (mmd.cache.has(key) || same(mmd.job) || mmd.queue.some(same)) return;
  mmd.queue.push({ key: key, text: text, theme: theme, tapped: tapped });
  mmdNext();
}
function mmdNext() {
  if (mmd.job || !mmd.queue.length) return;
  mmd.job = mmd.queue.shift();
  mmd.job.id = ++mmd.seq;
  if (mmd.ready) return mmdPost();
  if (mmd.frame) return;
  var f = mmd.frame = document.createElement('iframe');
  f.className = 'mmd-frame'; f.tabIndex = -1; f.title = 'Diagram renderer'; f.setAttribute('aria-hidden', 'true');
  f.setAttribute('sandbox', 'allow-scripts');      // never allow-same-origin
  f.src = '/chat/diagram';
  document.body.appendChild(f);
  mmd.timer = setTimeout(function () { mmdDone(null); }, MMD_LOAD_MS);
}
function mmdPost() {
  clearTimeout(mmd.timer);
  mmd.timer = setTimeout(function () { mmdDrop(); mmdDone({ err: true }); }, MMD_MS);      // the frame is stuck: a new one for the next
  mmdUnwatch(mmd.job.text);      // a new draw of this text is a new test
  mmdMark(mmd.job.text, true); mmd.job.marked = true; mmd.job.at = performance.now(); mmd.job.vis = mmd.vis;
  mmd.frame.contentWindow.postMessage({ id: mmd.job.id, text: mmd.job.text, theme: mmd.job.theme, auto: !mmd.job.tapped }, '*');      // '*': its origin is opaque
}
function mmdDrop() {
  if (mmd.frame) document.body.removeChild(mmd.frame);
  mmd.frame = null; mmd.ready = false;
}
// hit: { url, w, h } | { err } are kept; null = the frame never came up (offline ...): shown, not kept, so a later draw asks again
function mmdDone(hit) {
  var job = mmd.job;
  clearTimeout(mmd.timer);
  mmd.job = null;
  // A draw that took long may have stopped the page, also if it ended: that mark stays. Time the page was hidden does not count.
  if (job && job.marked && !((job.vis === mmd.vis ? performance.now() : mmd.hidAt) - job.at > MMD_SLOW_MS)) {
    if (hit && !hit.err) mmdWatch(job.text); else mmdMark(job.text, false);      // no picture to paint: done now
  }
  if (!hit) {
    mmdDrop();
    [job].concat(mmd.queue.splice(0)).forEach(function (j) { if (j) mmdApply(j.text, j.theme, { err: true }); });
    return;
  }
  mmd.cache.set(job.key, hit);
  if (mmd.cache.size > MMD_CACHE) mmd.cache.delete(mmd.cache.keys().next().value);
  mmdApply(job.text, job.theme, hit);
  mmdNext();
}
function mmdMessage(ev) {
  var d = ev.data, job = mmd.job;
  if (!mmd.frame || ev.source !== mmd.frame.contentWindow || !d) return;      // only our frame is heard
  if (d.ready === true) {
    if (d.bad) { mmd.dead = true; mmdDone(null); return; }
    if (!mmd.ready) { mmd.ready = true; if (job) mmdPost(); }
    return;
  }
  if (!job || job.done || d.id !== job.id) return;
  job.done = true;
  clearTimeout(mmd.timer);
  var url = '';
  try { if (typeof d.svg === 'string' && d.w > 0 && d.h > 0) url = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(d.svg); } catch (e) {}      // a lone surrogate
  if (!url) return mmdDone({ err: true });
  var probe = new Image();      // only an SVG the browser can decode replaces the source
  probe.onload = function () { if (mmd.job === job) mmdDone({ url: url, w: Number(d.w), h: Number(d.h) }); };
  probe.onerror = function () { if (mmd.job === job) mmdDone({ err: true }); };
  probe.src = url;
}
if (typeof window !== 'undefined' && window.addEventListener) window.addEventListener('message', mmdMessage);
if (typeof document !== 'undefined' && document.addEventListener) document.addEventListener('visibilitychange', function () { if (!mmd.job && !mmd.watch.size) return; mmd.vis++; if (document.hidden) mmd.hidAt = performance.now(); });
// light <-> dark: the drawn cards go back to source and are drawn again in the new theme
if (typeof window !== 'undefined' && window.matchMedia) {
  var mmdMedia = window.matchMedia('(prefers-color-scheme: dark)');
  if (mmdMedia && mmdMedia.addEventListener) mmdMedia.addEventListener('change', function () {
    mmdCards().forEach(function (card) {
      [].forEach.call(card.querySelectorAll('.mmd-pic,.mmd-src,.mmd-msg,.mmd-draw'), function (el) { card.removeChild(el); });
      card.classList.remove('mmd-ok', 'mmd-code', 'mmd-off'); card.removeAttribute('data-mmd');
    });
    mmdScan();
  });
}
function mmdToggle(btn) {
  var card = btn.parentNode, asSource = card.classList.toggle('mmd-code');
  if (asSource) mmd.asSource.set(mmdText(card), true); else mmd.asSource.delete(mmdText(card));
  btn.textContent = asSource ? 'Diagram' : 'Source';
}
// full screen: one finger pans, two pinch. The picture is resized, not scaled, so the SVG stays sharp. Back / Escape / Close leave.
function mmdFull(btn) {
  picClose();
  var small = btn.querySelector('img'), box = document.createElement('div'), img = document.createElement('img'), close = document.createElement('button');
  var w = Number(small.getAttribute('width')), h = Number(small.getAttribute('height')), s = 1, x = 0, y = 0, fit = 1, pts = new Map();
  box.className = 'mmdbox'; box.setAttribute('role', 'dialog'); box.setAttribute('aria-modal', 'true'); box.setAttribute('aria-label', 'Diagram');
  img.src = small.getAttribute('src'); img.alt = 'Diagram'; img.draggable = false;
  close.type = 'button'; close.textContent = 'Close';
  box.appendChild(img); box.appendChild(close); document.body.appendChild(box); picEl = box;
  function draw() { img.style.width = w * s + 'px'; img.style.height = h * s + 'px'; img.style.transform = 'translate(' + x + 'px,' + y + 'px)'; }
  fit = Math.min(box.clientWidth / w, box.clientHeight / h, 3);
  s = fit; x = (box.clientWidth - w * s) / 2; y = (box.clientHeight - h * s) / 2;
  draw();
  function mid() {
    var a = [], cx = 0, cy = 0;
    pts.forEach(function (p) { a.push(p); cx += p.x / pts.size; cy += p.y / pts.size; });
    return { x: cx, y: cy, d: a.length > 1 ? Math.hypot(a[0].x - a[1].x, a[0].y - a[1].y) : 0 };
  }
  box.addEventListener('pointerdown', function (e) {
    if (e.target === close) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    try { box.setPointerCapture(e.pointerId); } catch (err) {}
    e.preventDefault();
  });
  box.addEventListener('pointermove', function (e) {
    if (!pts.has(e.pointerId)) return;
    var was = mid();
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    var now = mid(), k = was.d && now.d ? Math.max(Math.min(fit, 1) / 2, Math.min(Math.max(8, fit * 8), s * now.d / was.d)) / s : 1;
    var r = box.getBoundingClientRect();
    x = now.x - r.left - (was.x - r.left - x) * k; y = now.y - r.top - (was.y - r.top - y) * k; s *= k;
    draw();
  });
  function up(e) { pts.delete(e.pointerId); }
  box.addEventListener('pointerup', up);
  box.addEventListener('pointercancel', up);
  box.addEventListener('gesturestart', function (e) { e.preventDefault(); });      // iOS: no page zoom
  box.addEventListener('keydown', function (e) { if (e.key === 'Escape') picBack(); });
  close.addEventListener('click', picBack);
  try { history.pushState({ pic: 1 }, ''); } catch (e) {}
  close.focus();
}

function register() {
  if (registering) return registering;
  if (!creds.session_id) { creds.session_id = randomId(); creds.token = ''; save(creds); }
  registering = api('POST', '/v1/register', { session: SESSION, session_id: creds.session_id, chat: true, poll_wait_s: 0 }).then(function (r) {
    registering = null;
    if (r.status === 200) { creds.token = r.body.token; me = r.body.node; fatal = ''; save(creds); return true; }
    if (r.status === 403) fatal = 'This device is not on the hub allowlist (hub.json nodes). Ask the owner to add it.';
    else if (r.status === 409) fatal = 'The chat session name is held by another browser or an old login. Retrying...';
    else if (r.status === 0) fatal = 'Cannot reach the hub.';
    else fatal = 'Register failed: ' + (r.body.message || r.status);
    return false;
  });
  return registering;
}

// Run an authenticated call; on a stale token register again once and retry.
function authed(method, path, body, raw, opts) {
  var go = function () { return api(method, path, body, raw, opts); };
  var first = creds.token ? go() : register().then(function (ok) { return ok ? go() : { status: -1, body: {} }; });
  return first.then(function (r) {
    var stale = r.status === 401 && !(r.body && r.body.error === 'approval_refused') || r.status === 404 && r.body.error === 'unknown_session' || r.status === 409 && r.body.error === 'superseded';
    if (!stale) return r;
    return register().then(function (ok) { return ok ? go() : { status: -1, body: {} }; });
  });
}

// A poller is a peer that answers on a timer (a behavior job, every 5 min), not a live session. Only evidence counts, never the
// session name: a behavior-digest/v1 card was parsed from the peer (thread) or is its last message in the list, or our own
// behavior-select/v1 reply is the last message sent to it (pollerSeen: remembered while the page is open). The phone only knows
// last_seen from the peer list: there is no "collected" ack from the poller.
var pollerSeen = {};
function isPoller(addr) { return !!pollerSeen[addr]; }
function pollerPreview(t) { return !!t && !!t.last_text && (t.last_dir === 'out' ? /(^|\n)\s*\x60\x60\x60\s*behavior-select\/v1/ : /(^|\n)\s*\x60\x60\x60\s*behavior-digest\/v1/).test(String(t.last_text)); }
function pollerLabel(p) { return 'polls every 5 min' + (p && p.last_seen ? ' · seen ' + ago(p.last_seen) : ''); }
function ago(ms) {
  var s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 45) return 'just now';
  if (s < 3600) return Math.round(s / 60) + ' min ago';
  if (s < 86400) return Math.round(s / 3600) + ' h ago';
  return Math.round(s / 86400) + ' d ago';
}
function clock(ms) {
  var d = new Date(ms), n = new Date();
  var hm = (d.getHours() < 10 ? '0' : '') + d.getHours() + ':' + (d.getMinutes() < 10 ? '0' : '') + d.getMinutes();
  if (d.toDateString() === n.toDateString()) return hm;
  return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + hm;
}
function short(s, n) { s = String(s || ''); return s.length > n ? s.slice(0, n) + '…' : s; }
// a card preview is one plain line: the markdown signs go before the text is cut
function plainMd(s) {
  return String(s || '').replace(/\|(\s*:?-+:?\s*\|)+/g, ' ').replace(/(^|\n)\s*>\s?/g, '$1')
    .replace(/(^|\s)(#{1,6}|\[[ xX]\])(?=\s)/g, '$1').replace(/\*\*|\x60/g, '').replace(/\|/g, ' ').replace(/\s+/g, ' ').trim();
}
// "Queued · sends 23:10": a session that hit its usage limit holds what it is sent until the limit resets
function sendsAt(at) { return at ? 'sends ' + clock(at) : 'sends when the limit resets'; }
function queuedLabel(at) { return 'Queued · ' + sendsAt(at); }

// ---- offline cache ----
// The last home list and the last few threads this phone looked at, kept in localStorage so a cold start without a network still
// paints something. Nothing here is a credential: peers, threads, sessions and the node name only (token / session_id are dropped).
// Writes are throttled per kind; a cache that is too big loses its oldest thread first, then everything but the list.
var CACHE_KEY = 'meshchat.cache.v1', CACHE_MAX = 300000, CACHE_ENTRIES = 40, CACHE_THREADS = 5, CACHE_MS = 2000;
var cache = null;                   // the parsed cache: { v, at, list: { threads, peers, sess, me }, th: { peer: { at, entries } }, order }
var cacheWr = { list: 0, th: {} };  // when the list and each thread were last written (throttle)
var offlineAt = 0;                  // ms of the last live home list, named by the banner when the network is gone
var signedOut = false;              // sign-out started: nothing is written to the cache again (a tick that lands after the wipe)
var offlineShown = false;           // the offline banner (the last live tick failed, or the start read the cache)

function netDown() { return typeof navigator !== 'undefined' && !!navigator && navigator.onLine === false; }
function cacheClean(v) {
  if (Array.isArray(v)) return v.map(cacheClean);
  if (!v || typeof v !== 'object') return v;
  var o = {};
  for (var k in v) {
    if (!Object.prototype.hasOwnProperty.call(v, k) || k === 'token' || k === 'session_id') continue;
    o[k] = cacheClean(v[k]);
  }
  return o;
}
function cacheNow() { return cache && cache.v === 1 ? cache : (cache = { v: 1, at: 0, list: { threads: [], peers: [], sess: {}, me: null }, th: {}, order: [] }); }
// serialize under the size cap; null when it cannot be serialized
function cacheFit(c) {
  var s;
  try { s = JSON.stringify(c); } catch (e) { return null; }
  while (s.length > CACHE_MAX && c.order.length) {
    delete c.th[c.order.pop()];
    try { s = JSON.stringify(c); } catch (e) { return null; }
  }
  if (s.length > CACHE_MAX && c.list.threads.length > 100) {
    c.list.threads = c.list.threads.slice(0, 100);
    try { s = JSON.stringify(c); } catch (e) { return null; }
  }
  if (s.length > CACHE_MAX) {
    c.th = {}; c.order = [];
    try { s = JSON.stringify(c); } catch (e) { return null; }
  }
  return s;
}
function cacheStore() {
  if (!cache) return false;
  var s = cacheFit(cache);
  if (s === null) { cache = null; try { localStorage.removeItem(CACHE_KEY); } catch (e) {} return false; }
  try { localStorage.setItem(CACHE_KEY, s); return true; }
  catch (e) { cache = null; try { localStorage.removeItem(CACHE_KEY); } catch (e2) {} return false; }      // quota: give up
}
// null when there is no storage or the entry is corrupt (a corrupt one is removed)
function cacheRead() {
  var raw = null;
  try { raw = localStorage.getItem(CACHE_KEY); } catch (e) { return null; }
  if (!raw) return null;
  var c = null;
  try { c = JSON.parse(raw); } catch (e) { c = null; }
  if (!c || typeof c !== 'object' || c.v !== 1 || !c.list || typeof c.list !== 'object' ||
      !Array.isArray(c.list.threads) || !Array.isArray(c.list.peers) || !c.th || typeof c.th !== 'object' || !Array.isArray(c.order)) {
    cache = null;
    try { localStorage.removeItem(CACHE_KEY); } catch (e) {}
    return null;
  }
  cache = c;
  return c;
}
function cacheWriteList() {
  if (signedOut) return;
  var t = Date.now();
  offlineAt = t;      // the list is live now: the banner names this when the network goes away
  if (t - cacheWr.list < CACHE_MS) return;
  cacheWr.list = t;
  try {
    var c = cacheNow();
    c.list = cacheClean({ threads: threads, peers: peers, sess: sess, me: me });
    c.at = t;
    cacheStore();
  } catch (e) {}
}
// the fields the thread renderer reads; texts cut, attachments without their bytes
function cacheEntry(e) {
  var o = {};
  if (!e || typeof e !== 'object') return o;
  ['id', 'dir', 'at', 'text', 'state', 'reply_to', 'files', 'idem', 'atts'].forEach(function (k) { if (e[k] !== undefined) o[k] = e[k]; });
  ['text', 'body'].forEach(function (k) { if (typeof o[k] === 'string' && o[k].length > 4000) o[k] = o[k].slice(0, 4000); });
  if (Array.isArray(o.atts)) o.atts = o.atts.map(function (a) {
    var b = {};
    if (a && typeof a === 'object') ['n', 'name', 'size', 'type'].forEach(function (k) { if (a[k] !== undefined) b[k] = a[k]; });
    return b;
  });
  return o;
}
function cacheThread(p) { return cache && cache.th && cache.th[p] && Array.isArray(cache.th[p].entries) ? cache.th[p] : null; }
function cacheThreadAt(p) { var c = cacheThread(p); return c && typeof c.at === 'number' ? c.at : 0; }
function cacheWriteThread(p, list) {
  if (signedOut) return;
  var t = Date.now();
  if (t - (cacheWr.th[p] || 0) < CACHE_MS) return;
  cacheWr.th[p] = t;
  try {
    var c = cacheNow();
    c.th[p] = { at: t, entries: (list || []).slice(-CACHE_ENTRIES).map(cacheEntry) };
    c.order = [p].concat(c.order.filter(function (x) { return x !== p; })).slice(0, CACHE_THREADS);
    for (var k in c.th) if (Object.prototype.hasOwnProperty.call(c.th, k) && c.order.indexOf(k) < 0) delete c.th[k];
    cacheStore();
  } catch (e) {}
}
// sign out: no cached threads on a phone that is no longer signed in, and no shell of this app left in Cache Storage
function offlineClear() {
  cache = null; cacheWr = { list: 0, th: {} }; offlineAt = 0; offlineShown = false;
  try { localStorage.removeItem(CACHE_KEY); } catch (e) {}
  var p = null;
  try {
    if (typeof caches !== 'undefined' && caches && typeof caches.keys === 'function' && typeof caches.delete === 'function') {
      p = caches.keys().then(function (keys) {
        return Promise.all((keys || []).filter(function (k) { return k.indexOf('mesh-shell-') === 0; }).map(function (k) { return caches.delete(k); }));
      }).catch(function () {});
    }
  } catch (e) { p = null; }
  try {
    var sw = typeof navigator !== 'undefined' && navigator ? navigator.serviceWorker : null;
    if (sw && sw.controller && sw.controller.postMessage) sw.controller.postMessage({ type: 'clear-shell' });
  } catch (e) {}
  return Promise.resolve(p).catch(function () {});
}

function nearBottom() { return view.scrollHeight - view.scrollTop - view.clientHeight < 80; }

// Jump to latest: a round button over the thread / an agent's feed while the view is scrolled away from the bottom, with the
// number of messages (activity events in an agent's feed) that came in since. It is hidden at the bottom and on every other screen.
var jumpBtn = $('jump'), jumpNum = $('jumpn');
var jumpN = 0;                  // new items since the user scrolled away
var jumpCtx = '';               // which feed jumpIds / jumpSeq belong to
var jumpIds = Object.create(null);
var jumpSeq = 0;
function jumpUpdate() {
  var on = !!peer && (screen === 'feed' || screen === 'agent') && !(pick && pick.to === peer) && !nearBottom();
  if (!on) jumpN = 0;
  jumpBtn.hidden = !on;
  jumpNum.hidden = !jumpN;
  jumpNum.textContent = jumpN > 99 ? '99+' : String(jumpN || '');
  if (on && view.getBoundingClientRect) jumpBtn.style.bottom = 'calc(' + Math.max(12, Math.round(innerHeight - view.getBoundingClientRect().bottom) + 12) + 'px + ' + (composer.hidden ? 'env(safe-area-inset-bottom)' : '0px') + ')';
}
function jumpReset() { jumpN = 0; jumpCtx = ''; jumpBtn.hidden = true; jumpNum.hidden = true; }      // a route change: the next feed render shows it again if it is needed
// Called by a feed render with the bottom check it made before redrawing: counts what is new since the last render while the user was away.
function jumpCount(ctx, stick, fresh) {
  if (jumpCtx !== ctx) { jumpCtx = ctx; jumpN = 0; return; }       // the first render of a feed only sets the baseline
  if (stick) jumpN = 0; else jumpN += fresh;
}
view.addEventListener('scroll', jumpUpdate, { passive: true });
// A thread at its end stays there when a picture gets its size (a load event, which does not bubble), unless he scrolled away.
var feedStuck = -1;      // the scroll position of "at the end", -1 = he is somewhere else
function keepEnd() {
  if (feedStuck >= 0 && peer && screen === 'feed' && Math.abs(view.scrollTop - feedStuck) < 2) { view.scrollTop = view.scrollHeight; feedStuck = view.scrollTop; }
  else if (peer && screen === 'feed' && freshAtLine()) freshShow(true);
  jumpUpdate();
}
view.addEventListener('load', keepEnd, true);
view.addEventListener('scroll', function () {
  if (nearBottom()) feedStuck = view.scrollTop;
  else if (Math.abs(view.scrollTop - feedStuck) >= 2) feedStuck = -1;
}, { passive: true });
// the on-screen keyboard resizes the visual viewport without a scroll of the view: the button follows the composer
if (typeof window !== 'undefined' && window.addEventListener) window.addEventListener('resize', keepEnd);
if (typeof visualViewport !== 'undefined' && visualViewport && visualViewport.addEventListener) visualViewport.addEventListener('resize', keepEnd);
// A tap brings the latest message element (the last child of the thread / feed) into view, then makes sure the very end is shown.
jumpBtn.addEventListener('click', function () {
  var last = view.querySelector ? view.querySelector('.msgs > :last-child') : null;
  if (last && last.scrollIntoView) last.scrollIntoView({ block: 'end' });
  view.scrollTop = view.scrollHeight; jumpN = 0; jumpUpdate();
});

// A row is keyed by the hub's phone key p.peer (node/name, or node/@conversation_id when several live sessions share the name), else by the record address.
function pkey(p) { return p.peer || p.address; }
// an ask's sender ("<node>/<session>"), both the hub's two forms
function askFrom(a) { return String(a.from || (a.from_node && a.from_session ? a.from_node + '/' + a.from_session : '')); }
// the home list's "Needs attention" group moves with the open asks (and the ones marked gone), not only with the counts
function attentionSig() {
  return asks.list.filter(function (a) { return a && a.kind === 'ask' && a.status === 'open'; })
    .map(function (a) { return String(a.ask_id) + ':' + (a.group || '') + ':' + (a.blocking === true ? 1 : 0) + ':' + askFrom(a); }).join(',') + '|' + Object.keys(asks.gone).join(',');
}
function peerRec(key) { return peers.filter(function (x) { return pkey(x) === key; })[0]; }
// A pin is kept under a stable alias: the conversation id, which survives the node/name <-> node/@cid key flip.
function pinAliasOf(p) { return p.conversation_id ? p.node + '/@' + p.conversation_id : pkey(p); }

// A session was renamed (the hub says so): what this phone keeps under the old key goes to the new one, and an open thread
// follows without a reload, with its unsent text and attachments.
var followTo = null;
function followMove(from, to) {
  if (!from || !to || from === to) return;
  if (peer === from) { draftKeep(); draftShown = input.value; }
  var d = drafts[from];
  if (d) {
    var dr = peerRec(to), c = d.c || (dr && dr.conversation_id ? pinAliasOf(dr) : ''), o = drafts[to];
    delete drafts[from];
    // a draft another conversation left under the new name goes to its own key, never into this text
    if (o && o.c && c && o.c !== c) { var m = drafts[o.c]; drafts[o.c] = m && m.t !== o.t ? { t: m.t + '\n' + o.t, at: o.at, c: o.c } : o; o = null; }
    drafts[to] = { t: o && o.t !== d.t ? d.t + '\n' + o.t : d.t, at: Math.max(d.at, o ? o.at : 0), c: c };
    draftSave();
  }
  if (pinList().indexOf(from) >= 0) {
    var r = peerRec(to), alias = r ? pinAliasOf(r) : to;
    creds.pins = pinList().map(function (a) { return a === from ? alias : a; }).filter(function (a, i, l) { return l.indexOf(a) === i; });
    save(creds);
  }
  outbox.concat(outDone).forEach(function (e) { if (e.to === from) { e.to = to; if (outbox.indexOf(e) >= 0) outSave(e); } });
  if (peer !== from) return;
  followTo = to;
  location.replace('#/peer/' + encodeURIComponent(to) + location.hash.replace(/^#\/peer\/[^\/]+/, ''));
}

// one unsent text per thread, kept on this phone (20 threads, 7 days)
var DRAFT_KEY = 'meshchat.drafts.v1', drafts = {};
try { drafts = JSON.parse(localStorage.getItem(DRAFT_KEY)) || {}; } catch (e) {}
function draftSave() {
  var old = Date.now() - 7 * 86400000, keep = {};
  Object.keys(drafts).filter(function (k) { return drafts[k] && drafts[k].at > old; }).sort(function (a, b) { return drafts[b].at - drafts[a].at; }).slice(0, 20).forEach(function (k) { keep[k] = drafts[k]; });
  drafts = keep;
  try { localStorage.setItem(DRAFT_KEY, JSON.stringify(drafts)); } catch (e) {}
}
draftSave();
// another tab wrote: go on from its map, a save here must not erase what was typed there
window.addEventListener('storage', function (e) { if (e.key === DRAFT_KEY) try { drafts = JSON.parse(e.newValue) || {}; } catch (x) {} });
// the key of a thread flips between node/name and node/@conversation (a name shared or freed): c keeps the second one
function draftKey(to) {
  var r = peersLive ? peerRec(to) : null, a = r ? pinAliasOf(r) : to, d = drafts[to];
  // not a draft another conversation left under this name; until the live list is there nobody can tell, so that one waits
  if (d && (!d.c || (d.u && !peersLive) || d.c === a || (peersLive && (!r || !r.conversation_id)))) return to;      // u: written here before the list
  return Object.keys(drafts).filter(function (k) { return k !== to && (k === a || drafts[k].c === a); })[0] || '';
}
function draftGet(to) { var k = draftKey(to); return k ? drafts[k].t : ''; }
function draftPut(to, text) {
  if (!to) return;
  var k = draftKey(to), r = peerRec(to), c = r && r.conversation_id ? pinAliasOf(r) : k ? drafts[k].c : '';
  if (k) delete drafts[k];
  if (String(text || '').trim()) {
    var o = drafts[to];
    // still there = it was not in the composer (another conversation's, or unconfirmed): it moves to its own key
    if (o) { var m = drafts[o.c]; drafts[o.c] = m && m.t !== o.t ? { t: m.t + '\n' + o.t, at: o.at, c: o.c } : o; }
    drafts[to] = { t: String(text), at: Date.now(), c: c };
    if (!peersLive) drafts[to].u = 1;
  } else if (!k) return;
  draftSave();
}
// leaving a thread: an empty composer says nothing (the list may have connected a draft to this thread only now)
// (an untouched fill of the page's own is stored already, and may be older than what another tab wrote since)
var draftShown = null;      // what the page itself put in the composer on opening the thread; null once the owner types
function draftKeep() { if (input.value !== draftShown && String(input.value || '').trim()) draftPut(peer, input.value); }
// a live list arrived: the draft of this thread may only now be known, or be another conversation's by now
function draftFill() {
  peersLive = true;
  // written before the list (u): what he typed and still sees belongs to the conversation the list names now; the rest keeps its tag
  var early = Object.keys(drafts).filter(function (k) { return drafts[k].u; });
  early.forEach(function (k) {
    var r = k === peer && draftShown === null && input.value === drafts[k].t && peerRec(k);
    if (r && r.conversation_id) drafts[k].c = pinAliasOf(r);
    delete drafts[k].u;
  });
  if (early.length) draftSave();
  if (!peer || input.value !== draftShown) return;      // never over text written since
  var t = draftGet(peer);
  if (t !== draftShown) { input.value = draftShown = t; growInput(); }
}
function isPinned(p, pins) { return pins.indexOf(pkey(p)) >= 0 || pins.indexOf(pinAliasOf(p)) >= 0; }
// the session name with its " ·k" suffix (k = label_k > 1), as HTML; name and suffix come from the hub / a peer, so escaped
function labelHtml(name, k) { return escapeHtml(name) + (k > 1 ? ' &middot;' + escapeHtml(k) : ''); }
// a small stable tint for the row avatar: the sum of the name's char codes, modulo 5 (t0..t4)
function avTint(name) {
  var s = String(name || ''), n = 0;
  for (var i = 0; i < s.length; i++) n += s.charCodeAt(i);
  return 't' + (n % 5);
}
// the name the owner gave the session from this phone wins; the address name stays in the grey line
function sessName(p) { return p.display_name ? escapeHtml(p.display_name) : labelHtml(p.session, p.label_k); }
function peerNameHtml(key) { var p = peerRec(key); return p && p.session ? sessName(p) : escapeHtml(key.split('/')[1] || key); }
function peerWhere(key) { var p = peerRec(key); return key.split('/')[0] + (p && p.display_name ? '/' + p.session : ''); }

// The home list filter chips: All / Running / Needs attention / Unread, kept on this phone only.
var HOME_FILTERS = ['all', 'run', 'attn', 'unread'];
function homeFilterGet() {
  var v = '';
  try { v = String(localStorage.getItem('mesh.homeFilter') || ''); } catch (e) { v = ''; }
  return HOME_FILTERS.indexOf(v) >= 0 ? v : 'all';
}
function homeFilterSet(v) { try { localStorage.setItem('mesh.homeFilter', v); } catch (e) {} }
var homeFilter = homeFilterGet();
function homeChipsHtml(runN, attnN, unreadN) {
  var defs = [['all', 'All', -1], ['run', 'Running', runN], ['attn', 'Needs attention', attnN], ['unread', 'Unread', unreadN]];
  return defs.map(function (d) {
    var on = homeFilter === d[0], count = d[2] > 0 ? ' ' + d[2] : '';
    return '<button class="fchip' + (on ? ' on' : '') + '" data-fchip="' + d[0] + '" type="button" aria-pressed="' + (on ? 'true' : 'false') + '">' + escapeHtml(d[1]) + count + '</button>';
  }).join('');
}

function renderList() {
  if (asksView) { renderAsksSoft(); return; }
  if (isRemote() && !todo.loaded && !todo.loading) loadTodos();      // the Todo tile's open count
  var own = me ? me + '/' + SESSION : '';
  var byPeer = {};
  threads.forEach(function (t) { byPeer[t.peer] = t; });
  var rows = peers.filter(function (p) { return !p.chat && p.address !== own && p.session !== 'agentd'; });
  var known = {};
  rows.forEach(function (p) { known[pkey(p)] = true; });
  threads.forEach(function (t) { if (!known[t.peer] && t.peer.split('/')[1] !== 'agentd') rows.push({ address: t.peer, peer: t.peer, node: t.peer.split('/')[0], session: t.peer.split('/')[1] || '', online: false, last_seen: 0 }); });
  var merges = ctlMerge();      // a live agentd session shows as its own peer's row, not under "Started from here"
  // latest message first (terminal activity or chat); last_seen is a heartbeat, so it only breaks ties
  function msgAt(p) { var t = byPeer[pkey(p)], a = sess[pkey(p)]; return Math.max(a ? a.activity_at || 0 : 0, t ? t.last_at || 0 : 0); }
  function lastAt(p) { return Math.max(msgAt(p), p.last_seen || 0); }
  function byRecent(a, b) { return (msgAt(b) - msgAt(a)) || ((b.last_seen || 0) - (a.last_seen || 0)); }
  var pins = pinList();
  // a session the owner is needed by: an open ask of it, a question it waits on that is not a dialog this phone opened,
  // or a blocked task (GET /v1/chat/sessions sends tasks_blocked). Only a live session: an ended one can do nothing with the attention, so it
  // goes to Older sessions; its open asks stay in the Inbox
  var need = {};
  function needOf(p) {
    var a = sess[pkey(p)], keys = [pkey(p), p.address, p.node + '/' + p.session], list = [];
    asks.list.forEach(function (x) {
      if (x && x.kind === 'ask' && x.status === 'open' && !asks.gone[String(x.ask_id)] && keys.indexOf(askFrom(x)) >= 0) list.push(x);
    });
    var wait = !!(a && a.status === 'waiting' && p.online && !/^dialog/i.test(String(a.waiting_for || '')));
    var blocked = a && Number(a.tasks_blocked) > 0 ? Number(a.tasks_blocked) : 0;
    return { list: list, wait: wait, blocked: blocked, blocking: list.some(function (x) { return x.blocking === true || x.group === 'blocking'; }) };
  }
  // blocking asks first, then other asks, then waiting, then blocked tasks; ties by the latest message
  function needRank(n) { return n.blocking ? 0 : n.list.length ? 1 : n.wait ? 2 : 3; }
  var attention = !olderView ? rows.filter(function (p) { if (!p.online && !merges.byPeer[pkey(p)]) return false; var n = needOf(p); if (!n.list.length && !n.wait && !n.blocked) return false; need[pkey(p)] = n; return true; })
    .sort(function (a, b) { return (needRank(need[pkey(a)]) - needRank(need[pkey(b)])) || byRecent(a, b); }) : [];
  // the chips count every row before any group is filtered (attention rows included)
  function homeRunning(p) {
    var k = pkey(p), mg = merges.byPeer[k], a = sess[k];
    return !!(mg && mg.s.status === 'running') || !!(p.online && a && a.status === 'busy') || !!(a && Number(a.agents_running) > 0);
  }
  function homeAttn(p) { return !!need[pkey(p)]; }
  function homeUnread(p) { var t = byPeer[pkey(p)]; return !!(t && Number(t.unread) > 0); }
  var allRows = rows;
  var runN = allRows.filter(homeRunning).length, attnN = attention.length, unreadN = allRows.filter(homeUnread).length;
  if (attention.length) rows = rows.filter(function (p) { return !need[pkey(p)]; });
  var pinned = rows.filter(function (p) { return isPinned(p, pins); }).sort(byRecent);
  rows = rows.filter(function (p) { return !isPinned(p, pins); });
  var on = rows.filter(function (p) { return p.online || merges.byPeer[pkey(p)]; }).sort(byRecent);      // a merged session is live: it is listed online
  var older = rows.filter(function (p) { return !p.online && !merges.byPeer[pkey(p)]; }).sort(byRecent);      // every offline session lives on the #/older page
  var fAttn = attention, fPinned = pinned, fOn = on, fOlder = older;
  if (homeFilter !== 'all') {
    var keep = homeFilter === 'run' ? homeRunning : homeFilter === 'attn' ? homeAttn : homeUnread;
    fAttn = attention.filter(keep); fPinned = pinned.filter(keep); fOn = on.filter(keep); fOlder = older.filter(keep);
  }
  function row(p, attn) {
    var t = byPeer[pkey(p)], a = sess[pkey(p)], n = need[pkey(p)], mg = merges.byPeer[pkey(p)];
    if (pollerPreview(t)) pollerSeen[pkey(p)] = true;
    // a live session: the task it works on, else what it said last; never the owner's own message
    var live = p.online || !!mg;
    var now1 = live ? (a && (a.task || a.agent_text)) || (t && t.last_dir !== 'out' && t.last_text) || 'online' : '';
    var sub = live ? short(plainMd(now1), 140) : t && t.last_text ? (t.last_dir === 'out' ? 'You: ' : '') + short(plainMd(t.last_text), 140) : a && a.last_text ? short(plainMd(a.last_text), 140) : (p.online ? 'online' : (p.last_seen ? 'seen ' + ago(p.last_seen) : 'offline'));
    var badge = t && t.unread ? '<span class="badge">' + escapeHtml(t.unread) + '</span>' : '';
    var st = p.online && a && a.status === 'limited' ? '<span class="chip lim">' + escapeHtml(queuedLabel(a.limit_resets_at)) + '</span>'
      : p.online && a && a.status ? '<span class="chip' + (a.status === 'busy' || a.status === 'waiting' ? ' busy' : '') + '">' + escapeHtml(a.status) + '</span>' : '';
    if (a) st += agentsInd(a.agents_running, 'chip ') + panelInd(a.panel, 'chip ');
    if (n) {
      if (n.list.length) st += '<span class="chip need">' + escapeHtml(n.list.length) + (n.list.length === 1 ? ' ask' : ' asks') + '</span>';
      else if (n.wait) st += '<span class="chip need">needs you</span>';
      if (n.blocked) st += '<span class="chip need">' + escapeHtml(n.blocked) + ' blocked</span>';
    }
    var when = lastAt(p) ? escapeHtml(p.node) + ' &middot; ' + escapeHtml(ago(lastAt(p))) : escapeHtml(p.node);
    var poll = !p.online && isPoller(pkey(p)) ? ' &middot; polls every 5 min' : '';
    var avName = p.session || p.address || '';
    var avLetter = avName ? String(avName).charAt(0).toUpperCase() : '?';
    var stCls = !p.online ? 'off' : (a && (a.status === 'busy' || a.status === 'waiting') ? 'busy' : 'on');
    var av = '<span class="av ' + avTint(avName) + '">' + escapeHtml(avLetter) + '<i class="st ' + stCls + '"></i></span>';
    var main = '<div class="rowtop"><span class="name">' + (isPinned(p, pins) ? '&#128204; ' : '') + (p.session ? sessName(p) : escapeHtml(p.address)) +
      (mutedKeys.indexOf(pkey(p)) >= 0 ? ' &#128277;' : '') + '</span></div>' +
      '<div class="prev sub">' + (p.display_name ? escapeHtml(p.session) + ' &middot; ' : '') + escapeHtml(sub) + poll + '</div>' +
      '<div class="pills">' + st + badge + '<span class="time">' + when + '</span></div>';
    var cls = (attn === true ? ' attn' : '') + (p.online ? '' : ' off');
    if (mg) {
      var mk = mg.node + '|' + mg.s.id;
      return '<div class="row mrg' + cls + '">' + av +
        '<button class="rowmain" data-peer="' + escapeHtml(pkey(p)) + '" type="button">' + main + '</button>' +
        '<button class="stopbtn' + (stopArm === mk ? ' arm' : '') + '" data-stop="' + escapeHtml(mk) + '" type="button">' + (stopArm === mk ? 'Tap to stop' : 'Stop') + '</button></div>';
    }
    if (p.online && p.session_id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(p.session_id) && p.node && ctlHasAgentd(p.node)) {
      var tk = 't|' + p.node + '|' + p.session_id;
      return '<div class="row mrg' + cls + '">' + av +
        '<button class="rowmain" data-peer="' + escapeHtml(pkey(p)) + '" type="button">' + main + '</button>' +
        '<button class="stopbtn' + (stopArm === tk ? ' arm' : '') + '" data-stop="' + escapeHtml(tk) + '" type="button">' + (stopArm === tk ? 'Tap to stop' : 'Stop') + '</button></div>';
    }
    return '<button class="row' + cls + '" data-peer="' + escapeHtml(pkey(p)) + '" type="button">' + av + '<span class="rowmain">' + main + '</span></button>';
  }
  var html = '';
  if (olderView) {
    var q = String(filterEl.value || '').trim().toLowerCase();
    var hits = older.filter(function (p) { return !q || (p.session + ' ' + (p.display_name || '') + ' ' + p.node + ' ' + pkey(p)).toLowerCase().indexOf(q) >= 0; });
    html += hits.length ? '<div class="grp">' + hits.map(row).join('') + '</div>' : '<div class="banner">' + (older.length ? 'No older session matches.' : 'No offline sessions.') + '</div>';
    hopSync(view);
    stillDots();
    view.innerHTML = html;
    title.textContent = 'Older sessions';
    return;
  }
  var offl = offlineShown && offlineAt ? offlineAt : 0;
  if (fatal && !(offl && fatal === 'Cannot reach the hub.')) html += '<div class="banner bad">' + escapeHtml(fatal) + '</div>';
  if (offl) html += '<div class="banner offl">offline &middot; last updated ' + escapeHtml(clock(offl)) + '</div>';
  html += balHtml();
  html += nightBannerHtml();
  // the balance line comes before the tiles: the home order test keeps data-bal before data-new
  var tiles = '';
  tiles += asksRowHtml();
  if (isRemote()) tiles += todoTileHtml();
  if (isRemote()) tiles += '<button class="tile" data-search="1" type="button" aria-label="Search"><svg class="i l" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg><span class="tlab">Search</span></button>';
  if (isRemote()) tiles += newTileHtml();
  if (tiles) html += '<div class="tiles">' + tiles + '</div>';
  html += ctlHtml();
  html += '<div class="fchips">' + homeChipsHtml(runN, attnN, unreadN) + '</div>';
  if (homeFilter === 'all') {
    if (attention.length) html += '<h2>Needs attention <span class="n">' + attention.length + '</span></h2><div class="grp">' + attention.map(function (p) { return row(p, true); }).join('') + '</div>';
    if (pinned.length) html += '<h2>Pinned</h2><div class="grp">' + pinned.map(row).join('') + '</div>';
    // no Online section when its sessions all sit in Needs attention / Pinned above (the banner would contradict their green dots)
    var onElsewhere = attention.concat(pinned).some(function (p) { return p.online; });
    if (on.length || !onElsewhere) html += '<h2>Online (' + on.length + ')</h2>';
    if (on.length || !onElsewhere) html += on.length ? '<div class="grp">' + on.map(row).join('') + '</div>' : viewStale ? '<div class="banner">Loading...</div>' : '<div class="banner">No Claude Code session is online. Sessions show up here while their mesh MCP server is running.</div>';
    if (older.length) {
      var newest = Math.max.apply(null, older.map(lastAt));
      html += '<div class="grp"><button class="row" data-older="1" type="button"><span class="rowmain"><div class="name">Older sessions (' + older.length + ') &rsaquo;</div><div class="sub">' + (newest ? 'latest ' + escapeHtml(ago(newest)) : 'offline') + '</div></span></button></div>';
    }
  } else if (!fAttn.length && !fPinned.length && !fOn.length && !fOlder.length) {
    html += '<div class="banner">Nothing matches this filter.</div>';
  } else {
    if (fAttn.length) html += '<h2>Needs attention <span class="n">' + fAttn.length + '</span></h2><div class="grp">' + fAttn.map(function (p) { return row(p, true); }).join('') + '</div>';
    if (fPinned.length) html += '<h2>Pinned</h2><div class="grp">' + fPinned.map(row).join('') + '</div>';
    if (fOn.length) html += '<h2>Online (' + fOn.length + ')</h2><div class="grp">' + fOn.map(row).join('') + '</div>';
    if (fOlder.length) html += '<h2>Older sessions (' + fOlder.length + ')</h2><div class="grp">' + fOlder.map(row).join('') + '</div>';
  }
  html += '<div class="routelbl">' + escapeHtml(routeText()) + '</div>';
  html += '<div class="ver" data-ver="1">' + escapeHtml(verText()) + '</div>';
  if (typeof REMOTE !== 'undefined') html += '<div class="signrow"><button id="logout" class="signout" type="button" data-signout="1">Sign out</button></div>';
  hopSync(view);
  stillDots();
  view.innerHTML = html;
  title.innerHTML = 'Mesh chat' + (me ? '<small>' + escapeHtml(me) + '/' + SESSION + '</small>' : '');
}

// ---- Search: sessions, this phone's messages and the reports that hold the query (hub GET /v1/chat/search) ----
// Every string of an answer is text a session or an agent wrote: titles, snippets too, all go through escapeHtml.

var searchQ = '';              // the text in the search field
var searchGen = 0;             // a late answer of a search that is no longer current is ignored
var searchTimer = null;        // the 300 ms debounce after typing
var searchState = null;        // { q, load, err, data } of the query on screen
var searchRes = null;          // the results container of the screen (#searchres)
var SEARCH_MS = 300;

function searchQuery() { return String(searchQ == null ? '' : searchQ).trim(); }

function searchHitsHtml(d, q) {
  var sessions = Array.isArray(d.sessions) ? d.sessions : [], messages = Array.isArray(d.messages) ? d.messages : [], reports = Array.isArray(d.reports) ? d.reports : [];
  var activity = Array.isArray(d.activity) ? d.activity : [];
  var html = '';
  if (sessions.length) {
    html += '<h2>Sessions (' + sessions.length + ')</h2><div class="grp">' + sessions.map(function (s) {
      var name = s.title || s.peer || '', letter = name ? String(name).charAt(0).toUpperCase() : '?';
      return '<button class="row" data-peer="' + escapeHtml(s.peer) + '" type="button"><span class="av ' + avTint(name) + '">' + escapeHtml(letter) + '</span><span class="rowmain"><div class="name">' + escapeHtml(s.title) +
        '</div><div class="sub">' + escapeHtml(s.sub) + '</div></span></button>';
    }).join('') + '</div>';
  }
  if (messages.length) {
    html += '<h2>Messages (' + messages.length + ')</h2><div class="grp">' + messages.map(function (m) {
      return '<button class="row" data-peer="' + escapeHtml(m.peer) + '" type="button"><span class="rowmain"><div class="name">' + peerNameHtml(m.peer) +
        ' <span class="sub">' + (m.dir === 'out' ? 'You' : 'Agent') + ' &middot; ' + escapeHtml(ago(m.at)) + '</span></div><div class="sub">' + escapeHtml(m.snippet) + '</div></span></button>';
    }).join('') + '</div>';
  }
  if (activity.length || d.activity_partial) {
    html += '<h2>Session text (' + activity.length + (d.activity_partial ? ', search stopped early' : '') + ')</h2><div class="grp">' + activity.map(function (a) {
      return '<button class="row" data-peer="' + escapeHtml(a.peer) + '" type="button"><span class="rowmain"><div class="name">' + peerNameHtml(a.peer) +
        ' <span class="sub">' + (a.role === 'user' ? 'Prompt' : 'Agent') + ' &middot; ' + escapeHtml(ago(a.at)) + '</span></div><div class="sub">' + escapeHtml(a.snippet) + '</div></span></button>';
    }).join('') + '</div>';
  }
  if (reports.length) {
    html += '<h2>Reports (' + reports.length + ')</h2><div class="grp">' + reports.map(function (r) {
      return '<button class="row" data-repopen="' + escapeHtml(r.report_id) + '" type="button"><span class="rowmain"><div class="name">' + escapeHtml(r.title) + '</div>' +
        '<div class="sub">' + (r.project ? escapeHtml(r.project) + ' &middot; ' : '') + escapeHtml(ago(r.at)) + '</div><div class="sub">' + escapeHtml(r.snippet) + '</div></span></button>';
    }).join('') + '</div>';
  }
  return html || '<div class="banner">Nothing found for "' + escapeHtml(q) + '"</div>';
}

function searchDraw() {
  if (!searchRes) return;
  var st = searchState;
  if (!st) searchRes.innerHTML = '<div class="banner">' + (searchQuery().length < 2 ? 'Type at least 2 characters' : 'Searching...') + '</div>';
  else if (st.load) searchRes.innerHTML = '<div class="banner">Searching...</div>';
  else if (st.err) searchRes.innerHTML = '<div class="banner bad">' + escapeHtml(st.err) + '</div><button class="startbtn" type="button" data-searchretry="1">Retry</button>';
  else searchRes.innerHTML = searchHitsHtml(st.data || {}, st.q);
}

function searchRun(q) {
  var g = ++searchGen, text = String(q == null ? '' : q).trim();
  searchState = { q: text, load: true, err: '', data: null };
  searchDraw();
  authed('GET', '/v1/chat/search?session=' + SESSION + '&q=' + encodeURIComponent(text)).then(function (r) {
    if (g !== searchGen || !searchView) return;      // a newer search, or the screen was left
    searchState.load = false;
    if (r.status === 200 && r.body && typeof r.body === 'object') searchState.data = r.body;
    else searchState.err = r.status === 503 ? 'The hub is offline.' : r.status === 400 && r.body && r.body.error === 'bad_query' ? 'Type 2 to 100 characters' : 'Search failed';
    searchDraw();
  });
}

// The field is a static element of the page: it is shown once per route entry and never re-rendered, so it keeps the focus
// while the results below it are redrawn.
function renderSearch(q) {
  title.textContent = 'Search';
  searchQ = String(q == null ? '' : q);
  searchEl.hidden = false;
  searchEl.value = searchQ;
  searchState = null; searchGen++;
  view.innerHTML = '<div id="searchres"></div>';
  searchRes = $('searchres');
  if (searchQuery().length >= 2) searchRun(searchQ);
  else { searchDraw(); if (!searchQ) { try { searchEl.focus(); } catch (e) {} } }
}

// ---- Inbox: questions and notes from agent sessions (hub/asks.js, docs/MOBILE.md "Asks"); passkey origin only ----
// Everything in an ask is text an agent wrote: it goes through escapeHtml, attribute values too, and the colour chip is a class.

var asksView = false;          // #/asks
var asks = { list: [], keep: {}, gone: {}, counts: { blocking: 0, open: 0, info: 0, answered: 0, orphan: 0, reports: 0, badge: 0 }, loaded: false, loading: false, again: false, err: '', busy: {}, msg: {}, drafts: {}, sent: {}, showAnswered: false, dirty: false,
  det: {}, sg: {}, signing: {},      // det: the folded Details of a signed ask is open; sg: its precomputed digest {state, digest, cfg}; signing: the passkey prompt is up
  pend: {}, change: {}, notify: {}, just: {}, justT: {}, hidden: {}, goneT: {},      // just: asks answered on this page (kept on screen as their receipt line for ASK_RECEIPT_MS, or until the route changes; justT: their dismiss timers); pend: a POST waiting out the undo delay; change: the Change form is open; notify: the consumed prompt is open
  sheet: false, timeSig: '',      // sheet: the Approve-all-recommended confirm sheet is open; timeSig: the countdown / age lines as last drawn (the tick redraws when they change)
  stale: false, loadAt: 0, focus: '', focusDone: '', focusTries: 0, focusTimer: null,
  tapFocus: '', focusFinal: false, lastOk: false, tapRedir: '' };      // tapFocus: the ask a NOTIFICATION TAP named (not the user's own navigation), judged once when the list is read
var asksGen = 0;               // a list load of an older generation (superseded by a resume, or hung while the app was suspended) is ignored when it lands
var ASKS_LOAD_MAX = 20000;     // a load in flight longer than this no longer blocks a new one
var ASK_FOCUS_WAIT = [1000, 2000, 5000];   // a tapped ask that is not in the list yet: read again after 1 s, 3 s, 8 s
var asksAc = null;             // AbortController of the asks event stream
var asksOk = false;            // the stream is up (it delivers the counts and the changes; the poll is the fallback)
var ASKS_RETRY_MIN = 2000, ASKS_RETRY_MAX = 60000;
var asksDelay = ASKS_RETRY_MIN; // the next reconnect waits this long, then doubles up to ASKS_RETRY_MAX; a connect resets it
var asksTimer = null;          // a reconnect is scheduled (ticks do not bypass the backoff)
var asksDead = false;          // 403: this device is not allowed, the stream is never retried
var asksCleared = false;       // the token was already dropped for a 401 / 404 / 409 since the last connect: register once, not on every retry
var awayS = { nodes: [], st: {}, at: 0, loaded: false };      // away switch per online agentd node: st[node] = { known, away, since, busy, err, mode: { known, night, perm, night_since, perm_since, busy, err, gone }, night: { active, id, started, shutdown, shutdown_at, gate, sessions, confirm, busy, err } }

// ---- the home-screen icon badge: the same n as the hub's counts.badge (open asks + unread reports, hub/notify.js) ----
// Only the remote app (a Home Screen install of the passkey origin) touches it; the promise is caught so a browser that
// refuses the badge never reaches the page. Calls are not de-duplicated: the worker may have moved the badge while the page was hidden.
function syncAppBadge() {
  try {
    if (!isRemote()) return;
    var nb = typeof navigator !== 'undefined' ? navigator : null;
    if (!nb || typeof nb.setAppBadge !== 'function') return;
    var n = Math.max(0, Number(asks.counts.badge) || 0);
    var pr = n > 0 ? nb.setAppBadge(n) : (typeof nb.clearAppBadge === 'function' ? nb.clearAppBadge() : nb.setAppBadge(0));
    if (pr && typeof pr.catch === 'function') pr.catch(function () {});
  } catch (e) {}
}
// back from the background the worker may have changed the badge: draw the page's count again. Hidden (or pagehide): POST an
// answer still waiting out its undo delay at once (the page may be frozen before the timer fires).
if (typeof document !== 'undefined' && document.addEventListener) document.addEventListener('visibilitychange', function () { if (document.hidden) { draftKeep(); seenPut(peer); askFlushAll(); retHidden(); } else { freshStart(peer); syncAppBadge(); retShown(); } });
if (typeof window !== 'undefined' && window.addEventListener) window.addEventListener('pagehide', function () { draftKeep(); seenPut(peer); askFlushAll(); });

function setAskCounts(c) {
  if (!c || typeof c !== 'object') return false;
  var n = { blocking: Number(c.blocking) || 0, open: Number(c.open) || 0, info: Number(c.info) || 0, answered: Number(c.answered) || 0, orphan: Number(c.orphan) || 0, reports: Number(c.reports) || 0, badge: Number(c.badge) || 0 };
  var changed = JSON.stringify(n) !== JSON.stringify(asks.counts);
  asks.counts = n;
  syncAppBadge();
  return changed;
}

function asksRowHtml() {
  if (!isRemote()) return '';
  var n = asks.counts.badge;
  var sub = n > 0 ? n + ' waiting for you' : 'Questions and notes from your sessions';
  return '<button class="tile" data-asks="1" type="button" aria-label="Inbox, ' + escapeHtml(sub) + '">' +
    '<svg class="i l" viewBox="0 0 24 24" aria-hidden="true"><path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/></svg>' +
    '<span class="tlab">Inbox</span>' + (n > 0 ? '<span class="badge">' + escapeHtml(n) + '</span>' : '') + '</button>';
}

function askTerminal(a) { return !!a && a.status === 'withdrawn' && a.withdraw_reason === 'answered_in_terminal'; }      // retracted because the owner answered at the terminal: a receipt, not a gone card
function askOrphanWait(a) { return !!a && !!a.orphan_wait && typeof a.orphan_wait === 'object' && !Array.isArray(a.orphan_wait); }
function askGroup(a) {
  var g = a.group;
  if (g === 'blocking' || g === 'open' || g === 'info' || g === 'answered') return g;
  if (a.kind === 'info') return 'info';
  if (a.status === 'answered' || a.status === 'consumed' || askTerminal(a)) return 'answered';
  return a.blocking ? 'blocking' : 'open';
}

function askState(a) {
  var id = String(a.ask_id);
  if (asks.gone[id]) return asks.gone[id];
  if (a.status === 'expired' || (a.status === 'withdrawn' && !askTerminal(a))) return a.status;
  return '';
}

// The answer of an answered card: an option (tapped, or named by its letter in typed text) shows its capital letter. A tap shows the
// option without a letter prefix of its own ("a) merge" -> "merge"). Cards from a hub without answer_letter show the text only.
// The receipt line of an answered card (docs/MOBILE.md "Asks"): a tap reads "Picked B. next", typed text "Answered: ...", a
// deferred ("you decide") answer "Used recommendation B. next". "Change" posts /reanswer (see askChangeSubmit).
function askReceiptHtml(a) {
  if (askTerminal(a)) {
    var r = '<span class="recpt">' + escapeHtml('Answered at the terminal' + (a.withdraw_answer ? ': ' + a.withdraw_answer : '')) + '</span>';
    if (typeof a.withdraw_why === 'string' && a.withdraw_why) r += '<div class="askwhy">' + escapeHtml('agent: ' + a.withdraw_why) + '</div>';
    return r;
  }
  var letter = typeof a.answer_letter === 'string' && a.answer_letter ? a.answer_letter.toUpperCase() : '';
  var option = typeof a.answer_option === 'string' && a.answer_option ? a.answer_option : stripOptionPrefix(String(a.answer), letter ? letter.charCodeAt(0) - 65 : 0);
  var text;
  if (a.deferred) text = 'Used recommendation ' + (letter ? letter + '. ' : '') + option;
  else if (letter && a.answer_picked !== false) text = 'Picked ' + letter + '. ' + option;
  else { text = 'Answered: ' + String(a.answer); if (letter) text += ' (' + letter + (typeof a.answer_option === 'string' ? ': ' + a.answer_option : '') + ')'; }
  return '<span class="recpt">' + escapeHtml(text) + '</span>';
}
// the primary title of a card: the ask's "about" label, else the project folder's basename; the session chip stays but muted
// the config-approval page link inside a question becomes a tappable same-origin link (the ask card text is not auto-linked on iOS)
function askQuestionHtml(q) {
  return escapeHtml(q).replace(/https:\/\/[A-Za-z0-9.-]+(\/chat\/config(?:\?id=cfg_[a-z0-9]{8,32})?)/g, function (m, p) { return '<a class="cfglink" href="' + p + '">Open the config approval page</a>'; });
}
function askTitle(a) {
  var t = typeof a.about === 'string' ? a.about.trim() : '';
  if (!t) { var p = String(a.project == null ? '' : a.project).replace(/[\\/]+$/, ''); var i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\')); t = i >= 0 ? p.slice(i + 1) : p; }
  return t;
}
// The Change form on an answered card: the options plus a text box, both posting /reanswer (no undo delay)
// a worker approval card and a signed card are answered by a tap only (the hub refuses typed text: 409 tap_required)
function askTapOnly(a) { return a.from_agent === 'worker-gate' || (!!a.signed && typeof a.signed === 'object'); }
function askChangeForm(a) {
  var id = String(a.ask_id), opts = Array.isArray(a.options) ? a.options : [];
  var h = '';
  if (opts.length) h += '<div class="askopts abc">' + opts.map(function (o, i) {
    return '<button class="startbtn" type="button" data-askreopt="' + escapeHtml(id + '|' + i) + '">' + escapeHtml(stripOptionPrefix(o, i)) + '</button>';
  }).join('') + '</div>';
  if (askTapOnly(a)) return h + '<div class="askwhy">Tap Approve or Reject</div>';
  return h + '<textarea class="field" rows="2" maxlength="2000" placeholder="New answer" data-askretext="' + escapeHtml(id) + '">' + escapeHtml(asks.drafts[id] || '') + '</textarea>' +
    '<div class="askopts"><button class="startbtn" type="button" data-askresend="' + escapeHtml(id) + '">Send</button></div>';
}
// The agent already used the answer (consumed): tell it to redo, or keep the old one (nothing is sent)
function askNotifyHtml(id) {
  return '<div class="askwarn">The agent already used your answer. Tell it to redo? ' +
    '<button class="startbtn alt" type="button" data-asknotify="' + escapeHtml(id) + '">Notify agent</button> ' +
    '<button class="startbtn alt" type="button" data-askkeep="' + escapeHtml(id) + '">Keep old</button></div>';
}
// ---- time lines, Approve-all and the return digest (docs/MOBILE.md "Asks"): all client-side, never a push ----
// nowMs is the one clock of these lines (a test replaces it). The tick redraws when a line's text changes (askTimeSig).
var ASK_AGE_MIN_MS = 15 * 60000;      // an open card older than this shows "Waiting ..."
var ASK_AWAY_MS = 60 * 60000;         // hidden at least this long: the Inbox greets the return with a digest card
var retS = { hiddenAt: 0, start: 0 };      // hiddenAt: when the page went hidden; start: the away start of the digest card that shows until it is tapped
function nowMs() { return Date.now(); }
function askIsOpen(a) { return !!a && a.kind !== 'info' && a.status === 'open' && !askState(a); }
// muted line of an open card that the hub will answer with the recommendation (auto_at, ms epoch): minutes rounded up
function askAutoText(a) {
  if (typeof a.auto_at !== 'number' || !(a.auto_at > 0)) return '';
  var left = a.auto_at - nowMs();
  return 'Auto-uses the recommendation in ' + (left < 60000 ? 'less than 1 min' : Math.ceil(left / 60000) + ' min');
}
// age badge of an open card older than 15 min
function askAgeText(a) {
  if (typeof a.created_at !== 'number') return '';
  var age = nowMs() - a.created_at;
  if (!(age > ASK_AGE_MIN_MS)) return '';
  var m = Math.floor(age / 60000), h = Math.floor(m / 60);
  return 'Waiting ' + (m < 60 ? m + ' min' : h < 48 ? h + ' h' : Math.floor(h / 24) + ' d');
}
function askTimeSig() { return asks.list.filter(askIsOpen).map(function (a) { return a.ask_id + ':' + askAutoText(a) + ':' + askAgeText(a); }).join('|'); }
// Approve-all: an open ask the agent marked low risk with a recommended option (high risk or no recommendation is never listed)
function askApprovable(a) {
  var id = a && String(a.ask_id);
  return !asks.apv && askIsOpen(a) && !a.signed && a.risk === 'low' && typeof a.recommended === 'number' && a.recommended >= 0 && Array.isArray(a.options) && typeof a.options[a.recommended] === 'string' && !asks.busy[id] && !asks.pend[id];
}
function askApproveHtml() {
  var l = asks.list.filter(askApprovable);
  if (asks.sheet && !l.length) asks.sheet = false;      // nothing left to confirm: a later ask must not meet an open sheet
  if (asks.sheet) {
    return '<div class="askc apvsheet" data-apvsheet="1"><div class="askq">Approve all recommended (' + l.length + ')?</div>' + l.map(function (a) {
      var r = a.recommended, t = askTitle(a) || clipStr(a.question, 60);
      return '<div class="apvrow"><div class="asktitle">' + escapeHtml(t) + '</div><div class="apvopt">' + escapeHtml(String.fromCharCode(65 + r) + '. ' + stripOptionPrefix(a.options[r], r)) + '</div></div>';
    }).join('') + '<div class="askopts"><button class="startbtn" type="button" data-apvgo="1">Confirm</button><button class="startbtn alt" type="button" data-apvno="1">Cancel</button></div></div>';
  }
  return l.length >= 2 ? '<button class="startbtn apvall" type="button" data-apvall="1">Approve all recommended (' + l.length + ')</button>' : '';
}
// Confirm: one "You decide" per ask, one after the other, no undo delay. A failure shows on its own card (asks.msg); the sheet closes at once.
function askApproveGo() {
  var ids = asks.list.filter(askApprovable).map(function (a) { return String(a.ask_id); });
  asks.sheet = false;
  asks.apv = true;      // the button and a second run stay away until this one is through
  redrawAsks(true);
  return ids.reduce(function (p, id) {
    return p.then(function () { return answerAsk(id, { decide: true }); }).catch(function () {});
  }, Promise.resolve()).then(function () {
    asks.apv = false; redrawAsks(true);
    var ok = ids.filter(function (id) { return !asks.msg[id]; }).length;
    if (ok) toast('Approved ' + ok);
  });
}
// the info note of an auto-answer carries ref: Change opens the Change form of that ask (its card is in Answered)
function askRefChange(ref) {
  var a = findAsk(ref);
  if (!a || askState(a)) { toast('That question is gone'); return; }
  if (a.status === 'open') { toast('That question is still open'); return; }
  asks.showAnswered = true; asks.change[ref] = true; asks.msg[ref] = '';
  delete asks.drafts[ref]; delete asks.notify[ref];
  asks.focus = ref; asks.focusDone = '';      // the card is scrolled to once, like a tapped ask
  renderAsks();
}
// Return digest: the page was hidden >= 1 h, the Inbox opens with one card. N = open asks now, M = auto-decided since the away start.
// the hide time is also kept in localStorage: a home-screen app that iOS killed while hidden still greets the return
function retStore(v) { try { if (v) localStorage.setItem('agentMeshAway', String(v)); else localStorage.removeItem('agentMeshAway'); } catch (e) {} }
function retHidden() { if (!retS.hiddenAt) { retS.hiddenAt = nowMs(); retStore(retS.hiddenAt); } }
function retBoot() {
  var v = 0;
  try { v = Number(localStorage.getItem('agentMeshAway')) || 0; } catch (e) {}
  retStore(0);
  if (v > 0 && nowMs() - v >= ASK_AWAY_MS && !retS.start) retS.start = v;
}
retBoot();
function retShown() {
  var t = retS.hiddenAt; retS.hiddenAt = 0; retStore(0);
  if (!t || nowMs() - t < ASK_AWAY_MS) return;
  if (!retS.start) retS.start = t;
  if (asksView && inboxTab === 'asks') renderAsksSoft();
}
function retCardHtml() {
  if (!retS.start) return '';
  var all = asks.list.concat(Object.keys(asks.keep).map(function (k) { return asks.keep[k]; }));
  var n = asks.list.filter(askIsOpen).length;
  var m = all.filter(function (a) { return a.kind !== 'info' && a.auto === true && typeof a.answered_at === 'number' && a.answered_at >= retS.start; }).length;
  if (n + m <= 0) return '';
  return '<div class="askc retcard" data-retcard="1" role="button" tabindex="0">' + n + ' waiting for you, ' + m + ' decided automatically</div>';
}
// ---- signed asks: the Approve option of a card carries a passkey signature (hub/signedask.js; spec approve-in-card) ----
// The digest the passkey signs is computed up front (askSignedPrep, from the proposal the phone fetched itself) and compared with the hub's
// challenge. The tap then calls navigator.credentials.get synchronously (askSign): WebKit only allows it inside the user gesture, and
// crypto.subtle.digest resolves in a later task. Copies of hub/configpage.js digestFor / parsePatch (byte for byte the same digest).
function cfgCpCmp(a, b) {
  var i = 0, j = 0;
  while (i < a.length && j < b.length) {
    var x = a.codePointAt(i), y = b.codePointAt(j);
    if (x !== y) return x < y ? -1 : 1;
    i += x > 0xffff ? 2 : 1; j += y > 0xffff ? 2 : 1;
  }
  var d = (a.length - i) - (b.length - j);
  return d < 0 ? -1 : (d > 0 ? 1 : 0);
}
function cfgSer(v) {
  if (Array.isArray(v)) return '[' + v.map(cfgSer).join(',') + ']';
  if (v !== null && typeof v === 'object') return '{' + Object.keys(v).sort(cfgCpCmp).map(function (k) { return JSON.stringify(k) + ':' + cfgSer(v[k]); }).join(',') + '}';
  return JSON.stringify(v);
}
function cfgCanonicalMeta(meta) { return cfgSer(meta).replace(/[^\x20-\x7e]/g, function (c) { return '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'); }); }
function cfgU64be(n) { var b = new Uint8Array(8), dv = new DataView(b.buffer); dv.setUint32(0, Math.floor(n / 4294967296)); dv.setUint32(4, n % 4294967296); return b; }
function cfgConcat(parts) {
  var n = 0, i, o, p;
  for (i = 0; i < parts.length; i++) n += parts[i].length;
  o = new Uint8Array(n); p = 0;
  for (i = 0; i < parts.length; i++) { o.set(parts[i], p); p += parts[i].length; }
  return o;
}
function cfgDigestFor(patch, meta) {
  var enc = new TextEncoder(), pb = enc.encode(patch), mb = enc.encode(cfgCanonicalMeta(meta));
  var magic = cfgConcat([enc.encode('MESH-CONFIG-APPROVAL-V1'), new Uint8Array([0])]);
  return crypto.subtle.digest('SHA-256', cfgConcat([magic, cfgU64be(pb.length), pb, cfgU64be(mb.length), mb]));
}
function cfgParsePatch(patch) {
  var files = [], cur = null, lines = patch.split('\n'), oldLeft = 0, newLeft = 0, i, l, m;
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  function start(name) { cur = { path: name, lines: [], added: [], removed: 0 }; files.push(cur); }
  for (i = 0; i < lines.length; i++) {
    l = lines[i];
    if (oldLeft > 0 || newLeft > 0) {
      if (!cur) start('(patch)');
      cur.lines.push(l);
      if (l.charAt(0) === '+') { cur.added.push(l.slice(1)); newLeft--; }
      else if (l.charAt(0) === '-') { cur.removed++; oldLeft--; }
      else if (l.charAt(0) === '\\') { /* no newline marker */ }
      else { oldLeft--; newLeft--; }
      continue;
    }
    if (l.indexOf('--- ') === 0 && i + 1 < lines.length && lines[i + 1].indexOf('+++ ') === 0) {
      start(lines[i + 1].slice(4).replace(/^b\//, '').replace(/\t.*$/, ''));
      cur.lines.push(l); cur.lines.push(lines[i + 1]); i++;
      continue;
    }
    if (!cur) start('(patch)');
    cur.lines.push(l);
    m = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(l);
    if (m) { oldLeft = m[1] === undefined ? 1 : parseInt(m[1], 10); newLeft = m[2] === undefined ? 1 : parseInt(m[2], 10); }
    else if (l.charAt(0) === '+' && l.indexOf('+++ ') !== 0) cur.added.push(l.slice(1));
  }
  return files;
}
// deploy / merge (spec section 2): SHA-256 over "MESH-SIGNED-ASK-V1", ask_id, scope, project, sha, branch, details, nonce, each u32be(length) || UTF-8 bytes
function signedDigest(askId, s) {
  var enc = new TextEncoder(), t = s.target && typeof s.target === 'object' ? s.target : {}, parts = [], f, i;
  f = ['MESH-SIGNED-ASK-V1', askId, s.scope, t.project, t.sha, s.scope === 'merge' ? t.branch : '', s.details, s.nonce];
  for (i = 0; i < f.length; i++) {
    var b = enc.encode(f[i] == null ? '' : String(f[i])), n = new Uint8Array(4);
    new DataView(n.buffer).setUint32(0, b.length);
    parts.push(n, b);
  }
  return crypto.subtle.digest('SHA-256', cfgConcat(parts));
}
// not yet prepared -> fetch what is needed, compute the digest, compare it with the hub's challenge; the card draws again when done
function askSignedPrep(a) {
  var id = String(a.ask_id), s = a.signed, sg = asks.sg[id];
  if (sg && sg.ch === s.challenge) return;
  sg = asks.sg[id] = { state: 'loading', digest: null, ch: s.challenge, cfg: null, msg: '' };
  function fin(state, digest, msg) {
    if (asks.sg[id] !== sg) return;
    sg.state = state; sg.digest = digest || null; sg.msg = msg || '';
    redrawAsks(true);
  }
  function check(dg) { fin(bufToB64u(dg) === s.challenge ? 'ready' : 'mismatch', dg, bufToB64u(dg) === s.challenge ? '' : 'The challenge does not match what is shown. Not signing.'); }
  function err(e) { fin('err', null, 'Could not check the request: ' + ((e && e.message) || e) + '. Not signing.'); }
  if (typeof crypto === 'undefined' || !crypto.subtle) { sg.state = 'err'; sg.msg = 'This browser cannot check the request. Not signing.'; return; }
  try {
    if (s.scope === 'config') {
      authed('GET', '/v1/config/get?id=' + encodeURIComponent(String(s.target))).then(function (r) {
        var d = r.body || {};
        if (r.status !== 200 || typeof d.patch !== 'string' || !d.meta || typeof d.meta !== 'object') throw new Error(r.status === 404 ? 'the proposal is gone' : 'the proposal could not be read (' + r.status + ')');
        sg.cfg = { summary: String(d.meta.summary == null ? '' : d.meta.summary), tier: d.meta.tier === 2 ? 2 : 1, files: cfgParsePatch(d.patch) };
        return cfgDigestFor(d.patch, d.meta);
      }).then(check).catch(err);
    } else {
      signedDigest(id, s).then(check).catch(err);
    }
  } catch (e) { err(e); }
}
function askDetailsHtml(a) {
  var id = String(a.ask_id), s = a.signed, sg = asks.sg[id] || {}, open = !!asks.det[id], eid = escapeHtml(id);
  var h = '<div class="askdet"><button class="askchg" type="button" data-askdet="' + eid + '" aria-expanded="' + (open ? 'true' : 'false') + '">' + (open ? 'Hide details' : 'Details') + '</button>';
  if (!open) return h + '</div>';
  h += '<div class="askdetb" data-askdetb="' + eid + '">';
  if (s.scope === 'config') {
    var c = sg.cfg;
    if (!c) h += '<div class="sub">' + (sg.state === 'err' || sg.state === 'mismatch' ? escapeHtml(sg.msg) : 'Loading the proposal...') + '</div>';
    else {
      var nAdd = 0, nDel = 0;
      c.files.forEach(function (f) { nAdd += f.added.length; nDel += f.removed; });
      h += '<h4>Summary (written by the session, check the lines below)</h4><div>' + escapeHtml(c.summary) + '</div>';
      h += '<div class="sub">' + (c.tier === 2 ? 'Tier 2: changes what runs or is allowed on your machine' : 'Tier 1: prose') + ' &middot; ' + c.files.length + ' file(s), +' + nAdd + ' / -' + nDel + '</div>';
      h += '<h4>Files</h4>' + c.files.map(function (f) { return '<div>' + escapeHtml(f.path) + ': +' + f.added.length + ' / -' + f.removed + '</div>'; }).join('');
      h += '<h4>Lines this patch adds</h4>' + c.files.map(function (f) { return '<div class="sub">' + escapeHtml(f.path) + '</div><pre>' + escapeHtml(f.added.join('\n')) + '</pre>'; }).join('');
      h += '<h4>Full diff per file</h4>' + c.files.map(function (f) { return '<div class="sub">' + escapeHtml(f.path) + '</div><pre>' + escapeHtml(f.lines.join('\n')) + '</pre>'; }).join('');
    }
    h += '<div><a href="/chat/config?id=' + encodeURIComponent(String(s.target)) + '">Open the full approval page</a></div>';
  } else {
    var t = s.target && typeof s.target === 'object' ? s.target : {};
    if (s.scope === 'worker') {
      h += '<h4>Summary</h4><div>Enable mesh worker</div>';
      h += '<div>Root: ' + escapeHtml(String(t.project || '')) + '</div>';
      h += '<div>Profile digest: ' + escapeHtml(String(t.sha || '').slice(0, 12)) + '</div>';
    } else {
      h += '<h4>Summary</h4><div>' + (s.scope === 'merge' ? 'Merge' : 'Deploy') + ' ' + escapeHtml(String(t.sha || '')) + '</div>';
      h += '<div>Project: ' + escapeHtml(String(t.project || '')) + '</div>';
      if (s.scope === 'merge') h += '<div>Branch: ' + escapeHtml(String(t.branch || '')) + '</div>';
      h += '<div>Commit: ' + escapeHtml(String(t.sha || '')) + '</div>';
    }
    if (s.details) h += '<h4>Details from the session</h4><pre>' + escapeHtml(String(s.details)) + '</pre>';
  }
  return h + '</div></div>';
}
// the tap on the Approve option of a signed ask: the passkey prompt opens inside this click (no await before it), then the answer carries the assertion
function askSign(id) {
  var a = findAsk(id), sg = asks.sg[id], nv = typeof navigator !== 'undefined' ? navigator : null, p;
  if (!a || !a.signed || asks.pend[id] || asks.busy[id] || asks.signing[id]) return;
  if (!sg || sg.state !== 'ready' || !sg.digest) return;
  if (!nv || !nv.credentials || typeof nv.credentials.get !== 'function') { asks.msg[id] = 'This browser has no passkey support'; redrawAsks(true); return; }
  asks.msg[id] = '';
  try {      // synchronous call inside the click: keeps the user activation
    p = nv.credentials.get({ publicKey: { challenge: sg.digest, rpId: a.signed.rp_id, timeout: 120000, userVerification: 'required', allowCredentials: [] } });
  } catch (e) { p = Promise.reject(e); }
  asks.signing[id] = true;
  redrawAsks(true);
  Promise.resolve(p).then(function (c) {
    delete asks.signing[id];
    var r = c && c.response;
    if (!r) throw new Error('no assertion');
    return answerAsk(id, { option: a.signed.approve, assertion: { id: c.id, clientDataJSON: bufToB64u(r.clientDataJSON), authenticatorData: bufToB64u(r.authenticatorData), signature: bufToB64u(r.signature) } });
  }).catch(function (e) {
    delete asks.signing[id];
    asks.msg[id] = e && e.name === 'NotAllowedError' ? 'Cancelled' : 'Could not sign: ' + ((e && e.message) || e);
    redrawAsks(true);
  });
}
function askCard(a, withTodo) {
  var id = String(a.ask_id), from = String(a.from || (a.from_node + '/' + a.from_session)), gone = askState(a), isInfo = a.kind === 'info';
  var answered = a.status === 'answered' || a.status === 'consumed' || askTerminal(a), busy = !!asks.busy[id] || !!asks.pend[id] || !!asks.signing[id], title = askTitle(a);
  var sgn = a.signed && typeof a.signed === 'object' && !isInfo && !answered && !gone ? a.signed : null, sgs = null;
  if (sgn) { askSignedPrep(a); sgs = asks.sg[id] || { state: 'loading' }; }      // a signed ask: the Approve option waits for its digest
  var h = '<div class="askc' + (gone ? ' off' : '') + (id === asks.focus ? ' focus' : '') + (!gone && !isInfo && !answered && a.blocking ? ' blk' : '') + '" data-askcard="' + escapeHtml(id) + '">';
  h += '<div class="askh"><span class="achip k' + agentHue(from) + '"><i></i><span>' + escapeHtml(from) + '</span></span>';
  if (title) h += '<span class="asktitle">' + escapeHtml(title) + '</span>';
  if (a.from_agent) h += '<span class="dgb dgagent">' + escapeHtml(a.from_agent) + '</span>';
  h += '<span class="dgb asktag">' + (a.from_role === 'executor' ? 'executor' : 'main') + '</span>';
  if (a.priority === 'high') h += '<span class="dgb sev-high">high</span>';
  else if (a.priority === 'low') h += '<span class="dgb">low</span>';
  if (isInfo) h += '<span class="dgb">note</span>';
  var age = !gone && !isInfo && !answered ? askAgeText(a) : '';
  if (age) h += '<span class="dgb askage">' + escapeHtml(age) + '</span>';
  if (gone) h += '<span class="dgb">' + escapeHtml(gone) + '</span>';
  h += '</div>';
  h += '<div class="askq">' + askQuestionHtml(a.question) + '</div>';
  (Array.isArray(a.context) ? a.context : []).forEach(function (l) { h += '<div class="askctx">' + escapeHtml(l) + '</div>'; });
  if (withTodo && !isInfo && !gone) h += '<div class="askans"><button class="askchg asktodo" type="button">-&gt; Todo</button></div>';
  if (isInfo && !gone && typeof a.ref === 'string' && a.ref) h += '<div class="askans"><button class="askchg" type="button" data-askrefchange="' + escapeHtml(a.ref) + '">Change</button></div>';
  if (answered) {
    h += '<div class="askans">' + askReceiptHtml(a) + (gone || a.signed_verified || askTerminal(a) ? '' : ' · <button class="askchg" type="button" data-askchange="' + escapeHtml(id) + '">Change</button>') + (a.answered_by ? ' <span class="sub">by ' + escapeHtml(a.answered_by) + '</span>' : '') + '</div>';
    if (typeof a.orphan_to === 'string' && a.orphan_to) h += '<div class="askauto">Sent to ' + escapeHtml(a.orphan_to) + '</div>';
    if (!gone && askOrphanWait(a)) h += askOrphanHtml(a, busy);
    if (!gone && asks.change[id]) h += askChangeForm(a);
    if (!gone && asks.notify[id]) h += askNotifyHtml(id);
  } else if (!gone && !isInfo) {
    var opts = Array.isArray(a.options) ? a.options : [], rec = typeof a.recommended === 'number' ? a.recommended : -1;
    // the option buttons carry the letters A, B, C ... (CSS counter, .askopts.abc): the owner can name an option in a typed answer;
    // a letter prefix the agent wrote into the option itself is not shown again. A tap sends the index, never the text.
    if (opts.length) h += '<div class="askopts abc">' + opts.map(function (o, i) {
      return '<button class="startbtn' + (i === rec ? ' rec' : '') + '" type="button" data-askopt="' + escapeHtml(id + '|' + i) + '"' + (busy || (sgn && i === sgn.approve && sgs.state !== 'ready') ? ' disabled' : '') + '>' + escapeHtml(stripOptionPrefix(o, i)) + (i === rec ? '<span class="rectag">Recommended</span>' : '') + '</button>';
    }).join('') + '</div>';
    if (sgn) {
      h += askDetailsHtml(a);
      if (sgs.state === 'mismatch' || sgs.state === 'err') h += '<div class="dgmsg bad">' + escapeHtml(sgs.msg || 'Not signing.') + '</div>';
    }
    if (rec >= 0 && typeof a.why === 'string' && a.why) h += '<div class="askwhy">' + escapeHtml(a.why) + '</div>';
    if (rec >= 0 && !sgn) h += '<div class="askdec"><button class="startbtn alt" type="button" data-askdecide="' + escapeHtml(id) + '"' + (busy ? ' disabled' : '') + '>You decide</button></div>';
    var auto = rec >= 0 ? askAutoText(a) : '';
    if (auto) h += '<div class="askauto" data-askauto="' + escapeHtml(id) + '">' + escapeHtml(auto) + '</div>';
    // the owner can always type an answer (allow_free_text only says the agent wants one), except on a tap-only card
    if (askTapOnly(a)) h += '<div class="askwhy">Tap Approve or Reject</div>';
    else h += '<textarea class="field" rows="2" maxlength="2000" placeholder="Your answer" data-asktext="' + escapeHtml(id) + '">' + escapeHtml(asks.drafts[id] || '') + '</textarea>' +
      '<div class="askopts"><button class="startbtn" type="button" data-asksend="' + escapeHtml(id) + '"' + (busy ? ' disabled' : '') + '>Send</button><button class="startbtn alt" type="button" data-askback="' + escapeHtml(id) + '"' + (busy ? ' disabled' : '') + '>Ask back</button></div>';
    if (asks.pend[id]) h += '<div class="askpend">Sending in ' + Math.round(ASK_UNDO_MS / 1000) + ' s &middot; <button class="askchg" type="button" data-askundo="' + escapeHtml(id) + '">Undo</button></div>';
  }
  if (asks.msg[id]) h += '<div class="dgmsg bad">' + escapeHtml(asks.msg[id]) + '</div>';
  return h + '</div>';
}
// a card on a screen (the Inbox, the chat feed) also offers "-> Todo"; askCard alone stays the plain card
function askCardTodo(a) { return askCard(a, true); }

function askOrphanHtml(a, busy) {
  var id = String(a.ask_id), ow = a.orphan_wait, targets = Array.isArray(ow.targets) ? ow.targets : [];
  var h = '<div class="askorph" data-askorph="' + escapeHtml(id) + '">';
  if (!targets.length) {
    var proj = typeof ow.project === 'string' && ow.project ? ow.project : (typeof a.project === 'string' && a.project ? a.project : 'this project');
    return h + 'No live session in ' + escapeHtml(proj) + ' right now. Open one there and it shows up here.</div>';
  }
  h += '<div>The asking session ended before it read this answer. Send it to:</div><div class="askopts">';
  targets.forEach(function (t) {
    if (!t || typeof t.key !== 'string' || !t.key) return;
    var label = typeof t.session === 'string' && t.session ? t.session : t.key;
    var ls = Number(t.last_seen);
    h += '<button class="startbtn" type="button" data-askdeliver="' + escapeHtml(id + '|' + t.key) + '"' + (busy ? ' disabled' : '') + '>' +
      escapeHtml(label) + (ls > 0 ? ' <span class="sub">active ' + escapeHtml(ago(ls)) + '</span>' : '') + '</button>';
  });
  return h + '</div></div>';
}

function errText(r, what) {
  if (r.body && r.body.message) return String(r.body.message);
  if (r.status === 0) return 'Cannot reach the hub.';
  return what + ' (' + r.status + ')';
}

// ---- the away switch: one row per online agentd node (hub/control.js GET / POST /v1/agentd/away) ----

function nightBannerHtml() {
  if (!isRemote()) return '';
  var h = '';
  awayS.nodes.forEach(function (node) {
    var s = awayS.st[node], ng = s && s.night;
    if (!ng || !ng.active) return;
    h += '<a class="banner nightban" href="#/asks" data-nightlink="1">Night board on ' + escapeHtml(node) + ': ' + escapeHtml(ng.gate || '') + '</a>';
  });
  return h;
}

function nightHtml() {
  var h = '';
  awayS.nodes.forEach(function (node) {
    var s = awayS.st[node], ng = s && s.night;
    if (!ng || !ng.active) return;
    var sh = ng.shutdown || 'armed';
    var rows = (ng.sessions || []).map(function (ss) {
      return '<div class="nightrow">' +
        '<span class="nightname">' + escapeHtml(ss.name || '') + '</span>' +
        '<span class="dgb">' + escapeHtml(ss.state || '') + '</span>' +
        (ss.note ? '<span class="nightnote">' + escapeHtml(ss.note) + '</span>' : '') +
      '</div>';
    }).join('');
    h += '<div class="askc nightc" data-nightcard="' + escapeHtml(node) + '">' +
      '<div class="askh"><span class="asktitle">Night board (' + escapeHtml(node) + ')</span>' +
      '<span class="dgb' + (sh === 'countdown' ? ' sev-high' : '') + '">' + escapeHtml(sh) + '</span></div>' +
      (ng.gate ? '<div class="nightgate">' + escapeHtml(ng.gate) + '</div>' : '') +
      (rows ? '<div class="nightsess">' + rows + '</div>' : '') +
      (ng.err ? '<div class="dgmsg bad">' + escapeHtml(ng.err) + '</div>' : '');
    if (ng.confirm) {
      h += '<div class="nightsheet" data-nightsheet="' + escapeHtml(node) + '">' +
        '<div class="askq">Cancel shutdown &amp; close board?</div>' +
        '<div class="askctx">The PC will stay on. Sessions keep working.</div>' +
        '<div class="askopts">' +
          '<button class="startbtn danger" type="button" data-nightgo="' + escapeHtml(node) + '"' + (ng.busy ? ' disabled' : '') + '>' + (ng.busy ? 'Cancelling&hellip;' : 'Confirm cancel') + '</button>' +
          '<button class="startbtn alt" type="button" data-nightno="' + escapeHtml(node) + '"' + (ng.busy ? ' disabled' : '') + '>Keep armed</button>' +
        '</div></div>';
    } else {
      h += '<div class="askopts"><button class="startbtn danger" type="button" data-nightcancel="' + escapeHtml(node) + '"' + (ng.busy ? ' disabled' : '') + '>' +
        (ng.busy ? 'Cancelling&hellip;' : 'Cancel shutdown &amp; close board') + '</button></div>';
    }
    h += '</div>';
  });
  return h;
}

function awayHtml() {
  var h = '';
  awayS.nodes.forEach(function (node) {
    var s = awayS.st[node] || {};
    var since = s.known && s.away && s.since && !isNaN(Date.parse(s.since)) ? ' &middot; since ' + escapeHtml(ago(Date.parse(s.since))) : '';
    h += '<div class="row awayrow"><span class="rowmain"><div class="name">Away mode (' + escapeHtml(node) + ')' + since + '</div>' +
      '<div class="sub awayex">While on, AskUserQuestion is blocked on that PC and questions come to this Inbox</div>' +
      (s.err ? '<div class="dgmsg bad">' + escapeHtml(s.err) + '</div>' : '') + '</span>' +
      '<button class="sw' + (s.known && s.away ? ' on' : '') + '" type="button" role="switch" aria-checked="' + (s.known && s.away ? 'true' : 'false') + '" data-away="' + escapeHtml(node) + '"' + (s.busy ? ' disabled' : '') + '>' +
      (s.busy ? '...' : !s.known ? 'Retry' : s.away ? 'On' : 'Off') + '</button></div>';
    var m = s.mode || {};
    if (!m.gone) {
      [['night', 'Night mode', 'Agents finish the work in flight overnight and decide for you. Also turns Perm given on.'],
        ['perm', 'Perm given', 'Agents take their recommended option and ask only when they really need you.']].forEach(function (row) {
        var on = m.known && m[row[0]], sinceAt = m[row[0] + '_since'];
        var since2 = on && sinceAt && !isNaN(Date.parse(sinceAt)) ? ' &middot; since ' + escapeHtml(ago(Date.parse(sinceAt))) : '';
        h += '<div class="row awayrow"><span class="rowmain"><div class="name">' + row[1] + ' (' + escapeHtml(node) + ')' + since2 + '</div>' +
          '<div class="sub awayex">' + row[2] + '</div>' +
          (row[0] === 'night' && m.err ? '<div class="dgmsg bad">' + escapeHtml(m.err) + '</div>' : '') + '</span>' +
          '<button class="sw' + (on ? ' on' : '') + '" type="button" role="switch" aria-checked="' + (on ? 'true' : 'false') + '" data-mode="' + row[0] + '" data-modenode="' + escapeHtml(node) + '"' + (m.busy ? ' disabled' : '') + '>' +
          (m.busy ? '...' : !m.known ? 'Retry' : on ? 'On' : 'Off') + '</button></div>';
      });
    }
  });
  if (awayS.loaded && !awayS.nodes.length) h += '<div class="banner">No machine is running mesh-agentd, so there is no away switch.</div>';
  return h;
}

function loadAway() {
  awayS.at = Date.now();
  return api('GET', '/v1/agentd/machines').then(function (r) {
    var online = (r.status === 200 && Array.isArray(r.body.machines) ? r.body.machines : []).filter(function (m) { return m && m.online && typeof m.node === 'string'; });
    return Promise.all(online.map(function (m) {
      var aq = api('GET', '/v1/agentd/away?node=' + encodeURIComponent(m.node)),
          mq = api('GET', '/v1/agentd/mode?node=' + encodeURIComponent(m.node)),
          nq = api('GET', '/v1/agentd/night?node=' + encodeURIComponent(m.node));
      return Promise.all([aq, mq, nq]).then(function (xs) { return [m.node, xs[0], xs[1], xs[2]]; });
    }));
  }).then(function (rs) {
    awayS.nodes = rs.map(function (x) { return x[0]; });
    awayS.loaded = true;
    rs.forEach(function (x) {
      var s = awayS.st[x[0]] || (awayS.st[x[0]] = {}), r = x[1];
      if (!s.busy) {
        if (r.status === 200 && typeof r.body.away === 'boolean') { s.known = true; s.away = r.body.away; s.since = typeof r.body.since === 'string' ? r.body.since : ''; s.err = ''; }
        else s.err = errText(r, 'Could not read the away state');
      }
      var m = s.mode || (s.mode = {}), mr = x[2];
      if (!m.busy) {
        if (mr.status === 404 || (mr.body && mr.body.error === 'bad_action')) { m.gone = true; m.err = ''; }      // an older hub or an older agentd: no mode rows
        else if (mr.status === 200 && typeof mr.body.night === 'boolean' && typeof mr.body.perm === 'boolean') {
          m.gone = false; m.known = true; m.night = mr.body.night; m.perm = mr.body.perm;
          m.night_since = typeof mr.body.night_since === 'string' ? mr.body.night_since : ''; m.perm_since = typeof mr.body.perm_since === 'string' ? mr.body.perm_since : '';
          m.err = '';
        } else m.err = errText(mr, 'Could not read the mode state');
      }
      var ng = s.night || (s.night = {}), nr = x[3];
      if (!ng.busy) {
        if (nr.status === 200 && nr.body && nr.body.active === true) {
          ng.active = true;
          ng.id = typeof nr.body.id === 'string' ? nr.body.id : '';
          ng.started = typeof nr.body.started === 'number' ? nr.body.started : 0;
          ng.shutdown = typeof nr.body.shutdown === 'string' ? nr.body.shutdown : '';
          ng.shutdown_at = typeof nr.body.shutdown_at === 'number' ? nr.body.shutdown_at : null;
          ng.gate = typeof nr.body.gate === 'string' ? nr.body.gate : '';
          ng.sessions = Array.isArray(nr.body.sessions) ? nr.body.sessions : [];
          ng.err = '';
        } else {
          ng.active = false;
          ng.confirm = false;
          ng.err = '';
        }
      }
    });
    if (asksView) renderAsksSoft();
    else if (!peer && !newScreen && !ctlView && !searchView && !todoView) renderList();
  });
}

function nightArm(node, on) {
  var s = awayS.st[node], ng = s && s.night;
  if (!ng || !ng.active || ng.busy) return;
  ng.confirm = !!on;
  if (on) ng.err = '';
  if (asksView) renderAsks();
}

function cancelNight(node) {
  var s = awayS.st[node], ng = s && s.night;
  if (!ng || ng.busy) return;
  ng.busy = true; ng.err = '';
  renderAsks();
  return controlCall('POST', '/v1/agentd/night/cancel', { node: node }).then(function (r) {
    ng.busy = false;
    if (r.status === 200 && r.body && r.body.ok !== false) {
      ng.active = false; ng.confirm = false; ng.err = '';
      toast('Shutdown cancelled (' + node + ')');
    } else if (!r.hinted) {
      ng.confirm = false;
      ng.err = errText(r, 'Could not cancel the night board');
      toast(ng.err);
    }
    if (asksView) renderAsks();
    else if (!peer && !newScreen && !ctlView && !searchView && !todoView) renderList();
  });
}

// ---- night mode / perm given per node (hub GET / POST /v1/agentd/mode; the POST needs a fresh passkey: controlCall) ----

function toggleMode(node, mode) {
  var s = awayS.st[node], m = s && s.mode;
  if (!m || m.busy || m.gone) return;
  if (!m.known) { m.err = ''; loadAway(); return; }
  var on = !m[mode];
  m.busy = true; m.err = '';
  renderAsks();
  return controlCall('POST', '/v1/agentd/mode', { node: node, mode: mode, on: on }).then(function (r) {
    m.busy = false;
    if (r.status === 200 && typeof r.body.night === 'boolean' && typeof r.body.perm === 'boolean') {
      m.known = true; m.night = r.body.night; m.perm = r.body.perm;
      m.night_since = typeof r.body.night_since === 'string' ? r.body.night_since : ''; m.perm_since = typeof r.body.perm_since === 'string' ? r.body.perm_since : '';
      toast((mode === 'night' ? 'Night mode ' : 'Perm given ') + (r.body[mode] ? 'on' : 'off') + ' (' + node + ')');
    } else if (!r.hinted) {
      m.err = errText(r, 'Could not change the mode');
      toast(m.err);
    }
    if (asksView) renderAsks();
  });
}

function toggleAway(node) {
  var s = awayS.st[node];
  if (!s || s.busy) return;
  if (!s.known) { s.err = ''; loadAway(); return; }
  var on = !s.away;
  s.busy = true; s.err = '';
  renderAsks();
  return api('POST', '/v1/agentd/away', { node: node, on: on }).then(function (r) {
    s.busy = false;
    if (r.status === 200 && typeof r.body.away === 'boolean') {
      s.away = r.body.away; s.since = typeof r.body.since === 'string' ? r.body.since : '';
      toast('Away mode ' + (s.away ? 'on' : 'off') + ' (' + node + ')');
    } else {
      s.err = errText(r, 'Could not change away mode');
      toast(s.err);
    }
    if (asksView) renderAsks();
  });
}

// ---- Standing approvals: a passkey-confirmed, time-limited "merge / deploy of this project" record (hub/standing.js, GET /v1/standing/list) ----
// The hub is authoritative; the page only lists, creates (fresh passkey, like start / stop) and revokes. Remaining time is counted down here
// from the list load (no extra requests): the poll draws the Inbox again when a shown minute changes.

var STAND_HOURS = [1, 4, 12, 24, 72];
var stand = { loaded: false, gone: false, err: '', at: 0, records: [], projects: [], scopes: ['merge', 'deploy'], limits: { default_hours: 12, max_hours: 72 },
  open: false, showEnded: false, arm: '', armTimer: null, apArm: '', apTimer: null, busy: '', msg: '', sig: '',
  form: { project: '', other: '', merge: true, deploy: true, hours: 0 } };

function standName(p) { var parts = String(p || '').split(/[\\/]+/).filter(Boolean); return parts.length ? parts[parts.length - 1] : String(p || ''); }
function standEnd(r) { return stand.at + Math.max(0, Number(r.remaining_s) || 0) * 1000; }
function standLeftMs(r) { return standEnd(r) - Date.now(); }
function standLive(r) { return r.status === 'live' && standLeftMs(r) > 0; }
function standLeft(ms) {
  var m = Math.max(1, Math.ceil(ms / 60000)), h = Math.floor(m / 60);
  return h ? h + ' h' + (m % 60 ? ' ' + (m % 60) + ' min' : '') : m + ' min';
}
function standScopes(r) { return (Array.isArray(r.scope) ? r.scope : []).map(function (s) { return '<span class="dgb">' + escapeHtml(s) + '</span>'; }).join(' '); }
function standProj(r) { return '<b>' + escapeHtml(standName(r.project)) + '</b><div class="sub">' + escapeHtml(r.project) + '</div>'; }
// what the screen shows of the clock: the Inbox is drawn again when this changes
function standSig() { return stand.records.filter(standLive).map(function (r) { return r.id + ':' + Math.ceil(standLeftMs(r) / 60000); }).join(','); }

function standHours() {
  var max = Number(stand.limits.max_hours) || 72, l = STAND_HOURS.filter(function (h) { return h <= max; });
  return l.length ? l : [1];
}
function standForm() {
  var f = stand.form, hs = standHours(), def = Number(stand.limits.default_hours) || 12;
  var proj = f.project === '__other' || (f.project && stand.projects.indexOf(f.project) >= 0) ? f.project : (stand.projects.length ? stand.projects[0] : '__other');
  var hours = hs.indexOf(f.hours) >= 0 ? f.hours : hs.indexOf(def) >= 0 ? def : hs[hs.length - 1];
  var project = proj === '__other' ? String(f.other || '').trim() : proj;
  var scope = ['merge', 'deploy'].filter(function (s) { return f[s]; });
  return { sel: proj, project: project, scope: scope, hours: hours, key: JSON.stringify([project, scope, hours]) };
}
function standSummary(F) {
  if (!F.project) return 'Pick a project.';
  if (!F.scope.length) return 'Pick at least one action.';
  return 'Allows ' + escapeHtml(F.scope.join(' and ')) + ' of <b>' + escapeHtml(standName(F.project)) + '</b> for ' + F.hours + ' h, until ' + escapeHtml(clock(Date.now() + F.hours * 3600000)) + '. Credentials, destructive data operations and security settings still need your answer.';
}

function standFormHtml() {
  var F = standForm(), h = '<div class="askc" data-standform="1">';
  h += '<select class="field" data-saf="project" aria-label="Project">' + stand.projects.map(function (p) {
    return '<option value="' + escapeHtml(p) + '"' + (F.sel === p ? ' selected' : '') + '>' + escapeHtml(p) + '</option>';
  }).join('') + '<option value="__other"' + (F.sel === '__other' ? ' selected' : '') + '>Other...</option></select>';
  if (F.sel === '__other') h += '<input class="field" type="text" maxlength="300" placeholder="Project folder, e.g. C:/code/app" data-saf="other" data-saother="1" value="' + escapeHtml(stand.form.other) + '">';
  h += '<div class="askopts">' + ['merge', 'deploy'].map(function (s) {
    return '<label><input type="checkbox" data-saf="' + s + '"' + (stand.form[s] ? ' checked' : '') + '> ' + s + '</label>';
  }).join('') + '</div>';
  h += '<select class="field" data-saf="hours" aria-label="Duration">' + standHours().map(function (n) {
    return '<option value="' + n + '"' + (F.hours === n ? ' selected' : '') + '>' + n + ' h</option>';
  }).join('') + '</select>';
  h += '<div class="askctx" data-sasum="1">' + standSummary(F) + '</div>';
  var armed = stand.apArm === F.key, ok = !!F.project && F.scope.length > 0;
  h += '<div class="askopts"><button class="startbtn" type="button" data-saapprove="1"' + (ok && stand.busy !== 'create' ? '' : ' disabled') + '>' +
    (stand.busy === 'create' ? '...' : armed ? 'Tap again to approve' : 'Approve') + '</button></div>';
  return h + '</div>';
}

function standHtml() {
  if (!stand.loaded || stand.gone) return '';      // gone: an older hub without the route
  var live = stand.records.filter(standLive), ended = stand.records.filter(function (r) { return !standLive(r); });
  var h = '<h2>Standing approvals' + (live.length ? ' (' + live.length + ')' : '') + '</h2>';
  if (stand.err) h += '<div class="banner bad">' + escapeHtml(stand.err) + '</div>';
  live.forEach(function (r) {
    var left = standLeftMs(r), id = String(r.id), armed = stand.arm === id, busy = stand.busy === id;
    h += '<div class="askc" data-standrec="' + escapeHtml(id) + '"><div class="askh">' + standProj(r) + '</div>' +
      '<div class="askh">' + standScopes(r) + '</div>' +
      '<div class="askctx">expires in ' + escapeHtml(standLeft(left)) + ' <span class="sub">(' + escapeHtml(clock(standEnd(r))) + ')</span></div>' +
      '<div class="askopts"><button class="startbtn" type="button" data-sarevoke="' + escapeHtml(id) + '"' + (busy ? ' disabled' : '') + '>' + (busy ? '...' : armed ? 'Revoke? Tap again' : 'Revoke') + '</button></div></div>';
  });
  if (!live.length) h += '<div class="banner">No standing approval is active.</div>';
  if (stand.msg) h += '<div class="dgmsg bad">' + escapeHtml(stand.msg) + '</div>';
  h += '<button class="row" data-sanew="1" type="button" aria-expanded="' + (stand.open ? 'true' : 'false') + '"><span class="rowmain"><div class="name">New standing approval ' + (stand.open ? '&#9662;' : '&#9656;') + '</div></span></button>';
  if (stand.open) h += standFormHtml();
  if (ended.length) {
    h += '<button class="row" data-saended="1" type="button" aria-expanded="' + (stand.showEnded ? 'true' : 'false') + '"><span class="rowmain"><div class="name">Ended (' + ended.length + ') ' + (stand.showEnded ? '&#9662;' : '&#9656;') + '</div></span></button>';
    if (stand.showEnded) ended.forEach(function (r) {
      h += '<div class="askc off"><div class="askh">' + standProj(r) + '</div><div class="askh">' + standScopes(r) + ' <span class="dgb">' + escapeHtml(r.status === 'revoked' ? 'revoked' : 'expired') + '</span></div></div>';
    });
  }
  return h;
}

function loadStanding() {
  return api('GET', '/v1/standing/list').then(function (r) {
    if (r.status === 200 && r.body && Array.isArray(r.body.records)) {
      var b = r.body;
      stand.records = b.records.filter(function (x) { return x && typeof x.id === 'string'; });
      stand.projects = (Array.isArray(b.projects) ? b.projects : []).filter(function (p) { return typeof p === 'string' && p; });
      if (Array.isArray(b.scopes) && b.scopes.length) stand.scopes = b.scopes;
      if (b.limits && typeof b.limits === 'object') stand.limits = b.limits;
      stand.at = Date.now(); stand.loaded = true; stand.gone = false; stand.err = '';
      if (stand.arm && !stand.records.some(function (x) { return x.id === stand.arm && x.status === 'live'; })) stand.arm = '';
    } else if (r.status === 404) { stand.gone = true; stand.loaded = true; }
    else if (r.status !== 0 && r.status !== -1) stand.err = errText(r, 'Could not load standing approvals');
    if (asksView) renderAsksSoft();
  });
}

function standDisarm() {
  stand.arm = ''; stand.apArm = '';
  if (stand.armTimer !== null) clearTimeout(stand.armTimer);
  if (stand.apTimer !== null) clearTimeout(stand.apTimer);
  stand.armTimer = null; stand.apTimer = null;
}

function standRevoke(id) {
  if (stand.busy) return;
  if (stand.arm !== id) {
    standDisarm(); stand.arm = id; stand.msg = '';
    stand.armTimer = setTimeout(function () { if (stand.arm === id) { stand.arm = ''; if (asksView) renderAsksSoft(); } }, 5000);
    renderAsks();
    return;
  }
  standDisarm();
  stand.busy = id; stand.msg = '';
  renderAsks();
  return api('POST', '/v1/standing/revoke', { id: id }).then(function (r) {
    stand.busy = '';
    if (r.status === 200 && r.body && r.body.ok) toast('Standing approval revoked');
    else if (r.status === 409 && r.body && r.body.error === 'already_ended') toast('Already ended');
    else { stand.msg = errText(r, 'Could not revoke'); toast(stand.msg); }
    return loadStanding();
  }).then(function () { if (asksView) renderAsks(); });
}

function standCreate() {
  if (stand.busy) return;
  var F = standForm();
  if (!F.project || !F.scope.length) return;
  if (stand.apArm !== F.key) {
    standDisarm(); stand.apArm = F.key; stand.msg = '';
    stand.apTimer = setTimeout(function () { if (stand.apArm === F.key) { stand.apArm = ''; if (asksView) renderAsksSoft(); } }, 8000);
    renderAsks();
    return;
  }
  standDisarm();
  stand.busy = 'create'; stand.msg = '';
  renderAsks();
  return controlCall('POST', '/v1/standing/create', { project: F.project, scope: F.scope, hours: F.hours }).then(function (r) {
    stand.busy = '';
    if (r.status === 200 && r.body && r.body.ok) {
      stand.open = false; stand.form.other = '';
      toast('Standing approval created');
    } else if (!r.hinted) { stand.msg = errText(r, 'Could not create the approval'); toast(stand.msg); }
    else stand.msg = 'Confirm with your passkey again to do this.';
    return loadStanding();
  }).then(function () { if (asksView) renderAsks(); });
}

// ---- the list ----

function askTyping() {
  var el = typeof document !== 'undefined' ? document.activeElement : null;
  return !!(el && el.getAttribute && (el.getAttribute('data-asktext') || el.getAttribute('data-askretext') || el.getAttribute('data-saother')));
}
// the answer box that has the keyboard (its ask id), or '': a feed redraw puts the focus back there (the text itself is in asks.drafts)
function askTypingId() {
  var el = typeof document !== 'undefined' ? document.activeElement : null;
  return el && el.getAttribute ? el.getAttribute('data-asktext') || el.getAttribute('data-askretext') || '' : '';
}
// the caret of that box ({s, e, d}: selectionStart/End/direction), taken before a redraw so askRefocus can put it back
function askTypingSel() {
  var el = typeof document !== 'undefined' ? document.activeElement : null;
  if (!el || typeof el.selectionStart !== 'number') return null;
  return { s: el.selectionStart, e: typeof el.selectionEnd === 'number' ? el.selectionEnd : el.selectionStart, d: el.selectionDirection || 'none', top: el.scrollTop || 0 };
}
function askRefocus(id, sel) {
  var t = view.querySelector ? view.querySelector('[data-asktext="' + id + '"],[data-askretext="' + id + '"]') : null;
  if (!t) return;
  if (t.focus) t.focus();
  // a fresh element starts with the caret at the start: put it (and the selection) back where the owner had it
  if (sel && t.setSelectionRange) { try { var n = String(t.value == null ? '' : t.value).length; t.setSelectionRange(Math.min(sel.s, n), Math.min(sel.e, n), sel.d); t.scrollTop = sel.top; } catch (x) {} }
  if (t.scrollIntoView) { try { t.scrollIntoView({ block: 'nearest' }); } catch (x) {} }
}
// typing in any text box inside #view (in-chat ask, Inbox ask, digest note, control / new-session forms): defer live view redraws until blur
var feedDirty = false, ctlDirty = false, newDirty = false, typingBlurT = null;
function viewSelecting() {
  var s = typeof window !== 'undefined' && window.getSelection ? window.getSelection() : null;
  return !!(s && !s.isCollapsed && s.anchorNode && view.contains && view.contains(s.anchorNode));
}
function viewTyping() {
  if (viewSelecting()) return true;      // a redraw would drop the selection: it waits like for typing
  var el = typeof document !== 'undefined' ? document.activeElement : null;
  if (!el) return false;
  if (askTyping()) return true;
  if (el.getAttribute && el.getAttribute('data-dgnote')) return true;
  var id = el.id || '';
  if (id === 'ctltext' || id === 'ctlname' || id === 'newprompt' || id === 'newname' || id === 'newpath' || id === 'newmodelother' ||
    id === 'todotitle' || id === 'todohandoff' || id === 'todonode' || id === 'tododir' || id === 'todomodelother') return true;
  var tag = el.tagName ? String(el.tagName).toUpperCase() : '';
  return !!(view.contains && view.contains(el) && (tag === 'TEXTAREA' || (tag === 'INPUT' && el.type !== 'button' && el.type !== 'submit' && el.type !== 'checkbox' && el.type !== 'radio')));
}
function boxFocusSave() {
  var el = typeof document !== 'undefined' ? document.activeElement : null;
  if (!el) return null;
  var id = el.id || '', dg = el.getAttribute ? el.getAttribute('data-dgnote') : '';
  if (!dg && id !== 'ctltext' && id !== 'ctlname' && id !== 'newprompt' && id !== 'newname' && id !== 'newpath' && id !== 'newmodelother' &&
    id !== 'todotitle' && id !== 'todohandoff' && id !== 'todonode' && id !== 'tododir' && id !== 'todomodelother') return null;
  return { id: id, dg: dg || '', sel: askTypingSel() };
}
function boxFocusRestore(snap) {
  if (!snap) return;
  var t = snap.dg ? (view.querySelector ? view.querySelector('[data-dgnote="' + snap.dg + '"]') : null) : document.getElementById(snap.id);
  if (!t) return;
  if (t.focus) t.focus();
  if (snap.sel && t.setSelectionRange) { try { var n = String(t.value == null ? '' : t.value).length; t.setSelectionRange(Math.min(snap.sel.s, n), Math.min(snap.sel.e, n), snap.sel.d); t.scrollTop = snap.sel.top; } catch (x) {} }
}
function flushTypingDirty() {
  typingBlurT = null;
  if (viewTyping()) return;
  if (asksView && asks.dirty) { renderAsks(); return; }
  if (ctlView && ctlDirty) { ctlDirty = false; renderCtl(true); return; }
  if (newScreen && newDirty) { newDirty = false; renderNew(true); return; }
  if (peer && screen === 'feed' && (feedDirty || asks.dirty)) { feedDirty = false; asks.dirty = false; renderPeer(true); }
}
function flushSoon() {
  if (!feedDirty && !asks.dirty && !ctlDirty && !newDirty) return;
  if (typingBlurT !== null) clearTimeout(typingBlurT);
  // let a tap on a button inside #view (e.g. Send) fire its click before redrawing; always wait,
  // because iOS Safari does not focus buttons on tap (relatedTarget is null there)
  typingBlurT = setTimeout(flushTypingDirty, 200);
}
view.addEventListener('focusout', flushSoon);
if (typeof document !== 'undefined' && document.addEventListener) document.addEventListener('selectionchange', function () { if (!viewSelecting()) flushSoon(); });
// a change nobody tapped: do not throw away the keyboard while an answer is being typed (drawn on blur or the next poll)
function renderAsksSoft() { if (askTyping()) { asks.dirty = true; return; } renderAsks(); }

// ---- In-chat ask: the open asks of the session whose chat is on screen show in place at the end of its feed ----
// Same cards, same answer function and endpoint as the Inbox (askCard / answerAsk). An ask belongs to a chat when its
// "from" ("<node>/<session>", the hub's phoneAsk) is the peer address. Open asks only, plus one answered on this page (its receipt line + Change stays for ASK_RECEIPT_MS, see askJustExpire); an expired or withdrawn one leaves.
function inChat() { return isRemote() && !!peer && screen === 'feed'; }
function chatAsks() {
  if (!inChat()) return [];
  return asks.list.filter(function (a) {
    return a && a.kind === 'ask' && (a.status === 'open' || (asks.just[String(a.ask_id)] && (a.status === 'answered' || a.status === 'consumed'))) && !asks.gone[String(a.ask_id)] && String(a.from || (a.from_node + '/' + a.from_session)) === peer;
  }).sort(function (x, y) { return (x.created_at || 0) - (y.created_at || 0); });
}
function chatAsksHtml() {
  asks.timeSig = askTimeSig();
  var l = chatAsks();
  return l.length ? '<div class="inask">' + l.map(askCardTodo).join('') + '</div>' : '';
}
// the Inbox page or the chat feed shows the cards: draw whichever is on screen
function redrawAsks(force) {
  if (asksView) { if (force) renderAsks(); else renderAsksSoft(); }
  else if (inChat() && lastSig) { if (!force && viewTyping()) asks.dirty = true; else renderPeer(true); }      // lastSig: the feed was drawn once (not a "No messages" flash before the thread loaded)
}

function renderAsks() {
  asks.dirty = false;
  if (inboxTab === 'reports') { renderReports(); return; }
  var st = view.scrollTop;
  title.textContent = 'Inbox';
  var html = inboxTabsHtml() + nightHtml() + retCardHtml() + askApproveHtml();
  stand.sig = standSig(); asks.timeSig = askTimeSig();
  if (asks.err) html += '<div class="banner bad">' + escapeHtml(asks.err) + '</div>';
  var items = asks.list.concat(Object.keys(asks.keep).map(function (k) { return asks.keep[k]; })).filter(function (a) { return !asks.hidden[String(a.ask_id)]; });      // askGoneExpire hid the rest
  var by = { blocking: [], open: [], info: [], answered: [] };
  items.forEach(function (a) { by[askGroup(a)].push(a); });
  var heads = { blocking: 'Needs an answer', open: 'Open questions', info: 'Notes' };
  var justDone = by.answered.filter(function (a) { return asks.just[String(a.ask_id)]; });      // answered on this page: stays as its receipt line
  by.answered = by.answered.filter(function (a) { return !asks.just[String(a.ask_id)]; });
  var orphanPick = by.answered.filter(function (a) { return askOrphanWait(a) && !askState(a); });
  by.answered = by.answered.filter(function (a) { return !(askOrphanWait(a) && !askState(a)); });
  if (justDone.length) html += justDone.map(askCardTodo).join('');
  ['blocking', 'open', 'info'].forEach(function (g) {
    var live = by[g].filter(function (a) { return !askState(a); }).length;      // an expired or withdrawn card stays greyed but is not counted
    if (by[g].length) html += '<h2>' + heads[g] + (live ? ' (' + live + ')' : '') + '</h2>' + by[g].map(askCardTodo).join('');
  });
  if (orphanPick.length) html += '<h2>Pick a session (' + orphanPick.length + ')</h2>' + orphanPick.map(askCardTodo).join('');
  if (by.answered.length) {
    html += '<button class="row" data-askans="1" type="button" aria-expanded="' + (asks.showAnswered ? 'true' : 'false') + '"><span class="rowmain"><div class="name">Answered (' + by.answered.length + ') ' + (asks.showAnswered ? '&#9662;' : '&#9656;') + '</div></span></button>';
    if (asks.showAnswered || (asks.focus && by.answered.some(function (a) { return a.ask_id === asks.focus; }))) html += by.answered.map(askCardTodo).join('');
  }
  if (!items.length && asks.loaded && !asks.err && !asks.stale) html += '<div class="banner">Nothing waiting. Questions and notes from your sessions show up here.</div>';
  if ((!asks.loaded && !asks.err) || asks.stale) html += '<div class="banner">Loading...</div>';      // after a resume the cards in memory may be old: never "Nothing waiting" until the list was read again
  var ctlh = awayHtml() + standHtml(); if (ctlh) html += '<h2>Controls</h2><div class="grp">' + ctlh + '</div>';
  var typing = askTypingId(), typingSel = typing ? askTypingSel() : null;
  view.innerHTML = html;
  view.scrollTop = st;
  if (typing) askRefocus(typing, typingSel);
  // a tapped ask (#/asks/<id>): scrolled to once, when it first shows
  if (asks.focus && asks.focusDone !== asks.focus && view.querySelector) {
    var fe = view.querySelector('[data-askcard="' + asks.focus + '"]');
    if (fe) {
      asks.focusDone = asks.focus; if (fe.scrollIntoView) fe.scrollIntoView({ block: 'center' });
      // the first scroll can run before the layout settled (a cold start): once more after ~300 ms, for the same ask only (one timer per first show: no loop)
      var f0 = asks.focus;
      setTimeout(function () {
        if (!asksView || asks.focus !== f0 || !view.querySelector) return;
        var again = view.querySelector('[data-askcard="' + f0 + '"]');
        if (again && again.scrollIntoView) again.scrollIntoView({ block: 'center' });
      }, 300);
    }
  }
}

function askFocusKnown() { return !asks.focus || asks.keep[asks.focus] || asks.list.some(function (a) { return a.ask_id === asks.focus; }); }
function askFocusStop() { if (asks.focusTimer !== null) clearTimeout(asks.focusTimer); asks.focusTimer = null; }
// the tapped ask is not in the list yet (the push can beat the list, or the list call raced): read the list again a few times
function askFocusCheck() {
  if (!asksView || !asks.focus || askFocusKnown()) { askFocusStop(); return; }
  if (asks.focusTimer !== null) return;
  if (asks.focusTries >= ASK_FOCUS_WAIT.length) { askTapGone(); return; }
  var f = asks.focus, last = asks.focusTries === ASK_FOCUS_WAIT.length - 1;
  asks.focusTimer = setTimeout(function () {
    asks.focusTimer = null;
    if (asksView && asks.focus === f && !askFocusKnown()) { if (last) asks.focusFinal = true; loadAsks(); }      // focusFinal: the next good read is the last word
  }, ASK_FOCUS_WAIT[asks.focusTries++]);
}
// A notification tap whose ask is still not on the hub's list after the last retry: say so (no session is known to go to) and stay on the Inbox.
function askTapGone() {
  if (!asks.tapFocus || asks.tapFocus !== asks.focus || !asks.focusFinal || !asks.lastOk) return;
  var id = asks.tapFocus;
  asks.tapFocus = ''; asks.focusFinal = false;
  trStep('ask-gone', false, 'tapped ' + clipStr(id, 26) + ' is not on the hub list after ' + ASK_FOCUS_WAIT.length + ' retries');
  toast('That question is gone');
}
// What a tapped ask turned out to be, judged once on the first good read of the list. Open: the Inbox stays on its card. Answered /
// consumed / withdrawn / expired: replace the Inbox by that session's thread (replace: Back does not return to the dead card) with a toast.
// Returns true when the page was moved away. The user's own navigation to #/asks/<id> never comes here (tapFocus is set by a tap only).
var ASK_GONE_TEXT = { withdrawn: 'That question was withdrawn', expired: 'That question expired', answered: 'That question was already answered', consumed: 'That question was already answered' };
function askTapCheck() {
  var id = asks.tapFocus;
  if (!id || !asksView || asks.focus !== id) return false;
  var a = asks.list.filter(function (x) { return x.ask_id === id; })[0] || asks.keep[id];
  if (!a) return false;      // not listed yet: askFocusCheck retries and judges at the end
  var st = askState(a) || (a.status === 'open' || askTerminal(a) || askOrphanWait(a) ? '' : String(a.status || 'gone'));
  asks.tapFocus = ''; asks.focusFinal = false; askFocusStop();
  if (!st) { trStep('ask-open', true, 'tapped ' + clipStr(id, 26) + ' is open'); return false; }
  var from = typeof a.from === 'string' && a.from.indexOf('/') > 0 ? a.from : (a.from_node && a.from_session ? a.from_node + '/' + a.from_session : '');
  var text = a.kind === 'info' ? 'That note is gone' : ASK_GONE_TEXT[st] || 'That question is gone';
  trStep('ask-redirect', !!from, 'tapped ' + clipStr(id, 26) + ' is ' + st + (from ? ' -> ' + clipStr('#/peer/' + from, 60) : ': no session known, staying'));
  toast(text);
  if (!from) return false;
  asks.tapRedir = '#/asks/' + id;      // trShown: the page left the target on purpose, that is not 'shown-wrong'
  var to = '#/peer/' + encodeURIComponent(from);
  if (typeof location.replace === 'function') location.replace(to); else location.hash = to;
  return true;
}

// force: a resume starts a new generation at once (what was in flight is dropped, however long it hangs)
function loadAsks(force) {
  if (asks.loading && !force && Date.now() - asks.loadAt < ASKS_LOAD_MAX) { asks.again = true; return Promise.resolve(); }
  var gen = ++asksGen;
  asks.loading = true; asks.loadAt = Date.now(); asks.again = false;
  return authed('GET', '/v1/chat/asks?session=' + SESSION + (asks.focus && /^ask_[a-z0-9]{8,40}$/.test(asks.focus) ? '&ask=' + asks.focus : '')).then(function (r) {
    if (gen !== asksGen) return;
    asks.loading = false; asks.stale = false;
    var counted = false, before = attentionSig();
    asks.lastOk = false;
    if (r.status === 200 && r.body && Array.isArray(r.body.asks)) {
      asks.lastOk = true;
      var next = r.body.asks.filter(function (a) { return a && typeof a.ask_id === 'string'; }), ids = {};
      next.forEach(function (a) { ids[a.ask_id] = true; delete asks.keep[a.ask_id]; if (asks.hidden[a.ask_id] && a.status === 'open') askGoneReopen(a.ask_id); });
      // what left the list since the last load (a note the phone has seen, an expired or withdrawn ask) stays on screen ASK_GONE_MS (askGoneExpire), or until the page is left
      asks.list.forEach(function (a) { if (!ids[a.ask_id]) { asks.keep[a.ask_id] = a; askGoneStart(a.ask_id); } });
      asks.list = next; asks.loaded = true; asks.err = '';
      counted = setAskCounts(r.body.counts);
    } else if (r.status !== -1) asks.err = errText(r, 'Could not load the Inbox');
    if (asks.again) { asks.again = false; return loadAsks(); }
    if (asksView) { if (inboxTab === 'asks') { if (asks.lastOk && askTapCheck()) return; renderAsksSoft(); markSeen(); askFocusCheck(); } }      // the Reports tab shows no notes: they are not "seen" there
    else if (inChat()) redrawAsks();
    else if ((counted || before !== attentionSig()) && !peer && !newScreen && !ctlView && !searchView && !todoView) renderList();      // the home badge and its "Needs attention" group
  });
}

// an info note is cleared on the hub once it has been drawn here
function markSeen() {
  var ids = asks.list.filter(function (a) { return a.kind === 'info' && a.status === 'open' && !asks.sent[a.ask_id]; }).map(function (a) { return a.ask_id; }).slice(0, 50);
  if (!ids.length) return;
  ids.forEach(function (id) { asks.sent[id] = true; });
  authed('POST', '/v1/chat/asks/seen', { session: SESSION, ask_ids: ids }).then(function (r) {
    if (r.status === 200) { setAskCounts(r.body && r.body.counts); markSeen(); }
    else ids.forEach(function (id) { delete asks.sent[id]; });
  });
}

function findAsk(id) { return asks.list.filter(function (a) { return a.ask_id === id; })[0] || asks.keep[id] || null; }
function replaceAsk(a) { var hit = false; asks.list = asks.list.map(function (x) { if (x.ask_id === a.ask_id) { hit = true; return a; } return x; }); if (!hit) asks.keep[a.ask_id] = a; }
// A tap on an option, a typed answer or "You decide" does not POST at once: the card waits ASK_UNDO_MS with the toast's Undo,
// then posts. Leaving the screen, hiding the page or pagehide flushes at once (askFlushAll). Tests set ASK_UNDO_MS = 0 for the old path.
function askSend(id, body) {
  if (asks.pend[id] || asks.busy[id]) return;
  asks.msg[id] = '';
  if (!(ASK_UNDO_MS > 0)) { answerAsk(id, body); return; }
  asks.pend[id] = { body: body };
  redrawAsks(true);
  asks.pend[id].timer = setTimeout(function () { askFlush(id); }, ASK_UNDO_MS);      // one state only: the card's "Sending in 5 s . Undo" line (no toast)
}
function askFlush(id) {
  var p = asks.pend[id]; if (!p) return;
  delete asks.pend[id];
  if (p.timer != null) clearTimeout(p.timer);
  toastClear(id);
  answerAsk(id, p.body);
}
function askUndo(id) {
  var p = asks.pend[id]; if (!p) return;
  delete asks.pend[id];
  if (p.timer != null) clearTimeout(p.timer);
  redrawAsks(true);      // the card comes back with its draft untouched
}
function askFlushAll() { Object.keys(asks.pend).forEach(askFlush); }
// Change on an answered card posts /reanswer; on a consumed one it first asks whether to tell the agent to redo
function askChangeSubmit(id, body) {
  var a = findAsk(id);
  if (a && a.status === 'consumed') { asks.notify[id] = body; redrawAsks(true); return; }
  reanswerAsk(id, body);
}
function deliverAsk(id, to) {
  if (asks.busy[id]) return;
  asks.busy[id] = true; asks.msg[id] = '';
  redrawAsks(true);
  return authed('POST', '/v1/chat/asks/deliver', { session: SESSION, ask_id: id, to: to }).then(function (r) {
    delete asks.busy[id];
    if (r.status === 200 && r.body && r.body.ask && typeof r.body.ask.ask_id === 'string') {
      replaceAsk(r.body.ask);
      setAskCounts(r.body.counts);
      toast('Sent to ' + (r.body.ask.orphan_to || to));
    } else {
      if (r.body && r.body.ask && typeof r.body.ask === 'object' && !Array.isArray(r.body.ask) && typeof r.body.ask.ask_id === 'string') {
        replaceAsk(r.body.ask);
        setAskCounts(r.body.counts);
      }
      asks.msg[id] = errText(r, 'Not sent');
      toast(asks.msg[id]);
    }
    redrawAsks(true);
  });
}

// Ask back: the typed text goes to the asking session as a chat message; the card stays open and unanswered
function askBack(id) {
  if (asks.pend[id] || asks.busy[id]) return;
  var text = String(asks.drafts[id] || '').trim();
  if (!text) { asks.msg[id] = 'Type a question first'; redrawAsks(); return; }
  asks.busy[id] = true; asks.msg[id] = '';
  redrawAsks(true);
  return authed('POST', '/v1/chat/asks/back', { session: SESSION, ask_id: id, text: text }).then(function (r) {
    delete asks.busy[id];
    if (r.status === 200) { delete asks.drafts[id]; toast('Asked; the question stays open'); }
    else { asks.msg[id] = errText(r, 'Could not send the question'); toast(asks.msg[id]); }
    redrawAsks(true);
  });
}

function reanswerAsk(id, body) {
  if (asks.busy[id]) return;
  asks.busy[id] = true; asks.msg[id] = '';
  redrawAsks(true);
  return authed('POST', '/v1/chat/asks/reanswer', Object.assign({ session: SESSION, ask_id: id }, body)).then(function (r) {
    delete asks.busy[id];
    if (r.status === 200 && r.body && r.body.ask && typeof r.body.ask.ask_id === 'string') {
      replaceAsk(r.body.ask);
      delete asks.drafts[id]; delete asks.change[id]; delete asks.notify[id];
      if (asks.just[id]) askJustStart(id);      // a changed answer shows its receipt line for a full lifetime again
      setAskCounts(r.body.counts);
      toast(r.body.notified ? 'The agent was told to redo' : 'Answer changed');
    } else if (r.status === 409 && r.body && r.body.error === 'consumed') {
      var b = Object.assign({}, body); delete b.notify;      // stale: the agent used the answer meanwhile, show the prompt
      asks.notify[id] = b; asks.change[id] = true;
    } else if (r.status === 409 && r.body && r.body.error === 'ask_closed') {
      asks.gone[id] = 'expired';
      askGoneStart(id);
      asks.msg[id] = 'This question is closed (expired or withdrawn)';
    } else {
      asks.msg[id] = errText(r, 'Could not change the answer');
      toast(asks.msg[id]);
    }
    redrawAsks(true);
  });
}

// The receipt line of an answered card has a lifetime: askJustExpire dismisses it (it leaves the chat feed; in the Inbox it moves from
// the top into Answered, receipt + Change stay there). A card the owner is using (Change form, consumed prompt, sending, typing) is looked at again later.
function askJustStop(id) { if (asks.justT[id] != null) clearTimeout(asks.justT[id]); delete asks.justT[id]; }
function askJustStart(id) { askJustStop(id); asks.justT[id] = setTimeout(function () { askJustExpire(id); }, ASK_RECEIPT_MS); }
function askJustExpire(id) {
  delete asks.justT[id];
  if (!asks.just[id]) return;
  if (asks.change[id] || asks.notify[id] || asks.busy[id] || asks.pend[id] || askTyping()) { asks.justT[id] = setTimeout(function () { askJustExpire(id); }, ASK_RECEIPT_RECHECK); return; }
  delete asks.just[id];
  redrawAsks();
}

// An expired / withdrawn card (asks.gone) and one that left the hub's list (asks.keep) stay greyed in the Inbox for ASK_GONE_MS, then askGoneExpire
// hides it (asks.hidden) without a route change. Only the Inbox shows them (the chat feed drops them at once). A card in use is looked at again later.
function askGoneStop(id) { if (asks.goneT[id] != null) clearTimeout(asks.goneT[id]); delete asks.goneT[id]; }
function askGoneStart(id) {
  id = String(id);
  if (!asksView || asks.hidden[id] || asks.goneT[id] != null) return;
  asks.goneT[id] = setTimeout(function () { askGoneExpire(id); }, ASK_GONE_MS);
}
function askGoneExpire(id) {
  delete asks.goneT[id];
  if (!asksView || (!asks.gone[id] && !asks.keep[id])) return;
  if (asks.change[id] || asks.notify[id] || asks.busy[id] || asks.pend[id] || asks.just[id] || askTyping()) { asks.goneT[id] = setTimeout(function () { askGoneExpire(id); }, ASK_RECEIPT_RECHECK); return; }
  asks.hidden[id] = true;
  redrawAsks();
}
// the ask is open again (a reopened ask, or a new frame / list with status open): it is a live card, not a leftover
function askGoneReopen(id) { id = String(id); askGoneStop(id); delete asks.hidden[id]; delete asks.gone[id]; delete asks.keep[id]; }

function answerAsk(id, body) {
  if (asks.busy[id]) return;
  asks.busy[id] = true; asks.msg[id] = '';
  redrawAsks(true);
  return authed('POST', '/v1/chat/asks/answer', Object.assign({ session: SESSION, ask_id: id }, body)).then(function (r) {
    delete asks.busy[id];
    if (r.status === 200 && r.body && r.body.ask && typeof r.body.ask.ask_id === 'string') {
      asks.list = asks.list.map(function (a) { return a.ask_id === id ? r.body.ask : a; });
      delete asks.drafts[id];
      asks.just[id] = true;      // the card stays as its receipt line (with Change) for ASK_RECEIPT_MS, or until the page is left
      askJustStart(id);
      setAskCounts(r.body.counts);
    } else if (r.status === 409 && r.body && r.body.error === 'already_answered') {
      asks.msg[id] = 'Already answered';
      asks.showAnswered = true;      // the card moves to Answered: open it so the other answer is seen
      toast('Already answered');
      loadAsks();
    } else if (r.status === 401 && r.body && r.body.error === 'approval_refused') {
      asks.msg[id] = 'The signature was not accepted';
    } else if (r.status === 403 && r.body && r.body.error === 'signature_required') {
      asks.msg[id] = 'A passkey signature is required';
    } else if (r.status === 409 && r.body && r.body.error === 'not_pending') {
      asks.msg[id] = 'This proposal is no longer pending';
      loadAsks();
    } else if (r.status === 409 && r.body && r.body.error === 'ask_closed') {
      asks.gone[id] = 'expired';
      askGoneStart(id);
      asks.msg[id] = 'This question is closed (expired or withdrawn)';
    } else {
      asks.msg[id] = errText(r, 'Could not send the answer');
      toast(asks.msg[id]);
    }
    redrawAsks(true);
  });
}

function onAskFrame(f) {
  var ev = '', data = [];
  f.split(/\r?\n/).forEach(function (l) {
    if (l.indexOf('event:') === 0) ev = l.slice(6).trim();
    else if (l.indexOf('data:') === 0) data.push(l.slice(5).replace(/^ /, ''));
  });
  if (!data.length) return;
  var d;
  try { d = JSON.parse(data.join('\n')); } catch (e) { return; }
  if (!d || typeof d !== 'object') return;
  var home = !asksView && !peer && !newScreen && !ctlView && !searchView && !todoView;
  if (ev === 'counts') {
    var c0 = setAskCounts(d);
    if (asksView && inboxTab === 'reports') loadReports();      // (re)connected: read the reports again
    else if (asksView || inChat()) loadAsks();      // (re)connected: no resume, read the list again
    else if (!asks.loaded) loadAsks();      // any other view: the home list's "Needs attention" group has no list yet
    else if (home && c0) renderList();
  } else if (ev === 'ask' && d.ask && typeof d.ask.ask_id === 'string') {
    var c1 = setAskCounts(d.counts);
    if ((d.event === 'expired' || d.event === 'withdrawn') && !askTerminal(d.ask)) {
      asks.gone[d.ask.ask_id] = d.event;
      askGoneStart(d.ask.ask_id);
      if (!asksView) asks.list = asks.list.filter(function (x) { return x.ask_id !== d.ask.ask_id; });      // not on the Inbox: drop it, the Inbox opened later starts without it (gone is reset there)
      if (asksView) renderAsksSoft();
      else if (inChat()) redrawAsks();
      else if (home) renderList();      // the open ask leaves the "Needs attention" group
    } else if (asksView || inChat()) { if (d.ask.status === 'open' && (asks.hidden[d.ask.ask_id] || asks.gone[d.ask.ask_id])) askGoneReopen(d.ask.ask_id); loadAsks(); }
    else {
      // the home list (and the screens in front of it) has no other reader of the list: keep its copy current
      asks.list = asks.list.filter(function (x) { return x.ask_id !== d.ask.ask_id; });
      if (d.ask.kind === 'ask' && d.ask.status === 'open') asks.list = [d.ask].concat(asks.list);
      if (home) renderList();
    }
  } else if (ev === 'report' && d.report && typeof d.report.report_id === 'string') {
    var c2 = setAskCounts(d.counts);
    if (asksView && inboxTab === 'reports') {
      if (d.event === 'deleted' && reports.focus === d.report.report_id) reports.detail = { id: reports.focus, report: null, err: 'This report was deleted.' };
      if (d.event === 'updated' && reports.focus === d.report.report_id) { reports.autoId = ''; loadReportDetail(reports.focus); }      // edited by its poster while open: the new text, unread again, read once drawn
      loadReports();
      renderReports();
    } else if (asksView) { if (c2) renderAsksSoft(); }      // the Asks tab: only the tab label (unread count) moves
    else if (c2 && home) renderList();
  }
}

function asksRetry() {
  if (asksTimer !== null || asksDead) return;
  var d = asksDelay;
  asksDelay = Math.min(asksDelay * 2, ASKS_RETRY_MAX);
  asksTimer = setTimeout(function () { asksTimer = null; openAsksStream(); }, d);
}

function openAsksStream() {
  if (asksAc || asksTimer !== null || asksDead || !isRemote() || typeof AbortController === 'undefined' || typeof TextDecoder === 'undefined') return;
  if (document.hidden) return;      // a hidden page does not reconnect; visibilitychange does it when it is shown again
  if (!creds.token) { register().then(function (ok) { if (ok) openAsksStream(); else asksRetry(); }); return; }
  var ac = new AbortController();
  asksAc = ac;
  var headers = authHeaders();
  headers.accept = 'text/event-stream';
  fetch('/v1/chat/asks/stream?session=' + SESSION, { headers: headers, cache: 'no-store', signal: ac.signal }).then(function (res) {
    if (!res.ok || !res.body) {
      if (res.status === 403) asksDead = true;
      else if ((res.status === 401 || res.status === 404 || res.status === 409) && !asksCleared) { creds.token = ''; asksCleared = true; }
      throw new Error('asks stream ' + res.status);
    }
    asksOk = true; asksDelay = ASKS_RETRY_MIN; asksCleared = false;
    var reader = res.body.getReader(), dec = new TextDecoder(), buf = '';
    function pump() {
      return reader.read().then(function (r) {
        if (r.done) throw new Error('closed');
        buf += dec.decode(r.value, { stream: true });
        var i;
        while ((i = buf.indexOf('\n\n')) >= 0) { onAskFrame(buf.slice(0, i)); buf = buf.slice(i + 2); }
        return pump();
      });
    }
    return pump();
  }).catch(function () {}).then(function () {
    if (asksAc !== ac) return;
    asksAc = null; asksOk = false;
    asksRetry();
  });
}
// a resume: whatever the stream was, it may be dead without an error (iOS suspended the app); drop it and start again
function dropAsksStream() {
  if (asksTimer !== null) clearTimeout(asksTimer);
  asksTimer = null; asksDelay = ASKS_RETRY_MIN; asksOk = false;
  if (asksAc) { var ac = asksAc; asksAc = null; try { ac.abort(); } catch (e) {} }
}

function tickAsks() {
  openAsksStream();
  if (inboxTab === 'reports') return asksOk ? Promise.resolve() : loadReports();      // the stream pushes; the poll is the fallback
  if (asks.dirty && !askTyping()) renderAsks();
  else if (stand.loaded && !askTyping() && standSig() !== stand.sig) renderAsks();      // a shown minute of a standing approval changed
  else if (!askTyping() && askTimeSig() !== asks.timeSig) renderAsks();      // a countdown or age line changed
  var work = [];
  if (!asksOk) work.push(loadAsks());
  if (Date.now() - awayS.at > 15000) work.push(loadAway());
  return Promise.all(work);
}

// ---- Inbox, Reports tab (hub/reports.js, docs/MOBILE.md "Reports"): morning / final reports that sessions posted ----
// Same page and stream as the asks above (asksView stays true, inboxTab says which tab shows). A report is text an agent wrote: titles,
// senders, previews and ids go through escapeHtml, the body goes through mdHtml (escapes first, emits only its own tags, http(s) links).

var inboxTab = 'asks';         // 'asks' | 'reports'; remembered for the life of the page
var reports = { list: [], arch: [], counts: { unread: 0, total: 0, archived: 0 }, loaded: false, loading: false, again: false, err: '', loadAt: 0,
  showArch: false, filter: '', focus: '', detail: null, autoId: '', busy: false, busy2: false, msg: '', delArm: false, drawnKey: '', imgs: {}, zoom: '',
  snzFor: '', showSnz: false };
var reportsGen = 0, reportDetailGen = 0;
var REPORT_ID_RE = /^rep_[A-Za-z0-9]{1,60}$/;

function inboxTabsHtml() {
  var n = asks.counts.reports;
  function tab(id, label) {
    var on = inboxTab === id;
    return '<button class="intab' + (on ? ' on' : '') + '" type="button" role="tab" aria-selected="' + (on ? 'true' : 'false') + '" data-inbtab="' + id + '">' + label + '</button>';
  }
  return '<div class="intabs" role="tablist">' + tab('asks', 'Asks') + tab('reports', 'Reports' + (n > 0 ? ' (' + escapeHtml(n) + ')' : '')) + '</div>';
}

// the list answer carries { unread, total, archived }: keep the Reports tab number (asks.counts.reports) in step with it.
// The badge is the hub's own number (not every unread report counts): it arrives with the counts of the stream or the poll
function setReportCounts(c) {
  if (!c || typeof c !== 'object') return false;
  var n = { unread: Number(c.unread) || 0, total: Number(c.total) || 0, archived: Number(c.archived) || 0 };
  var changed = JSON.stringify(n) !== JSON.stringify(reports.counts);
  reports.counts = n;
  var d = n.unread - asks.counts.reports;
  if (d) { asks.counts.reports = n.unread; changed = true; }
  syncAppBadge();
  return changed;
}

// the source filter of the list: '' = All, 'session' = Sessions, 'node' = Jobs (reports a cron job or script posted)
var REPORT_FILTERS = [['', 'All'], ['session', 'Sessions'], ['node', 'Jobs']];
function reportChipsHtml() {
  return '<div class="repchips" role="group" aria-label="Filter reports">' + REPORT_FILTERS.map(function (f) {
    return '<button class="repchip" type="button" aria-pressed="' + (reports.filter === f[0] ? 'true' : 'false') + '" data-repfilter="' + (f[0] || 'all') + '">' + f[1] + '</button>';
  }).join('') + '</div>' + (reports.counts.unread > 0 ? '<div class="repchips"><button class="repchip" type="button" data-repreadall="1">Mark all read</button></div>' : '');
}
function reportSrcQ() { return reports.filter ? '&source=' + reports.filter : ''; }
// the "job" tag of a report that a node-level sender (cron, script, CLI) posted; via is the optional label it gave
function reportJobTag(r) { return r.source === 'node' ? '<span class="dgb">job' + (r.via ? ' &middot; ' + escapeHtml(r.via) : '') + '</span> ' : ''; }

// the sandboxed frame of an HTML report: the body is never part of the page DOM, only the (fully escaped) srcdoc attribute value
var REPORT_FRAME_CSP = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; style-src \'unsafe-inline\'">';
function reportFrameHtml(body) {
  return '<div class="repnote">HTML report (sandboxed, no scripts)</div><iframe class="repframe" sandbox="" referrerpolicy="no-referrer" title="Report" srcdoc="' + escapeHtml(REPORT_FRAME_CSP + String(body == null ? '' : body)) + '"></iframe>';
}

function reportFrom(r) { return String(r.from_name || r.from_agent || r.from_session || r.from_node || 'unknown'); }
// the sender and, when it says more, the node it came from: returns escaped HTML, so never escape it again
function reportWhere(r) { var from = reportFrom(r), node = typeof r.from_node === 'string' ? r.from_node : ''; return escapeHtml(from) + (node && node !== from ? ' &middot; ' + escapeHtml(node) : ''); }
function reportOk(r) { return !!r && typeof r === 'object' && typeof r.report_id === 'string'; }
function reportPut(m) {
  if (!reportOk(m)) return;
  [reports.list, reports.arch].forEach(function (l, i) {
    var at = -1;
    l.forEach(function (x, k) { if (x.report_id === m.report_id) at = k; });
    var mine = i === 0 ? !m.archived_at : !!m.archived_at;
    if (at >= 0 && mine) l[at] = m;
    else if (at >= 0) l.splice(at, 1);
  });
}
function reportDrop(id) {
  reports.list = reports.list.filter(function (x) { return x.report_id !== id; });
  reports.arch = reports.arch.filter(function (x) { return x.report_id !== id; });
}

function reportCard(r) {
  var id = String(r.report_id), unread = !r.read_at;
  var kind = r.kind === 'morning' || r.kind === 'final' ? '<span class="dgb">' + r.kind + '</span> ' : '';
  return '<button class="row repc' + (unread ? ' unread' : '') + '" type="button" data-repopen="' + escapeHtml(id) + '"><span class="rowmain">' +
    '<div class="name">' + (unread ? '<span class="repdot" role="img" aria-label="unread"></span>' : '') + '<span class="rtitle">' + escapeHtml(r.title) + '</span></div>' +
    '<div class="sub">' + kind + reportJobTag(r) + reportWhere(r) + (r.created_at ? ' &middot; ' + (r.updated_at > r.created_at ? 'edited ' + escapeHtml(ago(r.updated_at)) : escapeHtml(ago(r.created_at))) : '') + '</div>' +
    (r.preview ? '<div class="sub repprev">' + escapeHtml(plainMd(r.preview)) + '</div>' : '') +
    (r.snoozed_until > Date.now() ? '<div class="sub">snoozed until ' + escapeHtml(clock(r.snoozed_until)) + '</div>' : '') + '</span></button>';
}

function reportsListHtml() {
  var h = inboxTabsHtml() + reportChipsHtml();
  if (reports.err) h += '<div class="banner bad">' + escapeHtml(reports.err) + '</div>';
  var now = Date.now();
  var live = reports.list.filter(function (r) { return !r.archived_at && !(r.snoozed_until > now); });      // the report= the deep link forced in may be an archived one
  var snz = reports.list.filter(function (r) { return !r.archived_at && r.snoozed_until > now; });
  live.forEach(function (r) {
    h += reportCard(r);
    if (reports.snzFor === r.report_id) h += reportSnzHtml(r.report_id);
  });
  var na = reports.counts.archived;
  if (reports.loaded && !live.length && !reports.err) {
    h += '<div class="banner">' + (na > 0 ? (reports.filter === 'session' ? 'No reports from sessions in the inbox. Archived ones may be below.' : reports.filter === 'node' ? 'No reports from jobs in the inbox. Archived ones may be below.' : 'No reports in the inbox. Archived ones are below.') : reports.filter === 'session' ? 'No reports from sessions yet.' : reports.filter === 'node' ? 'No reports from jobs yet. Cron jobs and scripts that post a report show up here.' : 'No reports yet. Morning and final reports from your sessions stack up here.') + '</div>';
  }
  if (!reports.loaded && !reports.err) h += '<div class="banner">Loading...</div>';
  if (snz.length || reports.showSnz) {
    h += '<button class="row" data-repsnzfold="1" type="button" aria-expanded="' + (reports.showSnz ? 'true' : 'false') + '"><span class="rowmain"><div class="name">Snoozed (' + escapeHtml(snz.length) + ') ' + (reports.showSnz ? '&#9662;' : '&#9656;') + '</div></span></button>';
    if (reports.showSnz) snz.forEach(function (r) {
      h += reportCard(r);
      if (reports.snzFor === r.report_id) h += reportSnzHtml(r.report_id);
    });
  }
  if (na > 0 || reports.showArch) {
    h += '<button class="row" data-repfold="1" type="button" aria-expanded="' + (reports.showArch ? 'true' : 'false') + '"><span class="rowmain"><div class="name">Archived (' + escapeHtml(na) + ') ' + (reports.showArch ? '&#9662;' : '&#9656;') + '</div></span></button>';
    if (reports.showArch) h += reports.arch.map(reportCard).join('');
  }
  return h;
}

// ---- images of a markdown report: fetched with the token, shown from a blob: URL, never from the hub URL itself ----
var REPORT_IMG_TYPES = ['image/png', 'image/jpeg', 'image/webp'];
function reportImgFetch(rid, name) {
  var go = function () { return fetch('/v1/chat/reports/image?session=' + SESSION + '&report_id=' + encodeURIComponent(rid) + '&name=' + encodeURIComponent(name), { headers: authHeaders(), cache: 'no-store' }); };
  return go().then(function (res) {
    if (res.status === 401 || res.status === 409) return register().then(function (ok) { return ok ? go() : res; });
    return res;
  }).then(function (res) {
    if (!res.ok) return null;
    return res.blob().then(function (b) {
      var t = String(b && b.type || '').split(';')[0].trim().toLowerCase();
      return REPORT_IMG_TYPES.indexOf(t) >= 0 ? b : null;
    });
  }).catch(function () { return null; });
}
// the cache value: 'loading' | 'fail' | a blob: URL
function reportImg(rid, name) {
  var key = rid + '\n' + name, u = reports.imgs[key];
  if (u) return u;
  reports.imgs[key] = 'loading';
  reportImgFetch(rid, name).then(function (b) {
    var url = b ? URL.createObjectURL(b) : 'fail';
    if (reports.imgs[key] !== 'loading') { if (b) { try { URL.revokeObjectURL(url); } catch (e) {} } return; }   // the reader moved on meanwhile
    reports.imgs[key] = url;
    if (reports.focus === rid && asksView && inboxTab === 'reports') renderReports();
  });
  return 'loading';
}
function reportImgsDrop() {
  Object.keys(reports.imgs).forEach(function (k) {
    var u = reports.imgs[k];
    if (typeof u === 'string' && u.indexOf('blob:') === 0) { try { URL.revokeObjectURL(u); } catch (e) {} }
  });
  reports.imgs = {}; reports.zoom = '';
}

// A markdown body that opens with an H1 equal to the report title would show the title twice: drop that first line.
function reportBodyNoTitle(rep) {
  var body = String(rep.body == null ? '' : rep.body);
  var m = /^\s*#[ \t]+([^\r\n]*?)[ \t]*#*[ \t]*(?:\r?\n|$)/.exec(body);
  if (m && m[1].trim().toLowerCase() === String(rep.title == null ? '' : rep.title).trim().toLowerCase()) return body.slice(m[0].length);
  return body;
}
// the reader split so a re-render can leave the sandboxed frame (repcontent) alone: head, content and foot are drawn apart
function reportReaderParts() {
  var d = reports.detail, rep = d && d.report;
  var head = '';      // the header back button leaves the report (route label #/reports); no second Back in the page
  if (!d) return { head: head + '<div class="banner">Loading...</div>', content: '', foot: '', key: '' };
  if (d.err) head += '<div class="banner bad" role="alert">' + escapeHtml(d.err) + '</div>';
  if (!rep) return { head: head, content: '', foot: '', key: '' };
  var from = reportFrom(rep), off = reports.busy ? ' disabled' : '';
  head += '<h1 class="reptitle">' + escapeHtml(rep.title) + '</h1>';
  head += '<div class="repmeta"><span class="achip k' + agentHue(from) + '"><i></i><span>' + reportWhere(rep) + '</span></span>';
  if (rep.kind === 'morning' || rep.kind === 'final') head += '<span class="dgb">' + rep.kind + '</span>';
  if (rep.source === 'node') head += '<span class="dgb">job' + (rep.via ? ' &middot; ' + escapeHtml(rep.via) : '') + '</span>';
  if (rep.archived_at) head += '<span class="dgb">archived</span>';
  if (rep.snoozed_until > Date.now()) head += '<span class="dgb">snoozed until ' + escapeHtml(clock(rep.snoozed_until)) + '</span>';
  if (rep.created_at) head += '<span>' + escapeHtml(clock(rep.created_at)) + ' &middot; ' + escapeHtml(ago(rep.created_at)) + '</span>';
  if (rep.updated_at > rep.created_at) head += '<span class="repedited">edited ' + escapeHtml(clock(rep.updated_at)) + '</span>';
  head += '</div>';
  if (rep.project) head += '<div class="repmeta"><span>' + escapeHtml(rep.project) + '</span></div>';
  var content = rep.format === 'html' ? reportFrameHtml(rep.body)      // never in the page DOM: a sandboxed frame without any allow- token
    : '<div class="md repbody">' + mdHtml(reportBodyNoTitle(rep), { images: (rep.images || []).map(function (x) { return x.name; }), src: function (n) { return reportImg(rep.report_id, n); } }) + '</div>';
  var foot = '';
  if (reports.msg) foot += '<div class="dgmsg bad">' + escapeHtml(reports.msg) + '</div>';
  if (reports.delArm) {
    foot += '<div class="repask" role="group" aria-label="Confirm delete">Delete this report for good?</div><div class="dgact">' +
      '<button class="startbtn alt repdel" type="button" data-repdelgo="1"' + off + '>Delete</button><button class="startbtn alt" type="button" data-repdelcancel="1"' + off + '>Cancel</button></div>';
  } else if (reports.snzFor === rep.report_id) {
    foot += reportSnzHtml(rep.report_id);
  } else {
    foot += '<div class="dgact">' +
      (typeof rep.from_session === 'string' && rep.from_session && typeof rep.from_node === 'string' ? '<button class="startbtn alt" type="button" data-repdiscuss="1"' + off + '>Discuss</button>' : '') +
      '<button class="startbtn alt" type="button" data-repmark="1"' + off + '>' + (rep.read_at ? 'Mark unread' : 'Mark read') + '</button>' +
      '<button class="startbtn alt" type="button" data-reparch="1"' + off + '>' + (rep.archived_at ? 'Unarchive' : 'Archive') + '</button>' +
      (rep.snoozed_until > Date.now()
        ? '<button class="startbtn alt" type="button" data-repsnzoff="1"' + off + '>Unsnooze</button>'
        : '<button class="startbtn alt" type="button" data-repsnzopen="1"' + off + '>Snooze</button>') +
      '<button class="startbtn alt repdel" type="button" data-repdel="1"' + off + '>Delete</button>' +
      '<button class="startbtn alt reptodo" type="button"' + off + '>-&gt; Todo</button></div>';
  }
  var key = rep.format === 'html' ? reports.focus + '\n' + String(rep.body == null ? '' : rep.body) : '';
  return { head: head, content: content, foot: foot, key: key };
}

// ---- "Discuss this report": open the thread of the session that posted it, with the first line prefilled ----
// The prefill is set before the hash changes and applied by route() when that thread is entered (a draft in the composer wins);
// any other route, and PREFILL_MS, drops it.
var pendingPrefill = null;      // { peer, text, at }
var PREFILL_MS = 30000;
function reportDiscuss() {
  var rep = reports.detail && reports.detail.report;
  if (!rep || typeof rep.from_session !== 'string' || !rep.from_session || typeof rep.from_node !== 'string') return;
  // the live peer record of the posting session (an online one wins); the node/session key is the fallback
  var best = null;
  (Array.isArray(peers) ? peers : []).forEach(function (p) {
    if (!p || p.node !== rep.from_node || p.session !== rep.from_session) return;
    if (!best || (!best.online && p.online)) best = p;
  });
  var target = best ? pkey(best) : rep.from_node + '/' + rep.from_session;
  var t = String(rep.title == null ? '' : rep.title).replace(/\s+/g, ' ').trim();
  if (t.length > 80) t = t.slice(0, 80) + '…';
  pendingPrefill = { peer: target, text: 'Re report "' + t.replace(/"/g, "'") + '": ', at: Date.now() };
  location.hash = '#/peer/' + encodeURIComponent(target);
}

// the full-screen view of one image: only a blob: URL from the cache is ever shown
function reportZoomHtml() {
  var name = reports.zoom, rep = reports.detail && reports.detail.report;
  if (!name || !rep) return '';
  var u = reports.imgs[rep.report_id + '\n' + name];
  if (typeof u !== 'string' || u.indexOf('blob:') !== 0) return '';
  return '<div class="imgbox" data-imgclose="1"><img alt="' + escapeHtml(name) + '" src="' + escapeHtml(u) + '"></div>';
}

function reportReaderHtml() {
  var p = reportReaderParts();
  return '<div class="repread" data-repread="' + escapeHtml(reports.focus) + '"><div id="rephead">' + p.head + '</div><div id="repcontent">' + p.content + '</div><div id="repfoot">' + p.foot + '</div>' + reportZoomHtml() + '</div>';
}

function renderReports() {
  var st = view.scrollTop;
  title.textContent = reports.focus ? 'Report' : 'Inbox';
  if (!reports.focus) {
    reports.drawnKey = '';
    view.innerHTML = reportsListHtml();
  } else {
    var p = reportReaderParts();
    var hd = document.getElementById('rephead'), ft = document.getElementById('repfoot');
    if (p.key && reports.drawnKey === p.key && hd && ft) {      // the same html body is on screen: only the head and the foot move, the frame stays
      hd.innerHTML = p.head;
      ft.innerHTML = p.foot;
    } else {
      view.innerHTML = reportReaderHtml();
      mmdScan();
      reports.drawnKey = p.key;
    }
  }
  view.scrollTop = st;
}

// entering the Inbox on the Reports tab (rid = the report to read, '' = the list); fresh: the page was not showing the Inbox before
function reportsRoute(rid, fresh) {
  if (fresh || rid !== reports.focus) { reports.detail = null; reports.msg = ''; reports.autoId = ''; view.scrollTop = 0; reportImgsDrop(); }
  reports.focus = rid; reports.delArm = false; reports.busy = false; reports.snzFor = ''; reports.drawnKey = '';
}
function reportsLeaveTab() { reports.focus = ''; reports.detail = null; reports.msg = ''; reports.autoId = ''; reports.delArm = false; reports.busy = false; reports.snzFor = ''; reports.drawnKey = ''; reportImgsDrop(); }

function loadReports(force) {
  if (reports.loading && !force && Date.now() - reports.loadAt < ASKS_LOAD_MAX) { reports.again = true; return Promise.resolve(); }
  var gen = ++reportsGen;
  reports.loading = true; reports.loadAt = Date.now(); reports.again = false;
  var q = '/v1/chat/reports?session=' + SESSION + reportSrcQ();
  var calls = [authed('GET', q + '&archived=0' + (REPORT_ID_RE.test(reports.focus) ? '&report=' + reports.focus : ''))];
  if (reports.showArch) calls.push(authed('GET', q + '&archived=1'));
  return Promise.all(calls).then(function (rs) {
    if (gen !== reportsGen) return;
    reports.loading = false;
    var r = rs[0], counted = false;
    if (r.status === 200 && r.body && Array.isArray(r.body.reports)) {
      reports.list = r.body.reports.filter(reportOk);
      if (rs[1] && rs[1].status === 200 && rs[1].body && Array.isArray(rs[1].body.reports)) reports.arch = rs[1].body.reports.filter(reportOk);
      reports.loaded = true; reports.err = '';
      counted = setReportCounts(r.body.counts);
    } else if (r.status !== -1) reports.err = errText(r, 'Could not load the reports');
    if (reports.again) { reports.again = false; return loadReports(); }
    if (asksView && inboxTab === 'reports') renderReports();
    else if (counted && !asksView && !peer && !newScreen && !ctlView && !searchView && !todoView) renderList();      // the home badge
  });
}

// the full report (the list has no body); the answer does not mark it read, the page does once it is drawn
function loadReportDetail(id) {
  var gen = ++reportDetailGen;
  if (!REPORT_ID_RE.test(id)) { reports.detail = { id: id, report: null, err: 'This link does not point to a report.' }; renderReports(); return Promise.resolve(); }
  return authed('GET', '/v1/chat/reports/get?session=' + SESSION + '&report_id=' + encodeURIComponent(id)).then(function (r) {
    if (gen !== reportDetailGen || reports.focus !== id || !asksView || inboxTab !== 'reports') return;
    if (r.status === 200 && r.body && reportOk(r.body.report)) reports.detail = { id: id, report: r.body.report, err: '' };
    else if (r.status === 404) reports.detail = { id: id, report: null, err: 'This report no longer exists.' };
    else if (r.status !== -1) reports.detail = { id: id, report: reports.detail && reports.detail.report || null, err: errText(r, 'Could not load the report') };
    else return;
    renderReports();
    if (reports.detail.report) reportAutoRead(reports.detail.report);
  });
}

// opening a report marks it read once it is on screen; "Mark unread" goes back to the list, so it is not undone at once
function reportAutoRead(rep) {
  if (rep.read_at || reports.autoId === rep.report_id) return;
  var id = reports.autoId = rep.report_id;
  authed('POST', '/v1/chat/reports/read', { session: SESSION, report_id: id, read: true }).then(function (r) {
    if (r.status !== 200 || !r.body) { if (reports.autoId === id) reports.autoId = ''; return; }
    setReportCounts(r.body.counts);
    var m = Array.isArray(r.body.reports) ? r.body.reports[0] : null;
    if (reportOk(m)) {
      reportPut(m);
      if (reports.detail && reports.detail.report && reports.detail.report.report_id === id) reports.detail.report.read_at = m.read_at;
    }
    if (asksView && inboxTab === 'reports') renderReports();
    else if (!asksView && !peer && !newScreen && !ctlView && !searchView && !todoView) renderList();
  });
}

// Mark unread / Archive / Unarchive / Delete from the reader; success leaves the reader for the list
function reportAct(kind) {
  var rep = reports.detail && reports.detail.report;
  if (!rep || reports.busy) return;
  var id = rep.report_id, path, body, done;
  if (kind === 'mark') { path = '/v1/chat/reports/read'; body = { session: SESSION, report_id: id, read: !rep.read_at }; done = rep.read_at ? 'Marked unread' : 'Marked read'; }
  else if (kind === 'arch') { path = '/v1/chat/reports/archive'; body = { session: SESSION, report_id: id, archived: !rep.archived_at }; done = rep.archived_at ? 'Moved back to the inbox' : 'Archived'; }
  else { path = '/v1/chat/reports/delete'; body = { session: SESSION, report_id: id }; done = 'Deleted'; }
  reports.busy = true; reports.msg = ''; reports.delArm = false;
  renderReports();
  return authed('POST', path, body).then(function (r) {
    reports.busy = false;
    if (r.status === 200 && r.body) {
      setReportCounts(r.body.counts);
      if (kind === 'del') reportDrop(id);
      else reportPut(Array.isArray(r.body.reports) ? r.body.reports[0] : r.body.report);
      toast(done);
      if (asksView && inboxTab === 'reports' && reports.focus === id) location.hash = '#/reports';
      return;
    }
    if (r.status === 404 && kind === 'del') { reportDrop(id); loadReports(); if (reports.focus === id) location.hash = '#/reports'; return; }
    reports.msg = errText(r, 'Could not update the report');
    toast(reports.msg);
    if (asksView && inboxTab === 'reports') renderReports();
  });
}

// every report in the inbox, read at once: the page sets read_at on the list it may not have reloaded yet
function reportReadAll() {
  if (reports.busy2 || !(reports.counts.unread > 0)) return;
  reports.busy2 = true;
  var src = reports.filter === 'session' || reports.filter === 'node' ? reports.filter : '';
  var body = { session: SESSION };
  if (src) body.source = src;
  return authed('POST', '/v1/chat/reports/readall', body).then(function (r) {
    reports.busy2 = false;
    if (r.status === 200 && r.body) {
      (Array.isArray(r.body.reports) ? r.body.reports : []).forEach(function (m) { if (reportOk(m)) reportPut(m); });
      var now = Date.now();
      reports.list.forEach(function (x) { if (!x.read_at && (!src || x.source === src)) x.read_at = now; });
      setReportCounts(r.body.counts);
      toast('Marked ' + (Number(r.body.changed) || 0) + ' read');
      loadReports(true);
      renderReports();
      return;
    }
    toast(errText(r, 'Could not mark reports read'));
  });
}

// the snooze choices of the moment: in an hour, tonight's 20:00 when it is still ahead, tomorrow at 08:00
function snoozeChoices(now) {
  var out = [{ id: '1h', label: 'In 1 hour', until: now + 3600000 }];
  var eve = new Date(now);
  eve.setHours(20, 0, 0, 0);
  if (eve.getTime() - now >= 30 * 60000) out.push({ id: 'tonight', label: 'Tonight 20:00', until: eve.getTime() });
  var mor = new Date(now);
  mor.setDate(mor.getDate() + 1);
  mor.setHours(8, 0, 0, 0);
  out.push({ id: 'tomorrow', label: 'Tomorrow 08:00', until: mor.getTime() });
  return out;
}
function reportSnzHtml(id) {
  var h = '<div class="repsnz" role="group" aria-label="Snooze">';
  snoozeChoices(Date.now()).forEach(function (c) {
    h += '<button class="repchip" type="button" data-repsnz="' + escapeHtml(id) + '|' + c.id + '">' + escapeHtml(c.label) + '</button>';
  });
  return h + '<button class="repchip" type="button" data-repsnzx="1">Cancel</button></div>';
}
function reportSnoozeUntil(id, until) {
  return authed('POST', '/v1/chat/reports/snooze', { session: SESSION, report_id: id, until: until }).then(function (r) {
    if (r.status === 200 && r.body) {
      var sm = Array.isArray(r.body.reports) ? r.body.reports[0] : null;
      reportPut(sm);
      if (sm && reports.detail && reports.detail.report && reports.detail.report.report_id === id) reports.detail.report.snoozed_until = sm.snoozed_until;
      setReportCounts(r.body.counts);
      reports.snzFor = '';
      if (asksView && inboxTab === 'reports') renderReports();
      return true;
    }
    toast(errText(r, 'Could not snooze'));
    if (asksView && inboxTab === 'reports') renderReports();
    return false;
  });
}
function reportSnooze(id, choiceid) {
  var choice = null;
  snoozeChoices(Date.now()).forEach(function (c) { if (c.id === choiceid) choice = c; });
  if (!choice) snoozeChoices(Date.now() - 120000).forEach(function (c) { if (c.id === choiceid) choice = c; });      // the strip was drawn a minute ago: 'tonight' must still resolve
  if (!choice) return;
  var until = choice.until;
  reports.snzFor = '';
  return reportSnoozeUntil(id, until).then(function (ok) {
    if (!ok) return;
    toast('Snoozed until ' + clock(until), { fn: function () { reportSnoozeUntil(id, null); } });
    if (reports.focus === id) location.hash = '#/reports';
    renderReports();
  });
}

// swipe left on a card: archive it at once (the reader's Archive button stays the accessible way), Undo in the toast
var archUndo = [], archUndoAt = 0;
function reportArchiveSwipe(id) {
  var at = -1;
  reports.list.forEach(function (x, k) { if (x.report_id === id) at = k; });
  if (at < 0) return;
  var copy = reports.list[at];
  reports.list.splice(at, 1);
  renderReports();
  return authed('POST', '/v1/chat/reports/archive', { session: SESSION, report_id: id, archived: true }).then(function (r) {
    if (r.status === 200 && r.body && reportOk(r.body.report)) {
      reportPut(r.body.report);
      setReportCounts(r.body.counts);
      if (Date.now() - archUndoAt > 5500) archUndo = [];
      archUndoAt = Date.now(); archUndo.push(id);      // two quick swipes: one Undo brings both back
      toast('Archived', { fn: function () { var ids = archUndo; archUndo = []; ids.forEach(function (x) { reportUndoArchive(x); }); } });
      if (asksView && inboxTab === 'reports') renderReports();
      return;
    }
    if (!reports.list.some(function (x) { return x.report_id === id; })) reports.list.splice(Math.min(at, reports.list.length), 0, copy);      // a reload may have put it back already
    toast(errText(r, 'Could not archive'));
    if (asksView && inboxTab === 'reports') renderReports();
  });
}
function reportUndoArchive(id) {
  return authed('POST', '/v1/chat/reports/archive', { session: SESSION, report_id: id, archived: false }).then(function (r) {
    if (r.status === 200 && r.body && reportOk(r.body.report)) {
      reportPut(r.body.report);
      setReportCounts(r.body.counts);
      loadReports(true);
      toast('Moved back to the inbox');
      return;
    }
    toast(errText(r, 'Could not move the report back'));
  });
}

// ---- start and stop sessions (hub/control.js, bin/mesh-agentd.js); only on the passkey origin ----

function isRemote() { return typeof REMOTE !== 'undefined'; }

function ctlHasAgentd(node) {
  return isRemote() && (ctl.machines || []).some(function (m) { return m && m.node === node && m.online; });
}

function ctlRunning() {
  var out = [];
  Object.keys(ctl.sessions).forEach(function (node) {
    (ctl.sessions[node] || []).forEach(function (x) { if (x.status === 'running' || x.status === 'starting' || x.status === 'idle') out.push({ node: node, s: x }); });
  });
  return out;
}

// A live session an agentd started merges into the row of the peer that runs the same claude session (its session_id):
// one row, which carries the Stop button, and no entry in "Started from here". Two matching peers: the online one wins.
// byPeer: peer key -> { node, s }; byKey: 'node|id' -> true.
function ctlMerge() {
  var out = { byPeer: {}, byKey: {} };
  if (!isRemote()) return out;
  var own = me ? me + '/' + SESSION : '', bySess = {};
  peers.forEach(function (p) {
    if (!p || p.chat || p.address === own || p.session === 'agentd' || !p.session_id) return;
    var cur = bySess[p.session_id];
    if (!cur || (p.online && !cur.online) || (p.online === cur.online && (p.last_seen || 0) > (cur.last_seen || 0))) bySess[p.session_id] = p;
  });
  var taken = {};
  ctlRunning().forEach(function (r) {
    var p = bySess[r.s.claude_session];
    if (!p || p.node !== r.node || taken[pkey(p)]) return;
    taken[pkey(p)] = true;
    out.byPeer[pkey(p)] = r;
    out.byKey[r.node + '|' + r.s.id] = true;
  });
  return out;
}

function newTileHtml() {
  return '<button class="tile" data-new="1" type="button" aria-label="New session"><svg class="i l" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg><span class="tlab">New session</span></button>';
}

function todoTileHtml() {
  if (!isRemote()) return '';
  var n = todoOpen().filter(function (t) { return !todoSent(t); }).length;
  return '<button class="tile" data-todotile="1" type="button" aria-label="Todo, ' + escapeHtml(n) + ' open">' +
    '<svg class="i l" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6h11M9 12h11M9 18h11"/><path d="m3 6 1.5 1.5L7 5"/><path d="m3 12 1.5 1.5L7 11"/><path d="m3 18 1.5 1.5L7 17"/></svg>' +
    '<span class="tlab">Todo</span>' + (n > 0 ? '<span class="badge">' + escapeHtml(n) + '</span>' : '') + '</button>';
}

function ctlHtml() {
  if (!isRemote()) return '';
  ctl.drawn = ctl.json;
  var html = '';
  var merges = ctlMerge();
  var run = ctlRunning().filter(function (r) { return !merges.byKey[r.node + '|' + r.s.id]; });
  if (run.length) {
    html += '<h2>Started from here (' + run.length + ')</h2><div class="grp">';
    run.forEach(function (r) {
      var key = r.node + '|' + r.s.id;
      var base = String(r.s.dir || '').split(/[\\\/]/).filter(Boolean).pop() || r.s.dir;
      html += '<div class="row"><button class="rowmain" data-ctl="' + escapeHtml(key) + '" type="button" style="border:0;background:none;text-align:left;padding:0"><div class="name">' + escapeHtml(r.s.title || r.s.name || base) + '<span class="chip' + (r.s.status === 'running' ? ' st-running' : '') + '">' + escapeHtml(r.s.status) + '</span></div>' +
        '<div class="sub">' + escapeHtml(r.node) + ' &middot; ' + escapeHtml(r.s.dir) + '</div>' +
        (r.s.last_result ? '<div class="sub">' + escapeHtml(short(r.s.last_result, 80)) + '</div>' : '') + '</button>' +
        '<button class="stopbtn' + (stopArm === key ? ' arm' : '') + '" data-stop="' + escapeHtml(key) + '" type="button">' + (stopArm === key ? 'Tap to stop' : 'Stop') + '</button></div>';
    });
    html += '</div>';
  }
  return html;
}

// ---- provider balance line (DeepSeek): one line above the controls; the freshest ok entry per provider ----

var BAL_STALE_MS = 90 * 60000;
function balLines() {
  var best = {};
  (bal.list || []).forEach(function (e) {
    if (!e || typeof e.provider !== 'string') return;
    if (!e.currency || e.total_balance === undefined || e.total_balance === null || !isFinite(Number(e.total_balance))) return;     // a failed first report holds no reading: nothing to show
    var b = best[e.provider];
    if (!b || (e.ok && !b.ok) || (!!e.ok === !!b.ok && (+e.as_of || 0) > (+b.as_of || 0))) best[e.provider] = e;
  });
  return Object.keys(best).sort().map(function (p) {
    var e = best[p], cur = String(e.currency || ''), n = Number(e.total_balance);
    var name = p === 'deepseek' ? 'DeepSeek' : p;
    var amt = isFinite(n) ? (cur === 'CNY' ? '¥' : cur === 'USD' ? '$' : cur ? cur + ' ' : '') + n.toFixed(2) : '?';
    var age = (bal.now - (+e.as_of || 0)) + (Date.now() - bal.got);
    var cls = '', txt = name + ' ' + amt + (e.as_of ? ' · ' + clock(+e.as_of) : '');
    if (cur === 'CNY' && isFinite(n) && n < 2) { cls = 'bad'; txt += ' ⚠ 低於 ¥2'; }
    else if (cur === 'CNY' && isFinite(n) && n < 5) cls = 'warn';
    if (e.available === false) { cls = 'bad'; txt += ' ⚠ 不可用'; }
    if (age > BAL_STALE_MS) { if (!cls || cls === 'warn') cls = 'stale'; txt += ' · stale'; }
    if (!e.ok) txt += ' · refresh failing';
    return { provider: p, cls: cls, txt: txt };
  });
}
function balHtml() {
  if (!isRemote()) return '';
  var lines = balLines();
  bal.drawn = bal.shown = JSON.stringify(lines);
  return lines.map(function (l) {
    return '<div class="balline' + (l.cls ? ' ' + l.cls : '') + '" data-bal="' + escapeHtml(l.provider) + '">' + escapeHtml(l.txt) + '</div>';
  }).join('');
}
function loadBal() {
  return api('GET', '/v1/agentd/balance').then(function (r) {
    if (r.status === 200 && r.body && Array.isArray(r.body.balances)) {
      bal.list = r.body.balances; bal.now = +r.body.now || Date.now(); bal.got = Date.now();
    }
    var s = JSON.stringify(balLines()), ch = s !== bal.shown;
    bal.shown = s;
    return ch;      // the text carries the staleness, so a minute passing re-renders only when it changes
  });
}

// A fresh passkey assertion for the session (hub/auth.js: POST /chat/reauth, valid for 5 minutes).
function b64uToBuf(t) { t = t.replace(/-/g, '+').replace(/_/g, '/'); while (t.length % 4) t += '='; var r = atob(t), a = new Uint8Array(r.length); for (var i = 0; i < r.length; i++) a[i] = r.charCodeAt(i); return a.buffer; }
function bufToB64u(buf) { var a = new Uint8Array(buf), t = ''; for (var i = 0; i < a.length; i++) t += String.fromCharCode(a[i]); return btoa(t).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
function stepUp() {
  var nv = typeof navigator !== 'undefined' ? navigator : null;
  if (!nv || !nv.credentials || typeof PublicKeyCredential === 'undefined') return Promise.resolve(false);
  return api('POST', '/chat/reauth', {}).then(function (o) {
    if (o.status !== 200) return false;
    var p = o.body.options;
    return nv.credentials.get({ publicKey: { challenge: b64uToBuf(p.challenge), rpId: p.rpId, timeout: p.timeout, userVerification: 'required', allowCredentials: [] } }).then(function (c) {
      var r = c.response;
      return api('POST', '/chat/reauth', { challenge_id: o.body.challenge_id, response: { id: c.id, clientDataJSON: bufToB64u(r.clientDataJSON), authenticatorData: bufToB64u(r.authenticatorData), signature: bufToB64u(r.signature) } }).then(function (v) { return v.status === 200; });
    });
  }).catch(function () { return false; });
}

// Reads need only the passkey session; start / stop may answer fresh_assertion_required (the last passkey check is
// older than 5 minutes): ask for one, then repeat the call.
function controlCall(method, path, body) {
  return api(method, path, body).then(function (r) {
    if (r.status === 403 && r.body && r.body.error === 'fresh_assertion_required') {
      return stepUp().then(function (ok) {
        if (ok) return api(method, path, body);
        toast('Confirm with your passkey again to do this.');
        r.hinted = true;
        return r;
      });
    }
    return r;
  });
}

function loadCtl() {
  if (!isRemote()) return Promise.resolve(false);
  ctl.at = Date.now();
  return api('GET', '/v1/agentd/machines').then(function (r) {
    var machines = r.status === 200 ? r.body.machines || [] : [];
    ctl.machines = machines;
    var online = machines.filter(function (m) { return m.online; });
    var sessP = Promise.all(online.map(function (m) {
      return api('GET', '/v1/agentd/sessions?node=' + encodeURIComponent(m.node)).then(function (x) { return [m.node, x.status === 200 ? x.body.sessions || [] : null]; });
    }));
    sessP = sessP.then(function (rs) {
      var sessions = {};
      rs.forEach(function (x) { sessions[x[0]] = x[1] || ctl.sessions[x[0]] || []; });
      var json = JSON.stringify([machines, sessions]);
      var changed = json !== ctl.json;
      ctl.sessions = sessions; ctl.json = json;
      return changed;
    });
    return Promise.all([sessP, loadBal()]).then(function (all) { return all[0] || all[1]; });
  });
}

function refreshCtl() {
  return loadCtl().then(function (changed) {
    // render when the data changed, or when the screen was drawn from older data (a load that finished before the
    // screen was opened would otherwise leave it showing nothing)
    if (!changed && ctl.drawn === ctl.json) return;
    if (ctlView) renderCtl();
    else if (todoView) renderTodo();
    else if (!peer && !newScreen && !searchView && !todoView) renderList();
    else if (newScreen && !newNode) renderNew();
  });
}

// The wizard step on screen: machine list, folder choice of a machine (by the folder listed), or the form of a directory.
// A step change starts the page at the top; a redraw of the same step (a refresh, a typed letter) keeps the scroll.
function newStepKey() {
  if (!newNode) return 'node';
  if (newDir !== null) return 'form|' + newNode + '|' + newDir.path;
  if (newBrowse && newBrowse.path) newBrowsed = newBrowse.path;      // while a folder loads or fails, the step stays that of the last listed one
  return 'dirs|' + newNode + '|' + newBrowsed;
}

// Model and effort selects (the new-session form and the panel of an open thread). sel = the select's value ('' default,
// an alias, or 'other'), typed = the text of the Other field.
function modelSelectHtml(id, otherId, sel, typed) {
  var html = '<select class="field" id="' + id + '"><option value=""' + (sel === '' ? ' selected' : '') + '>Default model</option>';
  MODEL_CHOICES.forEach(function (m) { html += '<option value="' + escapeHtml(m) + '"' + (sel === m ? ' selected' : '') + '>' + escapeHtml(m) + '</option>'; });
  html += '<option value="other"' + (sel === 'other' ? ' selected' : '') + '>Other&hellip;</option></select>';
  html += '<input class="field" id="' + otherId + '" placeholder="Model name or alias (e.g. claude-opus-5-5)" maxlength="64" autocomplete="off" autocapitalize="off" spellcheck="false"' +
    (sel === 'other' ? ' value="' + escapeHtml(typed || '') + '"' : ' hidden') + '>';
  return html;
}
function effortSelectHtml(id, cur) {
  var html = '<select class="field" id="' + id + '"><option value=""' + (!cur ? ' selected' : '') + '>Default effort</option>';
  EFFORT_CHOICES.forEach(function (e) { html += '<option value="' + escapeHtml(e) + '"' + (cur === e ? ' selected' : '') + '>' + escapeHtml(e) + '</option>'; });
  return html + '</select>';
}
// The model on a select pair: '' = default, else the alias or the typed name (the server checks it).
function modelValue(id, otherId) {
  var v = $(id).value;
  return v === 'other' ? $(otherId).value.trim() : v;
}
function modelOtherToggle(id, otherId) { $(otherId).hidden = $(id).value !== 'other'; }
// the select state of a model that is set on a session: an alias of the list, else Other with the name typed
function modelSelOf(m) { return !m ? '' : MODEL_CHOICES.indexOf(m) >= 0 ? m : 'other'; }
function modelEffortLabel(s) {
  var parts = [];
  if (s && s.model) parts.push(s.model);
  if (s && s.effort) parts.push(s.effort);
  return parts.length ? parts.join(' \u00b7 ') : 'default';
}

function renderNew(force) {
  if (!force && viewTyping()) { newDirty = true; return; }
  newDirty = false;
  var prefill = activeTodoPrefill();
  ctl.drawn = ctl.json;
  title.textContent = 'New session';
  var stepKey = newStepKey();
  var toTop = stepKey !== newStep && newStep !== 'dirs|' + newNode + '|';      // (the first listing of the folders is not a step change)
  newStep = stepKey;
  var snap = toTop ? null : boxFocusSave();
  var html = '';
  function shortPath(p) {
    var s = String(p == null ? '' : p), parts = s.split(/[\\\/]+/).filter(Boolean);
    if (parts.length <= 2) return s;
    return parts.slice(-2).join(s.indexOf('\\') >= 0 ? '\\' : '/');
  }
  if (!newNode) {
    var online = ctl.machines.filter(function (m) { return m.online; });
    html += '<h2>Machine</h2><div class="grp">';
    html += online.length ? online.map(function (m) {
      return '<button class="row" data-newnode="' + escapeHtml(m.node) + '" type="button"><span class="dot on"></span><span class="rowmain"><div class="name">' + escapeHtml(m.node) + '</div></span></button>';
    }).join('') : '<div class="banner">No machine is running mesh-agentd right now. Start it on the machine (docs/MOBILE.md).</div>';
    html += '</div>';
  } else if (newDir === null) {
    var typedPath = $('newpath').value || '';
    if (prefill && prefill.dir && prefill.node && prefill.node !== newNode) html += '<div class="banner">Todo directory: ' + escapeHtml(prefill.dir) + ' (other machine): pick a directory</div>';
    if (newDirs === null) html += '<div class="banner">Asking ' + escapeHtml(newNode) + '...</div>';
    else {
      if (newFreq.length) {
        html += '<h2>Frequent</h2><div class="grp">';
        html += newFreq.map(function (f, i) {
          var pre = presetFor(f.dir);
          return '<button class="row" data-newfreq="' + i + '" type="button" title="' + escapeHtml(f.dir) + '"><span class="rowmain"><div class="name">' + escapeHtml(pre && pre.label ? pre.label : baseName(f.dir)) + '</div><div class="sub">' + escapeHtml(shortPath(f.dir)) + ' &middot; ' + plural(f.count, 'session') + '</div></span></button>';
        }).join('');
        html += '</div>';
      }
    }
    if (newDirs !== null && newDirs.length) {
      html += '<h2>Presets on ' + escapeHtml(newNode) + '</h2><div class="grp">';
      html += newDirs.map(function (d, i) {
        return '<button class="row' + (d.exists === false ? ' off' : '') + '" data-newdir="' + i + '" type="button" title="' + escapeHtml(d.path) + '"' + (d.exists === false ? ' disabled' : '') + '><span class="rowmain"><div class="name">' + escapeHtml(d.label || shortPath(d.path)) + '</div><div class="sub">' + escapeHtml(shortPath(d.path)) + (d.exists === false ? ' (missing)' : '') + '</div></span></button>';
      }).join('');
      html += '</div>';
    }
    html += '<h2>Folder on ' + escapeHtml(newNode) + '</h2>';
    html += '<input class="field" id="newpath" placeholder="Type an absolute path" maxlength="1024" autocomplete="off" autocapitalize="off" spellcheck="false">';
    html += '<button class="startbtn alt" data-gopath="1" type="button">Open typed path</button>';
    if (newBrowse === null) html += '<div class="banner">Loading folders...</div>';
    else if (newBrowse.error) html += '<div class="banner">' + escapeHtml(newBrowse.error) + '</div>';
    else {
      html += '<div class="banner mono pathcrumb">' + escapeHtml(newBrowse.path) + '</div>';
      html += '<button class="startbtn" data-usedir="1" type="button">Use this folder</button>';
      html += '<div class="grp">';
      if (newBrowse.parent) html += '<button class="row" data-browseup="1" type="button" title="' + escapeHtml(newBrowse.parent) + '"><span class="rowmain"><div class="name">&#8593; Up</div><div class="sub">' + escapeHtml(shortPath(newBrowse.parent)) + '</div></span></button>';
      html += newBrowse.entries.map(function (e, i) {
        return '<button class="row" data-browse="' + i + '" type="button"><span class="rowmain"><div class="name">&#128193; ' + escapeHtml(e.name) + '</div></span></button>';
      }).join('');
      html += '</div>';
      if (!newBrowse.entries.length) html += '<div class="banner">No subfolders.</div>';
      if (newBrowse.truncated) html += '<div class="banner">Only the first ' + newBrowse.entries.length + ' folders are shown. Type a path to go further.</div>';
    }
    view.innerHTML = html;
    if (toTop) view.scrollTop = 0;
    $('newpath').value = typedPath;
    if (snap) boxFocusRestore(snap);
    return;
  } else {
    var typedPrompt = toTop ? '' : ($('newprompt').value || ''), typedNewName = toTop ? '' : ($('newname').value || '');
    if (prefill && (todoFill || toTop)) {
      var fill = todoFill || prefill;      // a new folder step can also follow a machine swap
      typedPrompt = fill.prompt; typedNewName = fill.name; todoFill = null;
      newMode = prefill.mode;
      newModel = modelSelOf(prefill.model); newModelOther = newModel === 'other' ? prefill.model : '';
      newEffort = prefill.effort;
    }
    var d = newDir;
    title.textContent = d.label || 'New session';
    html += '<h2>' + escapeHtml(newNode) + ' &middot; ' + escapeHtml(d.path) + '</h2>';
    html += '<textarea class="field" id="newprompt" placeholder="' + (d.has_prompt ? 'Prompt (empty = the default prompt of this directory)' : 'Prompt (optional)') + '" maxlength="' + MAX_PROMPT_CHARS + '"></textarea>';
    html += '<div id="newstaged"' + (staged.length ? '' : ' hidden') + '>' + stagedHtml() + '</div>';
    html += '<div class="newatt"><button type="button" data-newphoto="1"' + (newBusy ? ' disabled' : '') + '>Take photo</button><button type="button" data-newpick="1"' + (newBusy ? ' disabled' : '') + '>Attach files</button></div>';
    html += '<input class="field" id="newname" placeholder="Name (optional)" maxlength="64" autocomplete="off">';
    html += '<select class="field" id="newmode"><option value="headless"' + ((newMode || newDefaultMode) === 'headless' ? ' selected' : '') + '>Headless (claude -p, continues with --resume)</option><option value="window"' + ((newMode || newDefaultMode) === 'window' ? ' selected' : '') + '>Terminal window on the machine</option></select>';
    html += modelSelectHtml('newmodel', 'newmodelother', newModel, newModelOther);
    html += effortSelectHtml('neweffort', newEffort);
    html += '<div class="banner">Permission mode: ' + escapeHtml(d.permission_mode || '') + ' (set on the machine)</div>';
    if (prefill) {
      html += '<div class="banner">From todo: ' + escapeHtml(prefill.title || '') +
        (prefill.origin ? '<br>' + todoOriginWarning(prefill.origin, 'Start') : '') + '</div>';
      if (prefill.cut) html += '<div class="banner">Handoff cut to fit ' + MAX_PROMPT_CHARS + ' chars</div>';
    }
    html += '<button class="startbtn" id="newstart" data-start="1" type="button"' + (newBusy || busyStaged() ? ' disabled' : '') + '>' + startLabel() + '</button>';
  }
  view.innerHTML = html;
  if (toTop) view.scrollTop = 0;
  if (newDir !== null) { $('newprompt').value = typedPrompt; $('newname').value = typedNewName; }
  if (snap) boxFocusRestore(snap);
}

function findCtl(c) {
  var list = ctl.sessions[c.node] || [];
  for (var i = 0; i < list.length; i++) if (list[i].id === c.id) return list[i];
  return null;
}

function renderCtl(force) {
  if (!ctlView) return;
  if (!force && viewTyping()) { ctlDirty = true; return; }
  ctlDirty = false;
  ctl.drawn = ctl.json;
  var s = findCtl(ctlView);
  var typed = $('ctltext').value || '';
  if (!s) { title.textContent = 'Session'; view.innerHTML = '<div class="banner">This session is not listed by ' + escapeHtml(ctlView.node) + ' (yet).</div>'; return; }
  title.textContent = s.title || s.name || 'Session';
  var typedName = $('ctlname').value || '';
  var snap = boxFocusSave();
  var live = s.status === 'running' || s.status === 'starting' || s.status === 'idle' || s.status === 'limited';
  var html = '<h2>' + escapeHtml(ctlView.node) + ' &middot; ' + escapeHtml(s.dir) + '</h2>';
  html += '<div class="banner">' + escapeHtml(s.status) + (s.queued ? ' &middot; ' + escapeHtml(s.queued) + ' waiting' : '') + ' &middot; ' + escapeHtml(s.mode === 'headless' ? 'headless (claude -p)' : 'terminal window') +
    (s.last_error ? '<br>Last error: ' + escapeHtml(s.last_error) : '') + '</div>';
  html += '<div class="banner">Model: ' + escapeHtml(s.model || 'default') + ' &middot; effort: ' + escapeHtml(s.effort || 'default') + (s.mode === 'headless' ? '' : ' (change at the machine: /model, /effort)') + '</div>';
  if (s.last_result) html += '<div class="act asst">' + escapeHtml(s.last_result) + '</div>';
  else if (s.mode === 'headless') html += '<div class="banner">No answer yet.</div>';
  if (live) {
    html += '<textarea class="field" id="ctltext" placeholder="Message to this session" maxlength="8000"></textarea>';
    html += '<button class="startbtn" data-ctlsend="1" type="button"' + (ctlBusy ? ' disabled' : '') + '>' + (ctlBusy ? 'Sending...' : 'Send') + '</button>';
    if (s.mode === 'headless') {
      html += '<input class="field" id="ctlname" placeholder="Rename (shown in /resume)" maxlength="64" autocomplete="off">';
      html += '<button class="startbtn" data-ctlrename="1" type="button" style="background:var(--in);color:var(--text)">Rename</button>';
      if (s.title_pending) html += '<div class="banner">New name applies with the next message to this session.</div>';
    }
  } else if (s.status === 'stopped') html += '<div class="banner">This session was stopped. <button class="startbtn" data-ctlresume="1" type="button"' + (ctlBusy ? ' disabled' : '') + '>Resume</button> Its conversation can still be resumed at the machine with /resume.</div>';
  else html += '<div class="banner">This session was stopped. Its conversation can still be resumed at the machine with /resume.</div>';
  view.innerHTML = html;
  if (live) $('ctltext').value = typed;
  if (live && s.mode === 'headless') $('ctlname').value = typedName;
  if (live && snap) boxFocusRestore(snap);
}

function renameSession() {
  if (!ctlView) return;
  var name = $('ctlname').value.trim();
  if (!name) return;
  var c = ctlView;
  api('POST', '/v1/agentd/rename', { node: c.node, id: c.id, name: name }).then(function (r) {
    toast(r.status === 200 ? 'Renamed. It applies with the next message.' : (r.body && r.body.message ? r.body.message : 'Could not rename (' + r.status + ')'));
    if (r.status === 200) { ctl.at = 0; refreshCtl(); if (ctlView) $('ctlname').value = ''; }
  });
}

function sendToSession() {
  if (ctlBusy || !ctlView) return;
  var text = $('ctltext').value;
  if (!text.trim()) return;
  var c = ctlView;
  ctlBusy = true; renderCtl(true);
  controlCall('POST', '/v1/agentd/send', { node: c.node, id: c.id, text: text }).then(function (r) {
    ctlBusy = false;
    if (r.status === 200) {
      toast(r.body.status === 'delivered' ? 'Sent to the open session on ' + c.node : r.body.status === 'queued' ? 'Queued' : 'Sent');
      if (ctlView) { renderCtl(true); $('ctltext').value = ''; }
      ctl.at = 0; refreshCtl();
      return;
    }
    if (!r.hinted) toast(r.body && r.body.message ? r.body.message : 'Could not send (' + r.status + ')');
    if (ctlView) { renderCtl(true); $('ctltext').value = text; }
  });
}

// Resume a stopped session from its own screen: lifts the stop mark (POST /v1/agentd/resume) and never starts a run;
// the next Send continues it with claude -p --resume.
function resumeCtl() {
  if (!ctlView || ctlBusy) return;
  var s = findCtl(ctlView);
  if (!s || s.status !== 'stopped') return;
  var c = { node: ctlView.node, id: ctlView.id };
  ctlBusy = true; renderCtl(true);
  controlCall('POST', '/v1/agentd/resume', { node: c.node, id: c.id }).then(function (r) {
    ctlBusy = false; renderCtl(true);      // an unchanged list must not leave the Resume button disabled
    if (r.status === 200) {
      toast('Resumed');
      ctl.at = 0; refreshCtl();
      return;
    }
    if (!r.hinted) toast(r.body && r.body.message ? r.body.message : 'Could not resume (' + r.status + ')');
  }, function () { ctlBusy = false; toast('Could not resume'); if (ctlView) renderCtl(true); });
}

function openNewDirs(node) {
  newDirs = null; newDir = null; newBrowse = null; newFreq = []; newBrowsed = '';
  api('GET', '/v1/agentd/dirs?node=' + encodeURIComponent(node)).then(function (r) {
    if (!newScreen || newNode !== node || newDir !== null) return;
    if (r.status === 200) { newDirs = r.body.dirs || []; newDefaultMode = r.body.mode || 'headless'; newPerm = r.body.permission_mode || ''; newFreq = frequentOf(r.body.frequent); }
    else { newDirs = []; toast(r.body && r.body.message ? r.body.message : 'Could not reach ' + node); }
    var prefill = activeTodoPrefill();
    if (r.status === 200 && prefill && prefill.dir && (!prefill.node || prefill.node === node)) { chooseDir(prefill.dir); return; }      // the todo's directory, when the machine is the one it targets
    renderNew();
  });
  browseTo(node, null);
}

// The folder browser starts at the machine's home directory (no path); the agentd checks every path against its roots.
function browseTo(node, path) {
  api('GET', '/v1/agentd/browse?node=' + encodeURIComponent(node) + (path ? '&path=' + encodeURIComponent(path) : '')).then(function (r) {
    if (!newScreen || newNode !== node || newDir !== null) return;
    if (r.status === 200) newBrowse = { path: r.body.path, parent: r.body.parent || null, entries: r.body.entries || [], truncated: !!r.body.truncated };
    else if (newBrowse && !newBrowse.error) toast(r.body && r.body.message ? r.body.message : 'Could not open that folder (' + r.status + ')');
    else newBrowse = { error: r.body && r.body.message ? r.body.message : 'Could not list folders (' + r.status + ')' };
    renderNew();
  });
}

function baseName(p) { return String(p).split(/[\\\/]/).filter(Boolean).pop() || String(p); }

// The browsed folder; a preset of the same directory brings its settings along (the agentd applies them anyway).
function presetFor(p) { return (newDirs || []).filter(function (d) { return d.exists !== false && (d.real === p || d.path === p); })[0]; }
function chooseDir(p) {
  newDir = presetFor(p) || { path: p, label: baseName(p), has_prompt: false, permission_mode: newPerm };
  renderNew(true);
}
function useBrowsed() {
  if (!newBrowse || newBrowse.error) return;
  chooseDir(newBrowse.path);
}

// The hub's "frequent" list is shown as it came, at most 3 rows; anything that is not { dir: text, count: number >= 1 } is dropped.
function frequentOf(list) {
  return (Array.isArray(list) ? list : []).filter(function (f) { return f && typeof f.dir === 'string' && f.dir && typeof f.count === 'number' && f.count >= 1; }).slice(0, 3);
}

function startSession() {
  if (newBusy || newNode === null || newDir === null) return;
  if (busyStaged()) { toast('Attachments are still uploading.'); return; }
  if (staged.some(function (c) { return c.state !== 'ok'; })) { toast('An attachment failed. Retry or remove it first.'); return; }
  var prompt = $('newprompt').value, name = $('newname').value.trim();
  var body = { node: newNode, dir: newDir.path };
  if (prompt.trim()) body.prompt = prompt;
  if (name) body.name = name;
  var mode = $('newmode').value;
  if (mode === 'headless' || mode === 'window') { body.mode = mode; newMode = mode; }
  var model = modelValue('newmodel', 'newmodelother'), effort = $('neweffort').value;
  newModel = $('newmodel').value; newModelOther = $('newmodelother').value.trim(); newEffort = effort;
  if (model) body.model = model;
  if (effort) body.effort = effort;
  var prefill = activeTodoPrefill();
  if (prefill) body.todo = prefill.todo;
  if (staged.length) body.files = staged.map(function (c) { return { name: c.name, blob: c.blob }; });
  newBusy = true; renderNew(true);
  $('newprompt').value = prompt; $('newname').value = name;
  var gen = stageGen;      // changes when another thread or a new form opens: from then on this answer must not touch that screen or its files
  controlCall('POST', '/v1/agentd/start', body).then(function (r) {
    newBusy = false;
    var mine = gen === stageGen, here = mine && newScreen && newDir !== null;
    if (!here && newScreen) renderNew();
    if (r.status === 200) {
      if (prefill) { clearTodoPrefill(); todo.at = 0; loadTodos(); }
      if (body.files && mine) { staged = []; stageGen++; renderStaged(); }
      toast('Session ' + (r.body.status === 'running' ? 'started' : 'starting') + ' on ' + body.node); if (here) location.hash = ''; ctl.at = 0; refreshCtl(); return;
    }
    if (body.files && mine && r.body && r.body.error === 'bad_files') staged.forEach(function (c) { c.state = 'err'; c.err = 'upload expired'; c.blob = ''; });      // Retry uploads it again
    if (!r.hinted) toast(r.body && r.body.message ? r.body.message : 'Could not start the session (' + r.status + ')');
    if (here) { renderNew(true); $('newprompt').value = prompt; $('newname').value = name; }
  });
}

function stopSession(key) {
  var parts = key.split('|');
  stopArm = '';
  if (!peer && !newScreen) renderList();
  if (parts.length === 3 && parts[0] === 't') {
    var node = parts[1], sid = parts[2];
    var tp = null;
    for (var i = 0; i < peers.length; i++) if (peers[i] && peers[i].node === node && peers[i].session_id === sid) { tp = peers[i]; break; }
    controlCall('POST', '/v1/agentd/stop-terminal', { node: node, claude_session: sid }).then(function (r) {
      if (!r.hinted) {
        if (r.status === 200) {
          var nm = (tp && tp.session) || (r.body && r.body.name) || sid;
          toast('Stopped ' + short(nm, 30));
        } else {
          toast(errText(r, 'Could not stop it'));
        }
      }
      return new Promise(function (res) { setTimeout(res, 1500); });
    }).then(refreshCtl);
    return;
  }
  controlCall('POST', '/v1/agentd/stop', { node: parts[0], id: parts[1] }).then(function (r) {
    if (!r.hinted) toast(r.status === 200 ? 'Stopping' : (r.body && r.body.message ? r.body.message : 'Could not stop it (' + r.status + ')'));
    return new Promise(function (res) { setTimeout(res, 1500); });
  }).then(refreshCtl);
}

// ---- Todo: the owner's backlog (hub/todos.js, /v1/chat/todos*); the phone reads it, edits it and starts a session from it ----

function todoOpen() {
  return todo.list.filter(function (t) { return t && t.status === 'open'; });
}
function todoById(id) {
  for (var i = 0; i < todo.list.length; i++) if (todo.list[i] && todo.list[i].id === id) return todo.list[i];
  return null;
}
function todoLastRun(t) {
  var r = t && Array.isArray(t.runs) && t.runs.length ? t.runs[t.runs.length - 1] : null;
  return r && typeof r.node === 'string' && typeof r.id === 'string' ? r : null;
}
function todoChip(t) {
  var g = t && t.target ? t.target : {}, parts = [];
  if (g.node) parts.push(g.node);
  if (g.dir) parts.push(baseName(g.dir));
  if (g.model) parts.push(g.model + (g.effort ? '/' + g.effort : ''));
  else if (g.effort) parts.push('effort ' + g.effort);
  return parts.length ? '<span class="chip">' + escapeHtml(parts.join(' · ')) + '</span>' : '';
}
function todoNotifyChip(t) {
  if (!t || !t.notify_at) return '';
  return '<span class="chip">' + (t.notified_at ? 'Notified ' : 'Notify ') + escapeHtml(clock(t.notified_at || t.notify_at)) + '</span>';
}
function todoOrigin(t) {
  var o = t && t.origin;
  if (!o || o.kind === 'owner') return '';
  return [o.node, o.name || (o.kind === 'node' ? 'cli' : o.conv)].filter(Boolean).join('/');
}
function todoOriginBadge(t) {
  var origin = todoOrigin(t);
  return origin ? '<span class="dgb">from ' + escapeHtml(origin) + '</span>' : '';
}
function todoOriginWarning(origin, action) {
  return 'Written by ' + escapeHtml(origin) + ': read the prompt before ' + action;
}
function todoRunHtml(t) {
  var run = todoLastRun(t);
  if (!run) return '';
  if (run.peer) {
    var k = String(run.peer), p = null;
    for (var i = 0; i < peers.length; i++) if (peers[i] && pkey(peers[i]) === k) { p = peers[i]; break; }
    var on = !!(p && p.online);
    return '<button class="askchg" type="button" data-todorunpeer="' + escapeHtml(k) + '"><span class="dot' +
      (on ? ' on' : '') + '"></span> -&gt; ' + escapeHtml(k) + ' · ' + (on ? 'online' : 'offline') + '</button>';
  }
  var s = findCtl(run), st = s && s.status ? String(s.status) : 'not listed';
  var line = st + (s && s.last_result ? ' · ' + short(String(s.last_result).split('\n')[0], 80) : '');
  return '<button class="askchg" type="button" data-todorun="' + escapeHtml(run.node + '|' + run.id) + '"><span class="dot' +
    (st === 'running' || st === 'starting' ? ' on' : '') + '"></span> ' + escapeHtml(line) + '</button>';
}
// The "Send to" model: the live sessions the owner can hand a todo to, grouped by machine. Agentd sessions come from
// ctlRunning(); online mesh peers from the peer list, except one that an agentd session already stands for (ctlMerge().byPeer).
function todoTargets() {
  var groups = {}, merged = ctlMerge().byPeer, own = me ? me + '/' + SESSION : '';
  function group(node) { return groups[node] || (groups[node] = []); }
  ctlRunning().forEach(function (r) {
    var s = r.s || {};
    if (!s.id) return;
    group(r.node).push({ kind: 'agentd', node: r.node, id: s.id, label: String(s.title || s.name || s.id) });
  });
  peers.forEach(function (p) {
    if (!p || !p.online || p.chat || p.session === 'agentd') return;
    var k = pkey(p);
    if (!k || k === own || merged[k]) return;
    group(p.node).push({ kind: 'peer', node: p.node, peer: k, conv: p.conversation_id, label: String(p.display_name || p.session || '') });
  });
  return Object.keys(groups).sort().map(function (node) {
    return { node: node, items: groups[node].sort(function (a, b) { return a.label < b.label ? -1 : a.label > b.label ? 1 : 0; }) };
  });
}
var todoSend = { open: false, busy: false, req: 0, todo: '', item: null, label: '', origin: '', text: '', err: '' };
function todoTargetValue(it) { return it.kind === 'agentd' ? 'a|' + it.node + '|' + it.id : 'p|' + it.peer; }
function todoTargetFind(v) {
  var found = null;
  todoTargets().forEach(function (g) { g.items.forEach(function (it) { if (!found && todoTargetValue(it) === v) found = it; }); });
  return found;
}
// the asking session while it is live, as a "Send to" target: its conversation, never just its name
function todoAsker(t) {
  if (!t.origin_live || !t.origin_peer) return null;
  var peerKey = String(t.origin_peer), r = ctlMerge().byPeer[peerKey];      // an agentd session stands for its peer, as in "Send to"
  var conv = String((t.origin && t.origin.conv) || '');
  // a session target is a conversation, never a name: without one the asker cannot be picked
  if (!r && (!conv || conv.indexOf('legacy:') === 0)) return null;
  var label = todoPeerLabel(peerKey, t.origin && t.origin.name);
  return r ? { v: 'a|' + r.node + '|' + r.s.id, it: { kind: 'agentd', node: r.node, id: r.s.id, label: label } }
    : { v: 'p|' + peerKey, it: { kind: 'peer', node: peerKey.split('/')[0], peer: peerKey, conv: conv, label: label } };
}
// 'asked' means the conversation that asked when the card was first drawn (st.who): another one is never put in its place.
// The same asker under a new id (origin.was: the hub moved it) is not another one.
function todoAskerKey(t, a) { return String((t.origin && t.origin.conv) || (a && a.v) || ''); }
function todoAskerChanged(t, a) { var st = todoSt(t.id), now = todoAskerKey(t, a); return st.sel === 'asked' && !!now && now !== st.who && ((t.origin && t.origin.was) || []).indexOf(st.who) < 0; }
function todoSendHtml(t) {
  var id = String(t.id), st = todoSt(t.id), asker = todoAsker(t), found = false;
  // as on a card with questions: the default is fixed once the card is drawn open ('asked' or 'new'), reset when it is opened again
  if (st.sel === null && (st.open || todo.form)) { st.sel = asker ? 'asked' : 'new'; st.who = todoAskerKey(t, asker); }
  var sel = todoSel[id] || (st.sel === null ? (asker ? 'asked' : 'new') : st.sel);
  var changed = sel === 'asked' && todoAskerChanged(t, asker);
  if (sel === 'asked') sel = asker && !changed ? asker.v : '';
  if (asker && sel === asker.v) found = true;
  var html = '<select class="field todosend" data-todosend="' + escapeHtml(id) + '" aria-label="Send to">' +
    (sel === '' ? '<option value="" selected disabled>Pick a target</option>' : '') +
    (asker ? '<option value="' + escapeHtml(asker.v) + '"' + (sel === asker.v ? ' selected' : '') + '>' + escapeHtml(asker.it.label) + ' (asked)</option>' : '') +
    '<option value="new"' + (sel === 'new' ? ' selected' : '') + '>New session</option>';
  todoTargets().forEach(function (g) {
    var items = g.items.filter(function (it) { return !asker || todoTargetValue(it) !== asker.v; });
    if (!items.length) return;
    html += '<optgroup label="' + escapeHtml(g.node) + '">';
    items.forEach(function (it) {
      var v = todoTargetValue(it);
      if (v === sel) found = true;
      html += '<option value="' + escapeHtml(v) + '"' + (v === sel ? ' selected' : '') + '>' + escapeHtml(it.label) + '</option>';
    });
    html += '</optgroup>';
  });
  if (sel && sel !== 'new' && !found) sel = 'new';
  html += '</select><button class="startbtn" type="button" data-todostart="' + escapeHtml(id) + '"' + (!sel || (todo.form && todo.busy) ? ' disabled' : '') + '>' + (sel === 'new' ? 'Start' : 'Send') + '</button>';
  return changed ? html + '<div class="todohint" data-k="gone">Asker changed, pick a target.</div>' : html;
}
function todoStartOrSend(id) {
  var t = todoById(id);
  if (!t || t.status !== 'open') return;
  var asker = todoAsker(t), st = todoSt(t.id), v = todoSel[String(id)] || st.sel || (asker ? 'asked' : 'new');
  if (v === 'asked') { if (!asker || todoAskerChanged(t, asker)) return; v = asker.v; }
  var it = asker && v === asker.v ? asker.it : todoTargetFind(v);
  function launch(saved) {
    if (saved.status !== 'open') return;
    if (it) todoSendOpen(saved, it);
    else todoStart(saved);
  }
  if (todo.form && todo.form.id === id) todoSave(launch);
  else launch(t);
}
function todoSendRender() {
  var it = todoSend.item;
  if (!it) return;
  todoSendEl.innerHTML = '<div>Send to <b>' + escapeHtml(todoSend.label) + '</b></div>' +
    (todoSend.origin ? '<div class="banner">' + todoOriginWarning(todoSend.origin, 'Send') + '</div>' : '') +
    '<textarea class="field" id="todosendtext" maxlength="' + MAX_PROMPT_CHARS + '" placeholder="Message">' + escapeHtml(todoSend.text) + '</textarea>' +
    (todoSend.err ? '<div class="banner">' + escapeHtml(todoSend.err) + '</div>' : '') +
    '<button class="bbtn go" type="button" data-todosendgo="1"' + (todoSend.busy ? ' disabled' : '') + '>' + (todoSend.busy ? 'Sending...' : 'Send') + '</button>' +
    '<button class="bbtn" type="button" data-todosendcancel="1"' + (todoSend.busy ? ' disabled' : '') + '>Cancel</button>';
  todoSendEl.hidden = false;
  var ta = $('todosendtext');
  if (ta && typeof ta.value === 'string') ta.value = todoSend.text;
}
function todoSendOpen(t, it) {
  todoSend.req++;
  todoSend.open = true; todoSend.busy = false; todoSend.err = '';
  todoSend.todo = String(t.id); todoSend.item = it; todoSend.label = String(it.label || '');
  todoSend.origin = todoOrigin(t);
  todoSend.text = todoPrompt(t).prompt;
  todoSendRender();
}
function todoSendClose() {
  todoSend.req++;
  todoSend.open = false; todoSend.busy = false; todoSend.err = '';
  todoSend.todo = ''; todoSend.item = null; todoSend.label = ''; todoSend.origin = ''; todoSend.text = '';
  todoSendEl.hidden = true; todoSendEl.innerHTML = '';
}
function todoSendTextNow() {
  var el = $('todosendtext');
  return typeof el.value === 'string' ? el.value : String(todoSend.text || '');
}
function todoSendGo() {
  if (!todoSend.open || todoSend.busy || !todoSend.item) return;
  var text = todoSendTextNow(), it = todoSend.item, id = todoSend.todo, label = todoSend.label;
  if (!String(text).trim()) { todoSend.err = 'Message is empty'; todoSendRender(); return; }
  var req = ++todoSend.req;
  todoSend.busy = true; todoSend.err = '';
  todoSendRender();
  var p = it.kind === 'agentd'
    ? controlCall('POST', '/v1/agentd/send', { node: it.node, id: it.id, text: text, todo: id })
    // the conversation the sheet was opened for, never whoever holds its name by now
    : authed('POST', '/v1/send', { to: it.peer, conv: it.conv || undefined, text: text, from_session: SESSION, todo: id });
  return p.then(function (r) {
    if (req !== todoSend.req) return;
    todoSend.busy = false;
    if (r.status === 200) { todoSendClose(); toast('Sent to ' + label); todo.at = 0; loadTodos(); return; }
    if (!r.hinted) todoSend.err = r.status <= 0 ? 'Could not reach the hub' : String((r.body && (r.body.message || r.body.error)) || ('Could not send (' + r.status + ')'));
    todoSendRender();
  }, function () {
    if (req !== todoSend.req) return;
    todoSend.busy = false; todoSend.err = 'Could not reach the hub'; todoSendRender();
  });
}
todoSendEl.addEventListener('click', function (ev) {
  var t = ev.target;
  if (t && t.closest && t.closest('[data-todosendgo]')) { todoSendGo(); return; }
  if (!todoSend.busy && t && t.closest && t.closest('[data-todosendcancel]')) todoSendClose();
});
todoSendEl.addEventListener('input', function (ev) {
  var t = ev.target;
  if (t && t.id === 'todosendtext') todoSend.text = String(t.value || '');
});
// ---- a todo with questions (POST /v1/chat/todos/answer): answers per question, drafts kept on the phone, one send per card ----
function todoSt(id) { return todoUi[id] || (todoUi[id] = { open: false, busy: false, err: '', sel: null, chosen: false, pending: null, lost: [], read: {}, noback: {}, pin: '' }); }
function todoQs(t) { return (t && Array.isArray(t.questions) ? t.questions : []).filter(function (q) { return q && !q.withdrawn; }); }
function todoLeft(t) { return todoQs(t).filter(function (q) { return !q.answer; }); }
// A draft is kept under the text of its question, so it follows that text to a new id and nothing typed is thrown away.
// d.s = the send it left with: hidden while that send holds, back if the hub gives the answers back. Gone when the todo closes.
function todoKey(t, q) {
  var i = todoQs(t).filter(function (x) { return x.q === q.q; }).indexOf(q);
  return i > 0 ? q.q + '\n' + i : q.q;
}
function todoHeld(t, d) { return !!d.s && (t.sends || []).some(function (s) { return s.send_id === d.s && s.state !== 'failed'; }); }
// the draft of an open question; a picked option counts only for the options it was picked from
function todoDraft(t, q) {
  var d = (todoDrafts[t.id] || {})[todoKey(t, q)];
  if (!d || todoHeld(t, d)) return {};
  return { o: d.opts === JSON.stringify(q.options || []) ? d.o : undefined, t: d.t };
}
// text typed for a question that no longer asks (replaced, or answered elsewhere) and that no send carries
function todoOld(t) {
  if (t.status !== 'open') return [];
  var ds = todoDrafts[t.id] || {}, asking = todoLeft(t).map(function (q) { return todoKey(t, q); });
  return Object.keys(ds).filter(function (k) { return asking.indexOf(k) < 0 && String(ds[k].t || '').trim() && !todoHeld(t, ds[k]); }).map(function (k) { return ds[k]; });
}
function todoDraftSave() { try { localStorage.setItem('mesh.todoDrafts', JSON.stringify(todoDrafts)); } catch (e) {} }
function todoDraftSet(id, qid, key, value) {
  var t = todoById(id), q = ((t && t.questions) || []).filter(function (x) { return x && x.id === qid; })[0];
  var ds = todoDrafts[id] || (todoDrafts[id] = {});
  if (!q) q = Object.keys(ds).map(function (x) { return ds[x]; }).filter(function (d) { return d.id === qid; })[0];      // the hub dropped the old question
  if (!t || !q) return;
  var k = todoKey(t, q), old = ds[k] && !todoHeld(t, ds[k]) ? ds[k] : {};
  var d = { q: q.q, id: q.id, opts: JSON.stringify(q.options || []), o: old.opts === JSON.stringify(q.options || []) ? old.o : undefined, t: old.t };
  d[key] = value;
  ds[k] = d;
  todoDraftSave();
}
// after a list read: a delivered send needs no retry, a closed todo keeps no drafts
var TODO_ARRIVED = 'Your earlier send did reach the hub. These changes were not sent: check what was sent.';
function todoSettle() {
  todo.list.forEach(function (t) {
    var st = todoUi[t.id];
    (Array.isArray(t.sends) ? t.sends : []).forEach(function (s) {
      if (!st || st.busy || !st.pending || st.pending.id !== s.send_id || (s.state !== 'sent' && s.state !== 'unknown')) return;
      // edited after the reply was lost: say that the card's changes are not what went out
      var edited = st.pending.body.answers.some(function (a) {
        var ds = todoDrafts[t.id] || {};
        return Object.keys(ds).some(function (k) { var d = ds[k]; return d.id === a.qid && !d.s && (d.o !== a.option || String(d.t || '').trim() !== (a.text || '')); });
      });
      st.pending = null; st.lost = []; st.err = edited ? TODO_ARRIVED : '';   // it showed up: no later refusal is about it
    });
  });
  Object.keys(todoDrafts).forEach(function (id) { var t = todoById(id); if (!t || t.status !== 'open') { delete todoDrafts[id]; todoDraftSave(); } });
}
function todoAnswers(t) {
  return todoLeft(t).map(function (q) {
    var d = todoDraft(t, q), a = { qid: q.id }, text = String(d.t || '').trim();
    if (typeof d.o === 'number' && d.o < (q.options || []).length) a.option = d.o;
    if (text) a.text = text;
    return a;
  }).filter(function (a) { return a.option !== undefined || a.text !== undefined; });
}
function todoPeerLabel(k, name) {
  var i = k.indexOf('/'), sess = k.slice(i + 1);
  if (i <= 0) return k;
  if (sess.charAt(0) === '@') {      // a shared name is addressed node/@conversation: show the name
    var p = peers.filter(function (x) { return x && pkey(x) === k; })[0];
    sess = (p && p.session) || name || sess.slice(0, 9);
  }
  return sess + ' · ' + k.slice(0, i);
}
// "name · machine" of the asking session, as it is called now (origin_peer follows a rename)
function todoWho(t) {
  var o = t.origin;
  if (!o || o.kind === 'owner') return '';
  if (t.origin_peer) return todoPeerLabel(String(t.origin_peer), o.name);
  return [o.name || (o.kind === 'node' ? 'cli' : short(o.conv, 8)), o.node].filter(Boolean).join(' · ');
}
function todoSendLabel(s) {
  if (s.kind === 'new') return 'new session' + (s.node ? ' on ' + s.node : '');
  if (typeof s.peer === 'string') return todoPeerLabel(s.peer);
  var c = s.node ? findCtl(s) : null;
  return c && (c.title || c.name) ? (c.title || c.name) + ' · ' + s.node : 'session' + (s.node ? ' on ' + s.node : '');
}
// a send that still holds answers (not released, not failed)
function todoHolds(t, s) { return todoQs(t).some(function (q) { return q.answer && q.answer.send_id === s.send_id; }); }
// the conversation a delivered send went to has no live session now (peers: /v1/peers, refreshed by the poll)
function todoOffline(s) {
  if (typeof s.peer !== 'string' || !peers.length) return false;
  var conv = String(s.conv || ''), legacy = conv.indexOf('legacy:') === 0;
  return !peers.some(function (p) {
    return p && p.online && (legacy ? p.address === conv.slice(7) : conv ? p.conversation_id === conv : p.peer === s.peer || p.address === s.peer);
  });
}
// a delivered send the hub took back unread (that conversation ended, or is offline), its questions still open
function todoUnread(t) {
  var open = todoLeft(t).map(function (q) { return q.id; });
  return (Array.isArray(t.sends) ? t.sends : []).filter(function (s) {
    return s.released && s.error && s.error.code === 'target_gone' && (s.qids || []).some(function (q) { return open.indexOf(q) >= 0; });
  }).pop();
}
// taken back from a session that was handed the answers and never confirmed reading them: the hub says so
function todoSeen(s) { return /may have seen/.test(String(s.error.message || '')); }
// every question is answered and each send that holds an answer was delivered: nothing is left for the owner to do.
// A send that still offers Take back (its session went offline) may be unread: that card stays in Open.
function todoSent(t) {
  // never from under him: not while a field of the card has the focus, nor while it shows typed text that was not sent
  var f = todoFocused(String(t.id));
  if ((f && /^(TEXTAREA|INPUT|SELECT)$/.test(f.tagName)) || todoOld(t).length) return false;
  if (t.status !== 'open' || !todoQs(t).length || todoLeft(t).length) return false;
  var st = todoSt(t.id);
  return !st.busy && !st.err && (Array.isArray(t.sends) ? t.sends : []).every(function (s) {
    return !todoHolds(t, s) || !!st.read[s.send_id] || (s.state === 'sent' && (!todoOffline(s) || !!st.noback[s.send_id]));
  });
}
function todoStateText(t) {
  if (t.status !== 'open') return t.status;
  var st = todoSt(t.id), n = todoQs(t).length, left = todoLeft(t).length, last = null, unknown = false;
  if (st.busy) return 'Sending...';
  // pending = the same send can still be retried. TODO_ARRIVED is about the edits only: the sends say where the answers are.
  if (st.err && st.err !== TODO_ARRIVED) return st.pending ? 'Not confirmed' : 'Not sent';
  (Array.isArray(t.sends) ? t.sends : []).forEach(function (s) {
    if (s.state === 'unknown' && !st.read[s.send_id] && todoHolds(t, s)) unknown = true;
    if (s.state === 'sent' || st.read[s.send_id] || (s.state === 'sending' && todoHolds(t, s))) last = s;
  });
  if (unknown) return 'Delivery not confirmed';
  var back = todoUnread(t);
  if (back) return todoSeen(back) ? 'Read not confirmed' : 'Not read, send again';
  if (last) return (last.state !== 'sending' ? 'Sent to ' : 'Sending to ') + todoSendLabel(last) + (left ? ', ' + left + ' left' : '');
  if (!n) return '';
  return left < n ? left + ' left' : plural(n, 'question');
}
// Where the answers go: the owner's choice, else the asking session while it is live, else a new session in the todo's
// directory. A choice that is gone never turns into another target: the owner picks again.
function todoPick(t) {
  var st = todoSt(t.id), g = t.target || {}, first = [], asked = '';
  var a = todoAsker(t);
  if (a) {
    asked = a.v;
    first.push({ v: asked, label: a.it.label, note: ' (asked)', to: a.it.kind === 'agentd' ? { kind: 'agentd', node: a.it.node, id: a.it.id } : { kind: 'session', to: a.it.peer, conv: a.it.conv } });
  }
  if (g.node && g.dir) {
    var m = { kind: 'new', node: g.node, dir: g.dir, name: String(t.title || '').replace(/\s+/g, ' ').trim().slice(0, 60) };
    if (g.model) m.model = g.model;
    if (EFFORT_CHOICES.indexOf(g.effort) >= 0) m.effort = g.effort;
    if (g.mode === 'headless' || g.mode === 'window') m.mode = g.mode;
    first.push({ v: 'new', label: 'New session · ' + baseName(g.dir) + ' on ' + g.node, to: m });
  }
  var groups = todoTargets().map(function (gr) {
    return { node: gr.node, items: gr.items.filter(function (it) { return it.kind === 'agentd' || it.conv; }).map(function (it) {
      return { v: todoTargetValue(it), label: it.label + ' · ' + gr.node, to: it.kind === 'agentd' ? { kind: 'agentd', node: it.node, id: it.id } : { kind: 'session', to: it.peer, conv: it.conv } };
    }).filter(function (x) { return x.v !== asked; }) };
  });
  // the default is fixed when the card is first drawn open: it never becomes another target under the finger
  if (st.sel === null && st.open) { st.sel = asked ? 'asked' : g.node && g.dir ? 'new' : ''; st.who = todoAskerKey(t, a); }
  var changed = todoAskerChanged(t, a), sel = st.sel !== null ? st.sel : asked || 'new', hit = null;
  if (sel === 'asked') sel = changed ? '' : asked;
  first.concat.apply(first, groups.map(function (gr) { return gr.items; })).forEach(function (x) { if (!hit && x.v === sel) hit = x; });
  if (hit && st.pin && hit.to.conv !== st.pin) hit = null;      // another conversation took that name since the owner picked it
  return { first: first, groups: groups, hit: hit, changed: changed };
}
// Retry posts the stored request: only while the card still shows it, or the hub already has that send (nothing new goes out)
function todoRetryable(t) {
  var st = todoSt(t.id), p = st.pending;
  if (!p || st.busy) return false;
  if ((t.sends || []).some(function (s) { return s.send_id === p.id; })) return true;
  var hit = todoPick(t).hit;
  return !!hit && p.sig === JSON.stringify({ id: t.id, answers: todoAnswers(t), target: hit.to });
}
function todoBarHtml(t) {
  var id = escapeHtml(String(t.id)), st = todoSt(t.id), p = todoPick(t), n = todoAnswers(t).length, isNew = !!p.hit && p.hit.v === 'new';
  var option = function (x) { return '<option value="' + escapeHtml(x.v) + '"' + (p.hit && x.v === p.hit.v ? ' selected' : '') + '>' + escapeHtml(x.label + (x.note || '')) + '</option>'; };
  var g = t.target || {};
  return '<div class="todobar" data-k="bar">' + (g.node && g.dir ? '' : '<div class="todohint">For a new session, set the machine and directory in Edit.</div>') +
    (!p.hit && st.sel && !st.err ? '<div class="todohint" data-k="gone">' + (p.changed ? 'Asker changed, pick a target.' : 'That target is gone. Pick a target.') + '</div>' : '') +
    '<select class="field" data-k="to" data-todoto="' + id + '" aria-label="Send to">' + (p.hit ? '' : '<option value="" selected disabled>Pick a target</option>') + p.first.map(option).join('') +
    p.groups.map(function (gr) { return gr.items.length ? '<optgroup label="' + escapeHtml(gr.node) + '">' + gr.items.map(option).join('') + '</optgroup>' : ''; }).join('') + '</select>' +
    '<button class="startbtn" type="button" data-k="go" data-todoanswer="' + id + '"' + (n && p.hit && !st.busy ? '' : ' disabled') + '>' +
    (st.busy ? (isNew ? 'Starting...' : 'Sending...') : isNew ? 'Start with ' + plural(n, 'answer') : 'Send ' + n + ' of ' + todoLeft(t).length) + '</button></div>';
}
function todoFieldHtml(key, label, text, lock) {
  return '<textarea class="field" data-k="text" rows="1" maxlength="2000" placeholder="Your answer" aria-label="' + escapeHtml(label) + '" data-todotext="' + key + '"' + (lock ? ' readonly' : '') + '>' + escapeHtml(text) + '</textarea>';
}
// old = the typed text that this question no longer takes: shown under it, editable, with Copy
function todoQuestionHtml(t, q, old) {
  var opts = Array.isArray(q.options) ? q.options : [], a = q.answer, key = escapeHtml(t.id + '|' + q.id);
  var gone = q.withdrawn, busy = todoSt(t.id).busy;
  var h = '<div class="todoq" data-k="q-' + escapeHtml(q.id) + '"><div class="askq">' + escapeHtml(q.q) + '</div>';
  if (q.why && !gone) h += '<div class="askwhy">' + escapeHtml(q.why) + '</div>';
  if (a && !gone) {
    if (typeof a.option === 'number') h += '<div class="askans" data-k="chose"><span class="recpt">You chose: ' + escapeHtml(stripOptionPrefix(String(opts[a.option]), a.option)) + '</span></div>';
    if (a.text) h += '<div class="askans" data-k="wrote"><span class="recpt">You wrote: ' + escapeHtml(a.text) + '</span></div>';
  } else if (!gone && t.status === 'open') {
    var d = todoDraft(t, q);
    if (opts.length) h += '<div class="askopts abc" data-k="opts">' + opts.map(function (o, i) {
      return '<button class="startbtn" type="button" data-todoopt="' + key + '|' + i + '" aria-pressed="' + (d.o === i) + '"' + (busy ? ' disabled' : '') + '>' + escapeHtml(stripOptionPrefix(o, i)) + (i === q.recommended ? '<span class="rectag">Recommended</span>' : '') + '</button>';
    }).join('') + '</div>';
    h += todoFieldHtml(key, 'Your answer: ' + q.q, d.t || '', busy);
  }
  if (old) h += '<div class="todohint" data-k="oldnote">Your text for the old question</div>' + todoFieldHtml(key, 'Your text for the old question: ' + q.q, old.t, false) +
    '<div class="askopts" data-k="copy"><button class="startbtn" type="button" data-todocopy="' + key + '">Copy</button></div>';
  return h + '</div>';
}
// every question in order, and the typed text that lost its question where that question was
function todoQuestionsHtml(t) {
  var old = todoOld(t), all = (Array.isArray(t.questions) ? t.questions : []).filter(Boolean);
  var html = all.map(function (q) {
    var i = 0;
    while (i < old.length && old[i].id !== q.id) i++;
    var d = i < old.length ? old.splice(i, 1)[0] : null;
    return q.withdrawn && !d ? '' : todoQuestionHtml(t, q, d);
  }).join('');
  return html + old.map(function (d) { return todoQuestionHtml(t, { id: d.id, q: d.q, withdrawn: true }, d); }).join('');
}
var CARET = '<svg class="todocaret" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>';
function todoCard(t) {
  var id = escapeHtml(String(t.id)), open = t.status === 'open', st = todoSt(t.id), who = todoWho(t), qs = todoQs(t), state = todoStateText(t);
  var first = open ? todoLeft(t)[0] : null, peek = first ? first.q : (t.result && t.result.text) || '';
  var h = '<div class="askc todoc' + (st.open ? '' : ' shut') + '" data-k="' + id + '" data-todocard="' + id + '"><button class="todohead" type="button" data-todohead="' + id + '" aria-expanded="' + (st.open ? 'true' : 'false') + '">' +
    '<span class="todot">' + escapeHtml(t.title) + '</span><span class="todosub">' +
    (who ? '<span class="achip k' + agentHue(todoOrigin(t)) + '"><i></i><span>' + escapeHtml(who) + '</span></span>' : '<span>Added by you</span>') +
    (t.origin && (t.origin.kind === 'session' || t.origin.conv) ? '<span class="dot' + (t.origin_live ? ' on' : '') + '" role="img" aria-label="' + (t.origin_live ? 'live' : 'ended') + '"></span>' : '') +
    (state ? '<span>' + escapeHtml(state) + '</span>' : '') + (t.created_at ? '<span>' + escapeHtml(ago(t.created_at)) + '</span>' : '') + '</span><span class="todopeek">' + escapeHtml(peek) + '</span>' + CARET + '</button>';
  h += '<div data-k="body"' + (st.open ? '' : ' hidden') + '>';
  // with questions the head names the session and the Send to list names the directory: no chips that say it again
  h += '<div class="askh" data-k="chips">' + (qs.length ? todoNotifyChip(t) : todoChip(t) + todoNotifyChip(t) + todoOriginBadge(t)) + '</div>';
  if (t.summary) h += '<div class="askctx" data-k="summary">' + escapeHtml(t.summary) + '</div>';
  if (t.result && typeof t.result.text === 'string' && t.result.text) h += '<div class="askans" data-k="result">' + escapeHtml(t.result.text) + '</div>';
  var run = todoRunHtml(t);
  if (run) h += '<div class="askans" data-k="run">' + run + '</div>';
  h += todoQuestionsHtml(t);
  if (t.handoff) h += '<details data-k="details"><summary>Details</summary><div class="askctx">' + escapeHtml(t.handoff) + '</div></details>';
  if (open) (Array.isArray(t.sends) ? t.sends : []).forEach(function (s) {
    if (s.state !== 'unknown' || !todoHolds(t, s)) return;
    var key = id + '|' + escapeHtml(s.send_id), read = st.read[s.send_id];
    h += '<div class="dgmsg bad" data-k="unknown-' + escapeHtml(s.send_id) + '">' + (read ? 'The session already read these answers: nothing changed. ' : 'Delivery not confirmed: ') + escapeHtml(todoSendLabel(s)) +
      '<div class="askopts"><button class="startbtn" type="button" data-todocheck="' + key + '">Check</button>' + (read ? '' : '<button class="startbtn" type="button" data-todorelease="' + key + '">Release</button>') + '</div></div>';
  });
  // the hub takes a delivered send back while it is unread and that session is offline; the page cannot tell "read"
  (Array.isArray(t.sends) ? t.sends : []).forEach(function (s) {
    var off = todoOffline(s);
    if (!off) delete st.noback[s.send_id];      // a refused Take back is offered again the next time that session is offline
    if (!open || !off || s.state !== 'sent' || st.read[s.send_id] || st.noback[s.send_id] || !todoHolds(t, s)) return;
    h += '<div class="dgmsg" data-k="offline-' + escapeHtml(s.send_id) + '">' + escapeHtml(todoSendLabel(s)) + ' is offline. If it has not read your answers, take them back.' +
      '<div class="askopts"><button class="startbtn" type="button" data-todorelease="' + id + '|' + escapeHtml(s.send_id) + '">Take back</button></div></div>';
  });
  var unread = open && todoUnread(t);
  if (unread) h += '<div class="dgmsg bad" data-k="unread">' + escapeHtml(todoSeen(unread) ? todoSendLabel(unread) + ': ' + unread.error.message + '. Sending the answers again can be a duplicate.'
    : 'Nothing was delivered: ' + todoSendLabel(unread) + ' ended before reading. Send the answers again.') + '</div>';
  // Retry posts the same send again (same send id): the only way on when every question is already in it
  var retry = todoRetryable(t);
  if (st.err) h += '<div class="dgmsg bad" data-k="err" role="alert">' + escapeHtml(st.pending && !st.busy && !retry ? 'No reply from the hub. The card changed since: send it again.' : st.err) +
    (retry ? '<div class="askopts"><button class="startbtn" type="button" data-todoretry="' + id + '">Retry</button></div>' : '') + '</div>';
  if (open && !qs.length) h += '<div class="askopts" data-k="send">' + todoSendHtml(t) + '</div>';
  else if (open && todoLeft(t).length) h += todoBarHtml(t);
  h += '<div class="todoquiet" data-k="quiet">' + (open
    ? '<button type="button" data-todoedit="' + id + '">Edit</button><button type="button" data-tododone="' + id + '">Done</button><button type="button" data-tododrop="' + id + '">Drop</button>'
    : '<button type="button" data-todoedit="' + id + '">Edit</button><button type="button" data-todoreopen="' + id + '">Reopen</button>');
  return h + '</div></div></div>';
}
// The drawn list is patched in place, never replaced: the node with the focus is neither replaced, moved nor removed, so a
// poll or another card's send leaves the keyboard, the caret, an open select and an open "Details" alone.
function todoPatch(a, b) {
  if (a.nodeType !== 1) { if (a.nodeValue !== b.nodeValue) a.nodeValue = b.nodeValue; return; }
  var act = document.activeElement;
  Array.prototype.slice.call(a.attributes).forEach(function (x) { if (!b.hasAttribute(x.name) && x.name !== 'open' && x.name !== 'style') a.removeAttribute(x.name); });
  Array.prototype.slice.call(b.attributes).forEach(function (x) { if (a.getAttribute(x.name) !== x.value) a.setAttribute(x.name, x.value); });
  if (a.nodeName === 'TEXTAREA') { if (a !== act && a.value !== b.value) a.value = b.value; return; }
  if (a.nodeName === 'SELECT' && a === act && a.value !== '' && b.value !== '') return;
  var picked = a.nodeName === 'SELECT' ? b.value : null, ref = a.firstChild;
  Array.prototype.slice.call(b.childNodes).forEach(function (n) {
    var key = n.nodeType === 1 ? n.getAttribute('data-k') : null, m = null;
    if (key) { for (var c = ref; c && !m; c = c.nextSibling) if (c.nodeType === 1 && c.getAttribute('data-k') === key) m = c; }
    else if (ref && ref.nodeName === n.nodeName && !(ref.nodeType === 1 && ref.getAttribute('data-k'))) m = ref;
    if (!m) { a.insertBefore(n, ref); return; }
    if (m !== ref && m.contains(act)) while (ref !== m) { var next = ref.nextSibling; a.appendChild(ref); ref = next; }      // the others move past it
    if (m === ref) ref = m.nextSibling; else a.insertBefore(m, ref);
    todoPatch(m, n);
  });
  while (ref) { var after = ref.nextSibling; if (!ref.contains(act)) a.removeChild(ref); ref = after; }
  if (picked !== null) a.value = picked;
}
// the answer field grows with its text
function todoGrow(el, shrink) {
  if (!el.style || !el.scrollHeight) return;
  var at = view.scrollTop;      // the one-row moment clamps the scroll position in WebKit: put it back
  if (shrink) el.style.height = '';
  if (el.scrollHeight > el.clientHeight) el.style.height = (el.scrollHeight + el.offsetHeight - el.clientHeight) + 'px';
  if (shrink) view.scrollTop = at;
}
function todoDraw(html) {
  var root = view.querySelector ? view.querySelector('[data-todolist]') : null;
  if (!root) view.innerHTML = html;
  else {
    var act = document.activeElement, held = act && view.contains(act) ? act.getBoundingClientRect().top : null;
    var next = document.createElement('template');
    next.innerHTML = html;
    todoPatch(root, next.content.firstChild);
    if (held !== null && act.isConnected) view.scrollTop += act.getBoundingClientRect().top - held;      // a card above changed height
  }
  if (view.querySelectorAll) Array.prototype.forEach.call(view.querySelectorAll('[data-todotext]'), function (el) { todoGrow(el); });
}
function renderTodo() {
  if (!todoView) return;
  if (todo.form) { renderTodoForm(); return; }
  todo.formDrawn = null;
  title.textContent = 'Todo';
  // live asking session first, then the oldest
  var live = todoOpen().sort(function (a, b) { return (b.origin_live ? 1 : 0) - (a.origin_live ? 1 : 0) || (a.created_at || 0) - (b.created_at || 0); });
  var closed = todo.list.filter(function (t) { return t && t.status !== 'open'; });
  var sent = live.filter(todoSent), act = document.activeElement, held = act && act.closest && act.closest('[data-todocard]');
  live = live.filter(function (t) { return !todoSent(t); });
  // the patch never removes the focused node: a card that goes into the folded group lets the focus go first
  if (held && !todo.sent && sent.some(function (t) { return String(t.id) === held.getAttribute('data-todocard'); })) act.blur();
  var asked = 0, sessions = {};
  live.forEach(function (t) {
    var n = todoLeft(t).length;
    if (!n) return;
    asked += n;
    var o = t.origin || {};
    sessions[o.conv || o.node + '/' + o.name] = true;
  });
  var html = '<div data-todolist="1"><div class="askopts" data-k="add"><button class="startbtn" type="button" data-todonew="1">Add todo</button></div>';
  if (asked) html += '<div class="todosum" data-k="sum">' + plural(asked, 'question') + ', ' + plural(Object.keys(sessions).length, 'session') + '</div>';
  if (live.length) html += '<h2 data-k="head">Open (' + live.length + ')</h2>' + live.map(todoCard).join('');
  else if (todo.loaded) html += '<div class="banner" data-k="none">Nothing open. Add a todo, or start one from a report or ask card.</div>';
  else html += '<div class="banner" data-k="loading">Loading...</div>';
  if (sent.length) {
    html += '<button class="row" data-k="sentfold" type="button" data-todosent="1" aria-expanded="' + (todo.sent ? 'true' : 'false') + '"><span class="rowmain"><div class="name">Sent, in progress (' + escapeHtml(sent.length) + ') ' + (todo.sent ? '&#9662;' : '&#9656;') + '</div></span></button>';
    if (todo.sent) html += sent.map(todoCard).join('');
  }
  if (closed.length || todo.closed) {
    html += '<button class="row" data-k="fold" type="button" data-todofold="1" aria-expanded="' + (todo.closed ? 'true' : 'false') + '"><span class="rowmain"><div class="name">Closed (' + escapeHtml(closed.length) + ') ' + (todo.closed ? '&#9662;' : '&#9656;') + '</div></span></button>';
    if (todo.closed) html += closed.map(todoCard).join('');
  }
  todoDraw(html + '</div>');
  var shown = todo.show && view.querySelector ? view.querySelector('[data-todocard="' + todo.show + '"]') : null;
  if (shown) { shown.scrollIntoView({ block: 'start' }); todo.show = ''; }
}
// the focused element inside this card, if any
function todoFocused(id) {
  var a = typeof document !== 'undefined' ? document.activeElement : null;
  var c = a && a.closest ? a.closest('[data-todocard]') : null;
  return c && c.getAttribute('data-todocard') === id ? a : null;
}
function todoPut(x) {
  if (!x || typeof x.id !== 'string') return;
  todo.gen++;      // a list read that left earlier is older than this
  todo.list = todo.list.map(function (t) { return t.id === x.id ? Object.assign({}, t, x) : t; });
}
function todoAnswerSend(id) {
  var t = todoById(id), st = todoSt(id);
  if (!t || t.status !== 'open' || st.busy) return;
  var answers = todoAnswers(t), hit = todoPick(t).hit;
  if (!answers.length || !hit) return;
  var f = todoFocused(id);
  if (f && f.blur) f.blur();      // the owner tapped Send: this card's keyboard or picker is done
  var body = { id: t.id, answers: answers, target: hit.to }, sig = JSON.stringify(body);
  // one send id per attempt: the same answers to the same target after a lost reply keep it, so nothing is delivered twice
  if (!st.pending || st.pending.sig !== sig) st.pending = { sig: sig, id: crypto.randomUUID() };
  body.send_id = st.pending.id; body.rev = t.rev || 1;
  st.pending.body = body;
  st.pending.label = hit.v === 'new' ? 'new session on ' + hit.to.node : hit.label;
  answers.forEach(function (a) {
    var q = todoQs(t).filter(function (x) { return x.id === a.qid; })[0];
    todoDrafts[id][todoKey(t, q)].s = body.send_id;
  });
  todoDraftSave();
  todoPostAnswer(id);
}
function todoPostAnswer(id) {
  var st = todoSt(id), p = st.pending;
  if (!p || st.busy) return;
  st.busy = true; st.err = '';
  renderTodo();
  var done = function (r) { todoAnswered(id, p.body, p.label, r); };
  controlCall('POST', '/v1/chat/todos/answer', p.body).then(done, function () { done({ status: -1, body: {} }); });
}
function todoAnswered(id, body, label, r) {
  var st = todoSt(id), b = r.body || {}, state = r.status === 200 && b.send ? b.send.state : '';
  st.busy = false;
  todoPut(b.todo);
  if (state === 'sent' || state === 'unknown') {
    st.pending = null; st.lost = [];
    if (state === 'sent') toast('Sent to ' + label);
    var f = todoFocused(id), at = f && String(f.getAttribute('data-todotext') || '').split('|')[1];
    if (body.answers.some(function (a) { return a.qid === at; })) { f.blur(); f = null; }      // its field is read-only now and goes
    if (!f || f.tagName !== 'TEXTAREA') st.open = false;      // not while the owner is already typing the next one
  } else if (state === 'sending') st.err = 'Still sending. Tap Retry to check.';
  else if (state === 'failed') { st.pending = null; st.err = 'Not delivered. Your answers are kept, try again.'; }
  // refused because a send whose reply was lost had arrived: that is what the owner has to know
  else if ((b.error === 'stale_todo' || b.error === 'answered') && ((todoById(id) || {}).sends || []).some(function (s) { return s.state !== 'failed' && st.lost.indexOf(s.send_id) >= 0; })) { st.pending = null; st.lost = []; st.err = TODO_ARRIVED; }
  else if (b.error === 'stale_todo') { st.pending = null; st.err = 'The questions changed, check again'; }
  else if (b.error === 'target_gone') {
    st.pending = null; st.sel = ''; st.chosen = true; st.err = 'That session is gone. Pick a target again.';
    ctl.at = 0; refreshCtl(); loadTodoPeers().then(function (ch) { if (ch) renderTodo(); });
  } else if (!r.hinted) {
    if (r.status <= 0 || r.status >= 500) { st.lost.push(body.send_id); st.err = 'No reply from the hub. Tap Retry.'; }
    else { st.pending = null; st.err = String(b.message || b.error || 'Could not send (' + r.status + ')'); }
  }
  renderTodo();
  loadTodos();
}
function todoRelease(id, sendId) {
  api('POST', '/v1/chat/todos/answer/release', { id: id, send_id: sendId }).then(function (r) {
    var b = r.body || {};
    if (r.status === 200) todoPut(b.todo);
    else if (b.error === 'already_read') todoSt(id).read[sendId] = true;
    else if (b.error === 'not_unknown') { todoSt(id).noback[sendId] = true; toast('Not taken back: the session has them or is back'); }
    else toast(String(b.message || b.error || 'Could not release (' + r.status + ')'));
    renderTodo();
    loadTodos();
  });
}
// "Check" opens the session the answers went to: the owner sees whether they arrived
function todoCheck(id, sendId) {
  var t = todoById(id), s = ((t && t.sends) || []).filter(function (x) { return x.send_id === sendId; })[0];
  if (s && typeof s.peer === 'string') location.hash = '#/peer/' + encodeURIComponent(s.peer);
  else if (s && s.node && s.id) location.hash = '#/ctl/' + encodeURIComponent(s.node) + '/' + s.id;
  else loadTodos();
}
function todoFormOf(t) {
  var g = t && t.target ? t.target : {}, sel = modelSelOf(g.model);
  return { id: t ? t.id : '', title: t ? String(t.title || '') : '', handoff: t ? String(t.handoff || '') : '',
    node: g.node || '', dir: g.dir || '', model: sel, modelOther: sel === 'other' ? String(g.model || '') : '',
    effort: g.effort || '', mode: g.mode || '', source: null, need: false, notify: t && t.notify_at ? notifyInputOf(t.notify_at) : '', notifyWas: t && t.notify_at ? notifyInputOf(t.notify_at) : '' };
}
// the reminder time: the phone's local clock in the form (datetime-local, "YYYY-MM-DDTHH:mm"), UTC milliseconds on the hub
function notifyInputOf(ms) {
  var d = new Date(ms), p = function (n) { return (n < 10 ? '0' : '') + n; };
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + 'T' + p(d.getHours()) + ':' + p(d.getMinutes());
}
function notifyMsOf(v) {
  var m = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)/.exec(String(v || ''));
  if (!m) return 0;
  var ms = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]).getTime();
  return isFinite(ms) ? ms : 0;
}
function todoFormRead() {
  var f = todo.form, el = $('todotitle');
  if (!f || !el || typeof el.value !== 'string') return;
  f.title = el.value; f.handoff = $('todohandoff').value || '';
  f.node = $('todonode').value || ''; f.dir = $('tododir').value || '';
  f.model = $('todomodel').value; f.modelOther = $('todomodelother').value.trim(); f.effort = $('todoeffort').value;
  f.mode = $('todomode').value;
  var nel = $('todonotify');
  if (nel && typeof nel.value === 'string') f.notify = nel.value;
}
function renderTodoForm() {
  var f = todo.form;
  if (todo.formDrawn === f) todoFormRead();
  title.textContent = f.id ? 'Edit todo' : 'New todo';
  var html = f.id ? '<h2>Todo ' + escapeHtml(f.id) + '</h2>' : '';
  html += '<input class="field" id="todotitle" placeholder="Title" maxlength="160" autocomplete="off" value="' + escapeHtml(f.title) + '">';
  html += '<textarea class="field" id="todohandoff" placeholder="Handoff (optional)" maxlength="8000">' + escapeHtml(f.handoff) + '</textarea>';
  html += '<input class="field" id="todonode" placeholder="Machine (optional)" maxlength="64" autocomplete="off" autocapitalize="off" spellcheck="false" value="' + escapeHtml(f.node) + '">';
  html += '<input class="field" id="tododir" placeholder="Directory (optional)" maxlength="400" autocomplete="off" autocapitalize="off" spellcheck="false" value="' + escapeHtml(f.dir) + '">';
  html += modelSelectHtml('todomodel', 'todomodelother', f.model, f.modelOther);
  html += effortSelectHtml('todoeffort', f.effort);
  html += '<select class="field" id="todomode"><option value=""' + (!f.mode ? ' selected' : '') + '>No mode (machine default)</option><option value="headless"' + (f.mode === 'headless' ? ' selected' : '') + '>Headless</option><option value="window"' + (f.mode === 'window' ? ' selected' : '') + '>Terminal window</option></select>';
  html += '<label class="todohint" for="todonotify">Notify me at (this phone\'s time, optional)</label>' +
    '<input class="field" type="datetime-local" id="todonotify" value="' + escapeHtml(f.notify) + '">' +
    '<button class="startbtn alt" type="button" data-todonotifyclear="1">Clear notify time</button>';
  if (f.source) html += '<div class="banner">From ' + escapeHtml(String(f.source.kind || '')) + ' ' + escapeHtml(String(f.source.ref || '')) + '</div>';
  var ft = f.id ? todoById(f.id) : null;
  if (ft && ft.status === 'open') html += '<div class="askopts">' + todoSendHtml(ft) + '</div>';
  html += '<button class="startbtn" type="button" data-todosave="1"' + (todo.busy ? ' disabled' : '') + '>' + (todo.busy ? 'Saving...' : f.id ? 'Save' : 'Add todo') + '</button>';
  html += '<button class="startbtn alt" type="button" data-todocancel="1">Cancel</button>';
  view.innerHTML = html;
  $('todotitle').value = f.title; $('todohandoff').value = f.handoff;
  $('todonode').value = f.node; $('tododir').value = f.dir;
  $('todomodel').value = f.model; $('todomodelother').value = f.modelOther; $('todoeffort').value = f.effort;
  $('todomode').value = f.mode;
  var ne = $('todonotify');
  if (ne) ne.value = f.notify;
  todo.formDrawn = f;
}
// The "Questions from <session>" push and the reminder open #/todo/<id>: a todo with questions is answered in its card,
// so only the Edit button gets the form.
function todoShowCard(t) {
  if (todo.edit === t.id || !todoQs(t).length) return false;
  if (t.status !== 'open') todo.closed = true;      // unfold the list it sits in
  else if (todoSent(t)) todo.sent = true;
  todoSt(t.id).open = true; todo.form = null; todo.show = t.id;
  location.replace('#/todo');
  return true;
}
function todoOpenForm(id) {
  if (id) {
    var t = todoById(id);
    if (t) { if (todoShowCard(t)) return; todo.form = todoFormOf(t); }
    else { var f = todoFormOf(null); f.id = id; f.need = true; todo.form = f; loadTodos(); }
  } else if (!todo.form || todo.form.id) todo.form = todoFormOf(null);
  renderTodo();
}
function loadTodos() {
  if (!isRemote()) return Promise.resolve(false);
  var g = ++todo.gen;
  todo.at = Date.now(); todo.loading = true;
  return api('GET', '/v1/chat/todos').then(function (r) {
    if (g !== todo.gen) return false;
    todo.loading = false;
    // a failure is quiet: keep the last list (initially empty)
    if (r.status === 200 && r.body && Array.isArray(r.body.todos)) {
      todo.list = r.body.todos.filter(function (t) { return t && typeof t.id === 'string'; });
      todoSettle();
    }
    todo.loaded = true;
    if (todoView) {
      if (todo.form && todo.form.need) { var t = todoById(todo.form.id); if (t) { if (todoShowCard(t)) return true; todo.form = todoFormOf(t); } }
      renderTodo();
    } else if (!peer && !newScreen && !ctlView && !asksView && !searchView) renderList();
    return true;
  });
}
// The Todo screen needs the peer list for the "Send to" options and the online state of a peer run; the home tick is
// the only other reader, so a deep link to #/todo reads it here too.
function loadTodoPeers() {
  if (!isRemote()) return Promise.resolve(false);
  return api('GET', '/v1/peers').then(function (r) {
    if (r.status !== 200 || !r.body) return false;
    peers = Array.isArray(r.body.peers) ? r.body.peers : [];
    draftFill();
    if (r.body.you && r.body.you.node) me = r.body.you.node;
    return true;
  }, function () { return false; });
}
function todoPost(path, body) {
  return api('POST', path, body).then(function (r) {
    if (r.status !== 200) toast(r.body && r.body.error ? String(r.body.error) : 'Could not save the todo (' + r.status + ')');
    return r;
  });
}
function todoPrompt(t) {
  var title = String(t.title || ''), handoff = String(t.handoff || '');
  var footer = '\n\n[todo ' + t.id + '] When this work is finished, call the mesh tool todo_result with id "' + t.id + '" and a one-line result.';
  var room = MAX_PROMPT_CHARS - title.length - footer.length - 2, cut = handoff.length > room;
  if (cut) {
    var note = '\n[handoff cut to fit; full text in the phone Todo]';
    handoff = handoff.slice(0, room - note.length) + note;
  }
  return { prompt: title + (handoff ? '\n\n' + handoff : '') + footer, cut: cut };
}
function clearTodoPrefill() { pendingTodoPrefill = null; todoFill = null; }
function activeTodoPrefill() {
  if (pendingTodoPrefill && Date.now() - pendingTodoPrefill.at >= TODO_PREFILL_MS) clearTodoPrefill();
  return pendingTodoPrefill;
}
function todoStart(t) {
  var g = t.target || {};
  var p = todoPrompt(t);
  pendingTodoPrefill = {
    todo: t.id, node: g.node || '', dir: g.dir || '', prompt: p.prompt, cut: p.cut,
    name: String(t.title || '').replace(/\s+/g, ' ').trim().slice(0, 60),
    model: String(g.model || ''), effort: EFFORT_CHOICES.indexOf(g.effort) >= 0 ? g.effort : '',
    mode: g.mode === 'headless' || g.mode === 'window' ? g.mode : '',
    title: t.title, origin: todoOrigin(t), at: Date.now()
  };
  todoFill = { prompt: pendingTodoPrefill.prompt, name: pendingTodoPrefill.name };
  location.hash = pendingTodoPrefill.node ? '#/new/' + encodeURIComponent(pendingTodoPrefill.node) : '#/new';
}
function todoSave(after) {
  var f = todo.form, hash = location.hash;
  if (!f || todo.busy) return;
  todoFormRead();
  var target = {}, model = f.model === 'other' ? String(f.modelOther || '').trim() : String(f.model || '');
  if (f.node) target.node = f.node;
  if (f.dir) target.dir = f.dir;
  if (model) target.model = model;
  if (f.effort) target.effort = f.effort;
  if (f.mode) target.mode = f.mode;
  var body = { title: String(f.title || '').trim(), handoff: String(f.handoff || '') };
  var nms = notifyMsOf(f.notify);   // sent only when it changed, so saving an edit never re-arms a reminder by itself
  if (f.notify !== f.notifyWas) body.notify_at = nms || null;
  if (f.id) { body.id = f.id; body.target = Object.keys(target).length ? target : null; }
  else {
    if (Object.keys(target).length) body.target = target;
    if (f.source) body.source = f.source;
  }
  todo.busy = true; renderTodo();
  todoPost(f.id ? '/v1/chat/todos/update' : '/v1/chat/todos/add', body).then(function (r) {
    todo.busy = false;
    if (r.status === 200) {
      todo.at = 0;
      if (after) {
        if (todo.form !== f || location.hash !== hash) return;
        var saved = r.body.todo;
        todo.list = todo.list.map(function (t) { return t.id === saved.id ? saved : t; });
        todo.form = todoFormOf(saved);
        renderTodo();
        after(saved);
      } else { todo.form = null; location.hash = '#/todo'; loadTodos(); }
      return;
    }
    if (todoView) renderTodo();
  });
}
function todoStatus(id, status) {
  if (todo.busy) return;
  todo.busy = true;
  todoPost('/v1/chat/todos/status', { id: id, status: status }).then(function (r) {
    todo.busy = false;
    if (r.status === 200) { todo.at = 0; loadTodos(); }
    else if (todoView) renderTodo();
  });
}
function todoFirstLine(s, n) {
  var t = String(s == null ? '' : s).split(/\r?\n/)[0].replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) : t;
}
function todoDirOf(p) {
  var s = String(p == null ? '' : p);
  return /^([A-Za-z]:[\\\/]|\/)/.test(s) ? s : '';
}
function todoCaptureText(body, line) {
  var b = String(body == null ? '' : body), room = 8000 - line.length - 2;
  if (b.length > room) b = b.slice(0, room);
  return b ? b + '\n\n' + line : line;
}
// "-> Todo" on a report reader: the add form gets its title, its body and the posting session as the target
function reportTodo() {
  var rep = reports.detail && reports.detail.report;
  if (!rep) return;
  var peer = rep.from_node && rep.from_session ? String(rep.from_node) + '/' + String(rep.from_session) : '';
  var line = 'Source: report ' + String(rep.report_id || '') + (peer ? ' from ' + peer : '');
  var f = todoFormOf(null);
  f.title = todoFirstLine(rep.title, 160);
  f.handoff = todoCaptureText(rep.body, line);
  f.node = String(rep.from_node || '');
  f.dir = todoDirOf(rep.project);
  f.source = { kind: 'report', ref: String(rep.report_id || '') };
  if (peer) f.source.peer = peer.slice(0, 200);
  todo.form = f;
  location.hash = '#/todo/new';
}
function askTodo(id) {
  var a = findAsk(id);
  if (!a) return;
  var node = String(a.from_node || ''), conv = String(a.from_session || '');
  var peer = typeof a.from === 'string' && a.from ? a.from : node && conv ? node + '/' + conv : '';
  var text = String(a.question == null ? '' : a.question);
  (Array.isArray(a.context) ? a.context : []).forEach(function (l) { text += '\n' + String(l); });
  var line = 'Source: ask ' + String(a.ask_id) + (peer ? ' from ' + peer : '');
  var f = todoFormOf(null);
  f.title = todoFirstLine(a.question, 160);
  f.handoff = todoCaptureText(text, line);
  f.node = node || peer.split('/')[0] || '';
  f.dir = todoDirOf(a.project);
  f.source = { kind: 'ask', ref: String(a.ask_id) };
  if (peer) f.source.peer = peer.slice(0, 200);
  todo.form = f;
  location.hash = '#/todo/new';
}

function stateLabel(e) {
  var st = e.state;
  if (st === 'read') return '<span class="ok">read</span>';
  if (st === 'notified') return 'notified';
  if (st === 'queued') return 'queued';
  if (st === 'undelivered' || st === 'expired') return '<span class="bad">' + escapeHtml(st) + '</span>';
  return escapeHtml(st || '');
}

function sizeLabel(n) {
  n = Number(n) || 0;
  if (n < 1024) return n + ' B';
  if (n < 1048576) return Math.round(n / 1024) + ' KB';
  return (Math.round(n / 104857.6) / 10) + ' MB';
}

// attachments of one chat entry: image thumbnails (fetched with the token, shown from a blob: URL)
// and download buttons for everything else
function attachmentsHtml(e) {
  if (!e.atts || !e.atts.length) return e.files ? '<span class="quote">[' + escapeHtml(e.files) + ' file(s)]</span>' : '';
  return e.atts.map(function (a) {
    var key = e.id + ':' + a.n;
    if (a.type && a.type.indexOf('image/') === 0) {
      var u = thumbs[key];
      if (!u) { loadThumb(e.id, a.n); u = 'loading'; }
      if (u === 'loading') return '<span class="thumb ph">' + escapeHtml(a.name) + '&hellip;</span>';
      if (u === 'fail') return '<span class="thumb ph">' + escapeHtml(a.name) + ' (no longer available)</span>';
      return '<img class="thumb" alt="' + escapeHtml(a.name) + '" src="' + escapeHtml(u) + '">';
    }
    return '<button class="filebtn" type="button" data-dl="' + escapeHtml(e.id + '|' + a.n + '|' + a.name) + '">&#128206; ' + escapeHtml(a.name) + ' (' + escapeHtml(sizeLabel(a.size)) + ')</button>';
  }).join('');
}

function blobFetch(id, n) {
  var go = function () { return fetch('/v1/blob?session=' + SESSION + '&msg_id=' + encodeURIComponent(id) + '&n=' + n, { headers: authHeaders(), cache: 'no-store' }); };
  return go().then(function (res) {
    if (res.status === 401 || res.status === 409) return register().then(function (ok) { return ok ? go() : res; });
    return res;
  }).then(function (res) { return res.ok ? res.blob() : null; }, function () { return null; });
}

function loadThumb(id, n) {
  var key = id + ':' + n;
  if (thumbs[key]) return;
  thumbs[key] = 'loading';
  blobFetch(id, n).then(function (b) {
    thumbs[key] = b ? URL.createObjectURL(b) : 'fail';
    if (peer) renderPeer();
  });
}

// In the installed app a file never leaves the page: a download there opens the iOS preview, and the way back can ask for a sign-in.
var VIEW_MAX = 1048576;
var TEXT_FILE = /\.(txt|md|markdown|json|jsonl|log|csv|tsv|ya?ml|toml|ini|conf|cfg|env|xml|html?|svg|css|[cm]?js|tsx?|jsx|py|rb|go|rs|java|kt|swift|c|h|cc|cpp|hpp|cs|php|sh|bash|zsh|ps1|bat|cmd|sql|diff|patch)$/i;
var MD_FILE = /\.(md|markdown)$/i;
function fileSave(blob, name) {
  var url = URL.createObjectURL(blob);
  var a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
  setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
}
function fileShareable(blob, name) {
  if (!nav || !nav.share || !nav.canShare || typeof File !== 'function') return null;
  var type = MD_FILE.test(name) ? 'text/markdown' : TEXT_FILE.test(name) ? 'text/plain' : /\.pdf$/i.test(name) ? 'application/pdf' : 'application/octet-stream';
  try { var f = new File([blob], name, { type: type }); return nav.canShare({ files: [f] }) ? f : null; } catch (e) { return null; }
}
// one load or share at a time; a time, not a flag, so one that never settles cannot block the files for good
var fileBusyAt = 0;
function fileBusy() { return Date.now() - fileBusyAt < 30000; }
// the share sheet, else the download; onLate: the tap was too old for a share call
function fileSend(blob, name, onLate) {
  var f = fileShareable(blob, name);
  if (!f) { fileSave(blob, name); return; }
  if (fileBusy()) return;
  fileBusyAt = Date.now();
  nav.share({ files: [f] }).then(function () { fileBusyAt = 0; }, function (e) {
    fileBusyAt = 0;
    if (e && (e.name === 'AbortError' || e.name === 'InvalidStateError')) return;      // dismissed, or a sheet is open already
    if (onLate && e && e.name === 'NotAllowedError') onLate(); else fileSave(blob, name);
  });
}
// a full screen box: Close, the name, the tools; body is HTML that is safe already (escapeHtml or mdHtml)
function fileBox(blob, name, tools, body, text) {
  var box = document.createElement('div');
  box.className = 'filebox';
  box.setAttribute('role', 'dialog'); box.setAttribute('aria-modal', 'true'); box.setAttribute('aria-label', name);
  box.innerHTML = '<div class="fhead"><button type="button" data-f="close">Close</button><b>' + escapeHtml(name) + '</b>' + tools + '</div><div class="fbody">' + body + '</div>';
  box.addEventListener('click', function (ev) {
    var t = ev.target.closest ? ev.target.closest('[data-f],[data-copy]') : null;
    if (!t) return;
    if (t.getAttribute('data-copy')) { copyBlock(t); return; }
    var act = t.getAttribute('data-f');
    if (act === 'copy') copyText(text).then(function (ok) { toast(ok ? 'Copied' : 'Copy failed'); });
    if (act === 'share' || act === 'open') fileSend(blob, name);
    if (act === 'close' || act === 'open') picBack();
  });
  picShow(box);
  box.querySelector('[data-f]').focus();
}
function fileOpen(blob, name) {
  if (TEXT_FILE.test(name) && blob.size <= VIEW_MAX) {
    blob.text().then(function (text) {
      var tools = '<button type="button" data-f="copy">Copy</button><button type="button" data-f="share">' + (fileShareable(blob, name) ? 'Share' : 'Save') + '</button>';
      var md = MD_FILE.test(name) ? mdHtml(text, { whole: true }) : '';
      fileBox(blob, name, tools, md ? '<div class="md">' + md + '</div>' : '<pre class="ftext">' + escapeHtml(text) + '</pre>', text);
    });
    return;
  }
  // a slow fetch outlives the tap: then a second tap opens the file
  fileSend(blob, name, function () { fileBox(blob, name, '', '<button type="button" data-f="open">Open</button>'); });
}

function download(id, n, name) {
  var inApp = isStandalone(), at = location.hash, shown = picShown;
  if (inApp) { if (fileBusy()) return; fileBusyAt = Date.now(); }
  blobFetch(id, n).then(function (b) {
    if (inApp) fileBusyAt = 0;
    if (!b) toast('That file is no longer available');
    else if (!inApp) fileSave(b, name);
    else if (location.hash === at && picShown === shown) fileOpen(b, name);      // never over a screen or a picture opened meanwhile
  });
}

// The session view: what the terminal did (activity events) interleaved with the mesh messages.
// Plain labels for tool names (render time only; the event keeps the real name). The mesh tools get a Traditional Chinese
// label; any other mcp__<server>__<tool> shows "<server>: <tool>"; built-in names and odd names stay as they are.
var MESH_TOOL_LABELS = {
  mesh_read: '讀取 mesh 訊息', mesh_send: '傳送 mesh 訊息', mesh_reply: '回覆 mesh 訊息', mesh_peers: '查看 mesh 夥伴',
  mesh_status: '查看 mesh 狀態', mesh_publish: '發布 mesh 頁面', mesh_pages: '查看 mesh 頁面', mesh_unpublish: '取消發布 mesh 頁面',
  ask_post: '向你提問', ask_get: '查看提問', ask_wait: '等待回答', ask_list: '列出提問', ask_withdraw: '撤回提問',
  ask_consume: '標記回答已用', info_post: '傳送通知'
};
function toolLabel(name) {
  var n = String(name == null ? '' : name);
  if (n.indexOf('mcp__') !== 0) return n;
  var rest = n.slice(5), i = rest.indexOf('__');
  if (i < 1 || i + 2 >= rest.length) return n;
  var server = rest.slice(0, i), tool = rest.slice(i + 2);
  if (server === 'mesh' && Object.prototype.hasOwnProperty.call(MESH_TOOL_LABELS, tool)) return MESH_TOOL_LABELS[tool];
  return server + ': ' + tool;
}

// Injected notices in the user's turn (teammate / cross-session messages, task notifications, the mesh wake-up pointer) are
// one muted line: "● sender · STATUS — one line"; a tap shows the full text (remembered in openGroups, key "ntc:" + grpKey).
function noticeLine(s, max) {
  s = String(s).replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}
// Claude Code wraps an injected notice in harness text: a leading "Another Claude session sent a message:" line or the "[SYSTEM NOTIFICATION -
// NOT USER INPUT]" preamble, <system-reminder> blocks, and trailers ("This came from another Claude session ...", "The cloud review produced ...").
// Strip those known wrappers and return the notice itself; any other text before or after it is the user's, so it is left in place (-> no collapse).
var NOTICE_TAG_RE = /<(?:teammate-message|cross-session-message|task-notification)(?=[\s>])/;
var NOTICE_CLOSE_RE = /<\/(?:teammate-message|cross-session-message|task-notification)>/g;
var SYSREM_RE = /^\s*<system-reminder>[\s\S]*?<\/system-reminder>/;
// The harness text that may follow a notice (system-reminder blocks, the cross-session trailer, the cloud-review findings): returns what is left
// of the tail once those are stripped (leading whitespace gone too). Used after the last notice and between two notices.
function noticeTrailer(tail) {
  var m, prev, at, rest;
  do {      // trailing wrappers
    prev = tail;
    tail = tail.replace(/^\s+/, '');
    m = SYSREM_RE.exec(tail); if (m) tail = tail.slice(m[0].length);
    if (tail.indexOf('This came from another Claude session') === 0) {      // through "permission laundering."; a user's line after it stays
      at = tail.indexOf('permission laundering.');
      if (at >= 0) tail = tail.slice(at + 'permission laundering.'.length);      // unknown wording: strip nothing, the entry shows in full
    }
    if (tail.indexOf('The cloud review produced the following findings:') === 0) {      // the heading and findings, up to the closing sentence; a user's text after it stays
      at = tail.indexOf('\n'); rest = at < 0 ? '' : tail.slice(at + 1);
      var findEnd = 'When presenting these findings, prioritize and relate them to that note.', fi = rest.indexOf(findEnd);
      if (fi >= 0) tail = rest.slice(fi + findEnd.length);
      else {
        rest = rest.trim();
        if (rest.charAt(0) === '[' && rest.charAt(rest.length - 1) === ']') { try { JSON.parse(rest); tail = ''; } catch (e) {} }
      }
    }
  } while (tail !== prev);
  return tail;
}
function noticeUnwrap(t) {
  var m, last = null, head, tail, prev, at, rest;
  do {      // leading wrappers, in any order
    prev = t;
    m = SYSREM_RE.exec(t); if (m) t = t.slice(m[0].length).replace(/^\s+/, '');
    m = /^Another Claude session sent a message:[ \t]*\r?\n/.exec(t); if (m) t = t.slice(m[0].length).replace(/^\s+/, '');
    if (/^\[SYSTEM NOTIFICATION - NOT USER INPUT\]/.test(t)) {      // only the known preamble; anything else before the tag is the user's
      m = NOTICE_TAG_RE.exec(t);
      if (m) {
        at = t.indexOf('\n'); var first = at < 0 ? t : t.slice(0, at); rest = at < 0 ? '' : t.slice(at + 1, m.index); at = rest.indexOf('approval or consent.');
        if (/^\[SYSTEM NOTIFICATION - NOT USER INPUT\][ \t\r]*$/.test(first) && rest.indexOf('This is an automated background-task event') === 0 && at >= 0 && !/\S/.test(rest.slice(at + 'approval or consent.'.length))) t = t.slice(m.index);
      }
    }
  } while (t !== prev);
  NOTICE_CLOSE_RE.lastIndex = 0;
  while ((m = NOTICE_CLOSE_RE.exec(t))) last = m;
  if (!last) return t;
  head = t.slice(0, last.index + last[0].length); tail = t.slice(head.length);
  tail = noticeTrailer(tail);
  return /\S/.test(tail) ? head + tail : head;
}
function noticeInfo(text) {
  var t = String(text == null ? '' : text).trim(), m, sender = '', status = '', line = '';
  if (/^\[agent-mesh\] New message\s/.test(t)) {
    m = /\bfrom ([^\s()\/]+\/[^\s()]+)/.exec(t);
    var id = /New message (\S+)/.exec(t);
    return { sender: m ? m[1] : 'mesh', status: '', line: id ? 'new message ' + id[1] : 'new message' };
  }
  t = noticeUnwrap(t);
  var tm = /^<(teammate-message|cross-session-message|task-notification)(?=[\s>])/.exec(t), more = 0, cm, after, nx;
  if (!tm) return null;
  // One turn can carry several notices back to back (Claude Code batches them), with a <system-reminder> or a trailer between them: only the
  // first one is shown, "(+N more)" counts the rest. Anything else after a notice is the user's text: show it all.
  var rem = t, first = null;
  for (;;) {
    cm = /<\/(?:teammate-message|cross-session-message|task-notification)>/.exec(rem);
    if (!cm) return null;
    if (first === null) first = rem.slice(0, cm.index + cm[0].length);
    after = noticeTrailer(rem.slice(cm.index + cm[0].length));
    if (!/\S/.test(after)) break;
    nx = /^Another Claude session sent a message:[ \t]*\r?\n/.exec(after); if (nx) after = after.slice(nx[0].length).replace(/^\s+/, '');
    if (!/^<(?:teammate-message|cross-session-message|task-notification)(?=[\s>])/.test(after)) return null;      // the user's text between or after
    more += 1; rem = after;
  }
  t = first;
  var om = /^<[^>"]*(?:"[^"]*"[^>"]*)*>/.exec(t), tag = om ? om[0] : t, body = om ? t.slice(tag.length) : '';   // a quoted attribute may hold a '>'
  body = body.replace(/<\/(teammate-message|cross-session-message|task-notification)>\s*$/, '');
  m = (tm[1] === 'cross-session-message' && /\bfrom-name="([^"]+)"/.exec(tag)) || /\b(?:teammate_id|from)="([^"]*)"/.exec(tag);      // from= is a pipe path, from-name the session's name
  sender = m ? m[1] : (tm[1] === 'task-notification' ? 'task' : 'message');
  var sm = /\bSTATUS:\s*([A-Z][A-Z_]*)\b/.exec(body), st = /<status>\s*([^<]*?)\s*<\/status>/i.exec(body), rest = body;
  if (sm) { status = sm[1]; rest = body.slice(sm.index + sm[0].length).replace(/^[\s|:\-—]+/, ''); if (!/\S/.test(rest.replace(/<[^>]*>/g, ''))) rest = body.slice(0, sm.index); }
  else if (st) status = noticeLine(st[1], 24);
  var sum = /\bsummary="([^"]*)"/.exec(tag) || /<summary>\s*([^<]*?)\s*<\/summary>/i.exec(body);
  if (sum && /\S/.test(sum[1])) line = sum[1];
  else {
    var lines = rest.replace(/<[^>]*>/g, ' ').split(/\r?\n/).filter(function (l) { return /\S/.test(l); });
    line = lines.length ? lines[0] : '';
  }
  return { sender: noticeLine(sender, 60), status: status, line: noticeLine(line, 120) + (more ? ' (+' + more + ' more)' : '') };
}
function noticeHtml(ev, n) {
  var key = 'ntc:' + grpKey(ev), open = !!openGroups[key];
  return '<button class="act notice' + (open ? ' open' : '') + '" data-grp="' + escapeHtml(key) + '" type="button"><i class="ndot">●</i> ' +
    escapeHtml((n.sender || 'message') + (n.status ? ' · ' + n.status : '') + (n.line ? ' — ' + n.line : '')) + '</button>' +
    (open ? '<div class="act user noticebody">' + escapeHtml(ev.text) + '</div>' : '');
}
// the hub's answer message (hub/todos.js answerMessage) shows as one line; a tap shows all of it. Display only, and
// only for the owner's own messages: never a peer's text.
function todoAnswerHtml(text, key) {
  var m = /^\[todo (td_[0-9a-f]{12})\] The owner answered (\d+) of (\d+) questions\./.exec(text);
  if (!m) return '';
  var t = todoById(m[1]), k = 'tda:' + key;
  // a thread opened straight from a notification: the titles are not here yet
  if (!t && isRemote() && !todo.loaded && !todo.loading) loadTodos().then(function (ok) { if (ok && peer && screen === 'feed') renderThread(false); });
  return '<button class="answerline" type="button" data-todomsg="' + escapeHtml(k) + '" aria-expanded="' + !!openGroups[k] + '"><span class="answert">Todo answers: ' +
    escapeHtml(t ? t.title : m[1]) + '</span><span class="answern">, ' + m[2] + ' of ' + m[3] + '</span>' + CARET + '</button>' +
    '<div class="answerfull"><span>' + escapeHtml(text) + '</span><button class="answercopy" type="button" data-msgcopy="1">Copy</button></div>';
}
function actHtml(ev) {
  if (ev.k === 'tool') return '<div class="act tool"><b>' + escapeHtml(toolLabel(ev.name)) + '</b> ' + escapeHtml(ev.arg || '') + '</div>';
  if (ev.k === 'error') return '<div class="act err">' + escapeHtml(ev.name ? toolLabel(ev.name) : 'tool') + ' failed: ' + escapeHtml(ev.text || '') + '</div>';
  if (ev.k === 'user') {
    var n = noticeInfo(ev.text);
    return n ? noticeHtml(ev, n) : '<div class="act user">' + (todoAnswerHtml(String(ev.text || ''), grpKey(ev)) || escapeHtml(ev.text)) + '</div>';
  }
  return '<div class="act asst md">' + mdHtml(ev.text) + '</div>' +
    '<div class="racts"><button class="ract" type="button" data-actcopy="1" aria-label="Copy reply" title="Copy reply"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/></svg></button>' +
    '<button class="ract" type="button" data-branch="1" aria-label="Branch here" title="Branch here"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true"><circle cx="6" cy="5" r="2"/><circle cx="18" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><path d="M6 7v10M18 7v3a4 4 0 0 1-4 4H8"/></svg></button></div>';
}

// Runs of two or more tool calls fold into one line ("5 tool calls", no tool names); a tap opens or closes it.
// Open groups are remembered by their first event, so a re-render keeps them open.
var openGroups = {};
function grpKey(ev) { return String(ev.seq != null ? ev.seq : ev.t); }
function foldHtml(evs) {
  if (evs.length < 2) return evs.map(actHtml).join('');
  var key = grpKey(evs[0]), open = !!openGroups[key];
  return '<button class="act fold' + (open ? ' open' : '') + '" data-grp="' + escapeHtml(key) + '" type="button">' + (open ? '&#9662; ' : '&#9656; ') +
    escapeHtml(evs.length) + ' tool calls</button>' +
    (open ? '<div class="foldbody">' + evs.map(actHtml).join('') + '</div>' : '');
}
// items: [{ ev } | { html }] in display order -> html, folding consecutive tool events
function actsHtml(items) {
  var html = '', run = [];
  function flush() { if (run.length) { html += foldHtml(run); run = []; } }
  items.forEach(function (it) {
    if (it.ev && it.ev.k === 'tool') { run.push(it.ev); return; }      // a failure stays visible and ends the run
    flush();
    html += it.ev ? actHtml(it.ev) : it.html;
  });
  flush();
  return html;
}

// The open session hit its usage limit: from the live status (and the home summary of the session), else null.
// { at } = epoch ms it resumes (0 = unknown). Messages sent meanwhile are held until then.
function limitNow() {
  var a = sess[peer], st = actStatus || (a && a.status) || null;
  return st === 'limited' ? { at: limitAt || (a && a.limit_resets_at) || 0 } : null;
}

// ---- behavior digest: a peer's behavior-digest/v1 block becomes a checklist; the choice goes back as behavior-select/v1 ----

var DIGEST_REVIEW = { node: 'my-desktop', dir: 'C:\\Users\\me\\.claude', model: 'opus' };   // where "Save + review on PC" runs /behavior-review
var DG_ITEM_RE = /^[A-Za-z0-9_-]{1,40}$/;
var DG_DIGEST_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;     // it goes into the /behavior-review command line: no '..', no leading '-' or '.'
var DG_SEV = ['high', 'med', 'low'];
var DG_NOTE_MAX = 2000;
var FENCE = String.fromCharCode(96, 96, 96);
var dgState = {};              // "peer\ndigest_id" -> { sel: { item id: true }, group: 'none'|'type'|'severity', note, busy: ''|'send'|'review', msg, bad, sent }
var dgLast = {};               // the digests of the open thread as last drawn, by digest_id

function dgSt(id) { var k = peer + '\n' + id; return dgState[k] || (dgState[k] = { sel: Object.create(null), group: 'none', note: '', busy: '', msg: '', bad: false, sent: null }); }
// text -> [{ text } | { info, code, raw }], cut at the fences exactly where mdHtml sees them
function fenceSplit(s) {
  var lines = String(s == null ? '' : s).replace(/\r\n?/g, '\n').split('\n'), out = [], buf = [], i = 0;
  function flush() { if (buf.length) { out.push({ text: buf.join('\n') }); buf = []; } }
  while (i < lines.length) {
    if (/^\s*\x60\x60\x60/.test(lines[i])) {
      var open = lines[i], code = [];
      for (i++; i < lines.length && !/^\s*\x60\x60\x60/.test(lines[i]); i++) code.push(lines[i]);
      flush();
      out.push({ info: open.trim().slice(3).trim(), code: code.join('\n'), raw: [open].concat(code, i < lines.length ? [lines[i]] : []).join('\n') });
      i++; continue;
    }
    buf.push(lines[i]); i++;
  }
  flush();
  return out;
}
function dgJson(code) { try { var j = JSON.parse(code); return j && typeof j === 'object' && !Array.isArray(j) ? j : null; } catch (e) { return null; } }
function dgStr(v, n) { return typeof v === 'string' ? v.slice(0, n) : v == null ? '' : String(v).slice(0, n); }
// one behavior-digest/v1 block -> a part, or null (then it stays an ordinary code block)
function dgPart(seg) {
  if (seg.info !== 'behavior-digest/v1') return null;
  var j = dgJson(seg.code);
  if (!j || typeof j.digest_id !== 'string' || !DG_DIGEST_RE.test(j.digest_id) || !Array.isArray(j.items)) return null;
  var parts = j.parts === undefined ? 1 : j.parts, part = j.part === undefined ? 1 : j.part;      // absent = 1/1; anything else odd is not a digest part
  if (!Number.isInteger(parts) || parts < 1 || !Number.isInteger(part) || part < 1 || part > parts) return null;
  return { id: j.digest_id, night: dgStr(j.night, 40), source: dgStr(j.source, 80), part: part, parts: parts, items: j.items };
}
// Optional extras of an item (all untrusted): metric { name, value, unit?, limit? }, cost_usd, agent. Copied only when
// the types are right (strings of 1 to 60 characters, finite numbers); anything else is ignored, never repaired.
function dgShortStr(v) { return typeof v === 'string' && v.length >= 1 && v.length <= 60 ? v : ''; }
function dgFinite(v) { return typeof v === 'number' && isFinite(v); }
function dgExtra(it, row) {
  var m = it.metric;
  if (m && typeof m === 'object' && !Array.isArray(m) && dgShortStr(m.name) && dgFinite(m.value)) {
    row.metric = { name: m.name, value: m.value };
    if (dgShortStr(m.unit)) row.metric.unit = m.unit;
    if (dgFinite(m.limit)) row.metric.limit = m.limit;
  }
  if (dgFinite(it.cost_usd) && it.cost_usd >= 0 && it.cost_usd < 1e9) row.cost = '$' + it.cost_usd.toFixed(2);
  if (dgShortStr(it.agent)) row.agent = it.agent;
}
function dgExtraText(it) {
  var parts = [];
  if (it.metric) parts.push(it.metric.name + ': ' + it.metric.value + (it.metric.unit ? ' ' + it.metric.unit : '') + (it.metric.limit !== undefined ? ' (limit ' + it.metric.limit + ')' : ''));
  if (it.cost) parts.push(it.cost);
  return parts.join(' · ');
}
// the digests of a thread: parts merged by digest_id (the first copy of a part wins), items in part order as ranked by
// the sender; an item with a bad or repeated id is skipped and counted
function dgCollect(list) {
  var by = Object.create(null);          // ids are the sender's text: no prototype keys
  list.forEach(function (e) {
    if (e.dir === 'out') return;
    fenceSplit(e.text).forEach(function (seg) {
      var p = dgPart(seg);
      if (!p) return;
      var d = by[p.id] || (by[p.id] = { id: p.id, parts: {}, n: 1 });
      d.n = Math.max(d.n, p.parts);
      if (!d.parts[p.part]) d.parts[p.part] = p;
    });
  });
  Object.keys(by).forEach(function (k) {
    var d = by[k], seen = Object.create(null), num = function (v) { return Number.isInteger(v) && v >= 0 ? v : '?'; };
    d.got = Object.keys(d.parts).map(Number).sort(function (a, b) { return a - b; });
    d.night = d.parts[d.got[0]].night; d.source = d.parts[d.got[0]].source; d.items = []; d.skipped = 0;
    d.got.forEach(function (n) {
      d.parts[n].items.forEach(function (it) {
        if (!it || typeof it !== 'object' || typeof it.id !== 'string' || !DG_ITEM_RE.test(it.id) || seen[it.id]) { d.skipped++; return; }
        seen[it.id] = true;
        var t = dgStr(it.title, 1000);
        var row = { id: it.id, title: t.length > 200 ? t.slice(0, 199) + '…' : t, type: dgStr(it.type, 60), severity: dgStr(it.severity, 60), count: num(it.count), sessions: num(it.sessions) };
        dgExtra(it, row);
        d.items.push(row);
      });
    });
  });
  return by;
}
// the behavior-select/v1 of one of our own messages, or null
function dgSelOf(e) {
  var hit = null;
  fenceSplit(e.text).forEach(function (seg) { var j = seg.info === 'behavior-select/v1' ? dgJson(seg.code) : null; if (j && typeof j.digest_id === 'string' && Array.isArray(j.selected)) hit = j; });
  return hit;
}
function dgGroups(items, by) {
  if (by !== 'type' && by !== 'severity') return [{ name: null, items: items }];
  var keys = [], m = Object.create(null);
  items.forEach(function (it) { var k = it[by]; if (!m[k]) { m[k] = []; keys.push(k); } m[k].push(it); });
  if (by === 'severity') keys.sort(function (a, b) { var x = DG_SEV.indexOf(a), y = DG_SEV.indexOf(b); return (x < 0 ? 3 : x) - (y < 0 ? 3 : y); });     // stable: unknown ones keep their order
  return keys.map(function (k) { return { name: k, items: m[k] }; });
}
function plural(n, one) { return n + ' ' + one + (n === 1 ? '' : 's'); }
function dgRowHtml(d, it, on) {
  var sev = DG_SEV.indexOf(it.severity) >= 0 ? it.severity : 'unknown';
  return '<button class="dgrow' + (on ? ' on' : '') + '" type="button" role="checkbox" aria-checked="' + on + '" data-dgitem="' + escapeHtml(d.id + '|' + it.id) + '"><span class="dgbox">' + (on ? '&#10003;' : '') + '</span>' +
    '<span class="dgmain"><span class="dgt">' + escapeHtml(it.title) + '</span>' + (dgExtraText(it) ? '<span class="dgx">' + escapeHtml(dgExtraText(it)) + '</span>' : '') +
    '<span class="dgm"><span class="dgb">' + escapeHtml(it.type) + '</span><span class="dgb sev-' + sev + '">' + escapeHtml(it.severity) + '</span>' + (it.agent ? '<span class="dgb dgagent">' + escapeHtml(it.agent) + '</span>' : '') +
    '<span>&times;' + escapeHtml(it.count) + ' &middot; ' + escapeHtml(it.sessions) + (it.sessions === 1 ? ' session' : ' sessions') + '</span></span></span></button>';
}
function dgCardHtml(d, sentN) {
  var st = dgSt(d.id), key = escapeHtml(d.id), picked = d.items.filter(function (it) { return st.sel[it.id]; }).length;
  var sub = [d.source ? escapeHtml(d.source) : '', escapeHtml(plural(d.items.length, 'item'))];
  if (d.got.length < d.n) sub.push(escapeHtml(d.got.length === 1 ? 'part ' + d.got[0] + '/' + d.n + ' received' : 'parts ' + d.got.join(', ') + ' of ' + d.n + ' received'));
  var html = '<div class="dgcard"><div class="dghead">Behavior digest' + (d.night ? ' &middot; ' + escapeHtml(d.night) : '') + '</div><div class="dgsub">' + sub.filter(Boolean).join(' &middot; ') + '</div>';
  if (d.skipped) html += '<div class="dgsub">' + escapeHtml(plural(d.skipped, 'item')) + ' skipped</div>';
  html += '<div class="dgtools"><button type="button" data-dgall="' + key + '">Select all</button><button type="button" data-dgnone="' + key + '">None</button><span class="dglbl">Group:</span>' +
    ['none', 'type', 'severity'].map(function (g) { return '<button type="button"' + (st.group === g ? ' class="on"' : '') + ' aria-pressed="' + (st.group === g) + '" data-dggroup="' + key + '|' + g + '">' + g + '</button>'; }).join('') + '</div>';
  dgGroups(d.items, st.group).forEach(function (g) {
    if (g.name !== null) html += '<div class="dggrp">' + escapeHtml(g.name || '(none)') + ' (' + g.items.length + ')</div>';
    html += g.items.map(function (it) { return dgRowHtml(d, it, !!st.sel[it.id]); }).join('');
  });
  var off = !picked || st.busy ? ' disabled' : '';
  html += '<textarea class="dgnote" data-dgnote="' + key + '" maxlength="' + DG_NOTE_MAX + '" placeholder="Note (optional)">' + escapeHtml(st.note) + '</textarea>';
  html += '<div class="dgact"><button class="startbtn" type="button" data-dgsend="' + key + '"' + off + '>' + (st.busy === 'send' ? 'Saving...' : 'Save') + '</button>' +
    (isRemote() ? '<button class="startbtn alt" type="button" data-dgreview="' + key + '"' + off + '>' + (st.busy === 'review' ? 'Starting...' : 'Save + review on PC') + '</button>' : '') + '</div>';
  html += '<div class="dgsub dghint">Save only stores the selection (the poller collects it on its next poll, every 5 min). Save + review on PC starts a review now.</div>';
  if (!isRemote()) html += '<div class="dgsub">Save + review on PC is on the passkey address of the hub only.</div>';
  var sent = st.sent !== null ? st.sent : sentN;
  if (sent !== undefined && sent !== null) html += '<div class="dgmsg">Selection saved — the poller collects it within 5 min (' + escapeHtml(sent) + ' selected)</div>';
  if (st.msg) html += '<div class="dgmsg' + (st.bad ? ' bad' : '') + '">' + escapeHtml(st.msg) + '</div>';
  return html + '</div>';
}
// an incoming message with a digest block -> { body (the rest, as Markdown), cards }, or null (rendered as before)
function dgEntryHtml(e, digests, sentBy) {
  var body = '', cards = '', any = false;
  fenceSplit(e.text).forEach(function (seg) {
    var p = seg.info !== undefined ? dgPart(seg) : null;
    if (!p) { body += mdHtml(seg.info !== undefined ? seg.raw : seg.text); return; }
    any = true;
    var d = digests[p.id];
    if (!d.drawn) { d.drawn = true; cards += dgCardHtml(d, sentBy[d.id]); }      // at the first shown message that carries it
    else body += '<div class="md-p">' + escapeHtml('Behavior digest ' + p.id + ', part ' + p.part + '/' + p.parts + ': merged into its card') + '</div>';
  });
  return any ? { body: body, cards: cards } : null;
}
function dgPicked(d) { var st = dgSt(d.id); return d.items.filter(function (it) { return st.sel[it.id]; }).map(function (it) { return it.id; }); }
function dgText(d) { return 'Behavior review selection\n' + FENCE + 'behavior-select/v1\n' + JSON.stringify({ digest_id: d.id, selected: dgPicked(d), note: dgSt(d.id).note || '' }) + '\n' + FENCE; }
// Save: the selection to the digest's sender as an ordinary chat message. review: then /behavior-review on the PC
// through the New session route (fresh passkey: controlCall's step-up)
function dgSend(id, review) {
  var d = dgLast[id], st = dgSt(id), to = peer;
  if (!d || st.busy || !to) return;
  var picked = dgPicked(d), prompt = '/behavior-review ' + d.id + ' ' + picked.join(' ');
  if (!picked.length) return;
  if (review && prompt.length > 8000) { st.msg = 'Too many items for one review command: select fewer.'; st.bad = true; renderPeer(true); return; }
  st.busy = review ? 'review' : 'send'; st.msg = ''; st.bad = false;
  renderPeer(true);
  authed('POST', '/v1/send', { to: to, text: dgText(d), from_session: SESSION }).then(function (r) {
    if (r.status !== 200) { st.busy = ''; st.msg = 'Not sent: ' + (r.status === -1 ? fatal : r.body && r.body.message ? r.body.message : r.status === 0 ? 'no connection' : 'error ' + r.status); st.bad = true; return; }
    st.sent = picked.length;
    if (!review) { st.busy = ''; st.sel = Object.create(null); return; }      // done: both buttons stay off until the owner selects again (no duplicate select on a double tap)
    return controlCall('POST', '/v1/agentd/start', { node: DIGEST_REVIEW.node, dir: DIGEST_REVIEW.dir, model: DIGEST_REVIEW.model, mode: 'headless', prompt: prompt }).then(function (s) {
      st.busy = '';
      if (s.status === 200) { st.sel = Object.create(null); st.msg = 'Review started on ' + DIGEST_REVIEW.node + ': session ' + (s.body.id || '?'); return; }
      st.bad = true;
      st.msg = 'Sent, but the review did not start: ' + (s.hinted ? 'confirm with your passkey again.' : s.body && s.body.message ? s.body.message : 'error ' + s.status);
    });
  }).then(function () { if (peer === to) { renderPeer(true); lastSig = ''; tick(); } });
}

// The send hit 409 ambiguous (several live sessions share the name): the owner picks one. Everything from the hub / a peer is escaped.
function pickHtml() {
  var name = pick.to.split('/')[1] || pick.to;
  return '<div class="banner">Several sessions are named ' + escapeHtml(name) + '. Which one should get this message?</div>' +
    pick.cands.map(function (c, i) {
      return '<button class="row" type="button" data-pick="' + escapeHtml(c.conversation_id) + '"><span class="rowmain"><div class="name">' + labelHtml(c.display_name || name, i + 1) + '</div>' +
        '<div class="sub">' + escapeHtml(c.cwd || '') + (c.started_at ? ' &middot; started ' + escapeHtml(clock(c.started_at)) : '') + '</div></span></button>';
    }).join('') + '<button class="row" type="button" data-pick-cancel="1"><span class="rowmain"><div class="name">Cancel</div><div class="sub">keep the text, send nothing</div></span></button>';
}
function pickEntry() { return pick ? outbox.filter(function (x) { return x.id === pick.id; })[0] : null; }
function pickChoose(cid) {
  var e = pickEntry();
  if (!e || !pick.cands.some(function (c) { return c.conversation_id === cid; })) return;
  var to = e.to.split('/')[0] + '/@' + cid;
  if (peer === e.to && input.value.trim()) { draftPut(peer, ''); draftPut(to, [draftGet(to), input.value].filter(Boolean).join('\n')); input.value = ''; }
  pick = null;
  e.to = to; e.hold = false; e.err = ''; e.attempts = 0; e.state = 'sending';
  outSave(e);
  location.hash = '#/peer/' + encodeURIComponent(to);      // the open thread moves to the chosen conversation
  outFlush();
}
function pickCancel() {
  var e = pickEntry();
  pick = null;
  if (e) {
    outbox.splice(outbox.indexOf(e), 1);
    outDrop(e.id);
    input.value = input.value.trim() ? e.text + '\n' + input.value : e.text;
    e.files.forEach(function (f) { staged.push({ cid: ++stageSeq, name: f.name, size: f.size || 0, state: 'ok', blob: f.blob || '', data: f.data || null, err: '' }); });
    renderStaged();
  }
  outRender();
}
// the picked thread was left: the text is not lost, the entry waits as a failed one ("tap to retry" asks again)
function pickLeave() {
  var e = pickEntry();
  pick = null;
  if (e) { e.hold = false; outFail(e, 'several sessions share this name: open the one you want and send again', true); }
}

// the sideways position of tables and code blocks survives a redraw (the feed is rebuilt on every live event)
function wideKey(el) { var t = el.textContent; return t.length + '|' + t.slice(0, 60); }
function wideSave() {
  var m = Object.create(null), n = 0;
  Array.prototype.forEach.call(view.querySelectorAll ? view.querySelectorAll('.md-tblw,.md-pre') : [], function (el) { if (el.scrollLeft > 0) { m[wideKey(el)] = el.scrollLeft; n++; } });
  return n ? m : null;
}
function wideRestore(m) {
  if (m) Array.prototype.forEach.call(view.querySelectorAll('.md-tblw,.md-pre'), function (el) { var x = m[wideKey(el)]; if (x) el.scrollLeft = x; });
}
function renderThread(force) {
  if (pick && pick.to === peer) { feedDirty = false; view.innerHTML = pickHtml(); jumpUpdate(); peerTitle(); return; }
  if (!force && viewTyping()) { feedDirty = true; return; }
  feedDirty = false;
  var lim = limitNow();
  var byId = {};
  entries.forEach(function (e) { byId[e.id] = e; });
  var digests = dgCollect(entries), sentBy = Object.create(null);
  entries.forEach(function (e) { var s = e.dir === 'out' ? dgSelOf(e) : null; if (s) sentBy[s.digest_id] = s.selected.length; });
  dgLast = digests;
  if (Object.keys(digests).length) pollerSeen[peer] = true;
  var items = [];
  entries.forEach(function (e) { items.push({ t: e.at, e: e }); });
  activity.forEach(function (ev) { items.push({ t: ev.t, ev: ev }); });
  items.sort(function (a, b) { return a.t - b.t; });
  var hidden = items.length > viewMax;
  if (hidden) items = items.slice(items.length - viewMax);
  var lowSeq = gapLow();
  var moreOld = hidden || gapOpen(lowSeq);
  var offl = offlineShown ? (cacheThreadAt(peer) || offlineAt) : 0;
  var html = (offl ? '<div class="banner offl">offline &middot; last updated ' + escapeHtml(clock(offl)) + '</div>' : '') + resumeBannerHtml() + agentsBar() + '<div class="msgs">' + (moreOld ? '<button class="loadold" type="button" data-loadold="1">' + (olderBusy ? 'Loading...' : 'Load older messages') + '</button>' : '');
  var parts = [];
  var pend = outShown(entries);
  var lined = false;
  items.forEach(function (it) {
    if (it.ev) {
      if (!lined && fresh.mark && it.ev.seq > fresh.mark && (fresh.to < 0 || it.ev.seq <= fresh.to)) { lined = true; parts.push({ html: '<div class="sincemark">new since your last visit</div>' }); }
      parts.push({ ev: it.ev }); return;
    }
    var html = '';
    var e = it.e;
    var out = e.dir === 'out';
    var q = e.reply_to && byId[e.reply_to] ? '<span class="quote">' + escapeHtml(short(byId[e.reply_to].text, 80)) + '</span>' : '';
    var files = !e.atts && e.files ? '\n[' + e.files + ' file(s) not shown]' : '';
    var dge = out ? null : dgEntryHtml(e, digests, sentBy), sel = out ? dgSelOf(e) : null;
    var body = sel ? escapeHtml('Selection saved: ' + plural(sel.selected.length, 'item')) + escapeHtml(files) : out ? todoAnswerHtml((e.text || '') + files, e.id) || escapeHtml((e.text || '') + files) : (dge ? dge.body : mdHtml(e.text || '')) + (files ? escapeHtml(files) : '');
    var atts = attachmentsHtml(e);
    if (!dge || q || body || atts) html += '<div class="bubble' + (out ? ' out' : ' md') + '">' + q + body + atts + '</div>';
    if (dge) html += dge.cards;
    html += '<div class="meta' + (out ? ' out' : '') + '">' + escapeHtml(clock(e.at)) + (out ? ' &middot; ' + stateLabel(e) : '') + '</div>';
    if (out && lim && e.state !== 'read' && e.state !== 'undelivered' && e.state !== 'expired') html += '<div class="meta out lim">' + escapeHtml(queuedLabel(lim.at)) + '</div>';
    parts.push({ html: html });
  });
  pend.forEach(function (o) { parts.push({ html: outHtml(o) }); });      // not on the hub yet (or the thread does not show it yet): last, they are the newest
  html += actsHtml(parts);
  if (!items.length && !pend.length) html += viewStale ? '<div class="banner">Loading...</div>' : '<div class="banner">No messages yet. Say hello.</div>';
  if (actStatus === 'busy') html += '<div class="working"><i></i><i></i><i></i> working&hellip;</div>';
  html += '</div>';
  html += chatAsksHtml();
  var stick = nearBottom();
  var jfresh = 0;
  if (jumpCtx !== 't|' + peer) jumpIds = Object.create(null);
  entries.forEach(function (e) { if (!jumpIds[e.id]) { jumpIds[e.id] = 1; if (e.dir !== 'out') jfresh++; } });
  jumpCount('t|' + peer, stick, jfresh);
  var typing = askTypingId(), typingSel = typing ? askTypingSel() : null, boxSnap = typing ? null : boxFocusSave();
  var wide = wideSave(), atLine = freshAtLine();
  view.innerHTML = html;
  mmdScan();
  wideRestore(wide);
  if (typing) askRefocus(typing, typingSel);
  else if (boxSnap) boxFocusRestore(boxSnap);
  if (olderAnchor !== null) { view.scrollTop = view.scrollHeight - olderAnchor; olderAnchor = null; }
  else if (stick) view.scrollTop = view.scrollHeight;
  if (!fresh.done && fresh.to >= 0 && lastSig) { fresh.done = true; if (stick) freshShow(false); }      // once, when messages and activity are both in
  else if (atLine) freshShow(true);
  feedStuck = nearBottom() ? view.scrollTop : -1;
  jumpUpdate();
  var p = peerRec(peer);
  title.className = lim ? 'lim' : '';
  title.innerHTML = peerNameHtml(peer) + '<small>' + escapeHtml(peerWhere(peer)) + ' &middot; ' + (p && p.online ? 'online' : isPoller(peer) ? escapeHtml(pollerLabel(p)) + ' &middot; delivered on its next poll' : 'offline, queued') + (lim ? (lim.at ? ' &middot; limit until ' + escapeHtml(clock(lim.at)) : ' &middot; usage limit') : actStatus ? ' &middot; ' + escapeHtml(actStatus) : '') + '</small>';
  stopSync(); repoSync(); exportSync(); nameSync(); mcfgSync(); sendLabel(); loadPend();
}

// ---- subagents and background tasks ----

// ---- the running indicator: jumping dots (agents, consult panel) ----

// the home list is redrawn and the dock line rewritten on each change: the delay keeps every dot in step with the clock,
// so a rewrite does not restart the jump (set through the CSSOM, the CSP forbids style attributes)
function hopSync(el) { if (el.style && el.style.setProperty) el.style.setProperty('--jt', '-' + (Date.now() % 1200) + 'ms'); }
// the hub is unreachable: the numbers are the last known ones, so their dots stand still
function stillDots() { view.className = dockInd.className = offlineShown ? 'still' : ''; }
function hopDots(n, fin) {
  var h = '';
  for (var i = 0; i < n; i++) h += i < fin ? '<i class="fin"></i>' : '<i></i>';
  return '<span class="dots" aria-hidden="true">' + h + '</span>';
}
// home chip ('chip ', number only) and dock line ('', with the word); '' when nothing runs
function agentsInd(n, cls, word) {
  n = Math.floor(Number(n)) || 0;
  if (n < 1) return '';
  var many = n === 1 ? ' agent' : ' agents';
  return '<span class="' + cls + 'ind ag" role="img" aria-label="' + n + many + ' running">' + hopDots(Math.min(n, 5), 0) + '<span>' + n + (word ? many : '') + '</span></span>';
}
function panelInd(p, cls) {
  var total = p ? Math.min(Math.floor(Number(p.total)) || 0, 20) : 0;
  if (total < 1) return '';
  var done = Math.max(0, Math.min(Math.floor(Number(p.done)) || 0, total));
  // at most 12 dots; above that the filled share is rounded down, so all are filled only when all engines are done
  var fin = total > 12 ? Math.floor(done * 12 / total) : done;
  return '<span class="' + cls + 'ind pn" role="img" aria-label="panel ' + done + ' of ' + total + '"><span>Panel</span>' + hopDots(Math.min(total, 12), fin) + '<span>' + done + '/' + total + '</span></span>';
}
function agentsBar() {
  if (!agents.length) return '';
  var run = agents.filter(function (a) { return a.status === 'running'; }).length;
  return '<button class="agentsbar" type="button" data-agents="1">' + (run ? '<b>' + run + (run === 1 ? ' agent' : ' agents') + ' running</b> &middot; ' : '') + agents.length + ' recent &#8250;</button>';
}
function dur(ms) {
  var s = Math.max(0, Math.round((ms || 0) / 1000));
  if (s < 60) return s + ' s';
  var m = Math.floor(s / 60);
  return m < 60 ? m + ' min' : Math.floor(m / 60) + ' h ' + (m % 60) + ' min';
}
// One label per agent, everywhere: its type, else its name, else 'agent'. The description (a.text) is never shown.
function agentTitle(a) { return a.atype || a.name || 'agent'; }
function agentCard(a) {
  return '<button class="row acard" type="button" data-agent="' + escapeHtml(a.aid) + '">' +
    '<div class="name">' + escapeHtml(agentTitle(a)) + '<span class="chip st-' + escapeHtml(a.status) + '">' + escapeHtml(a.status) + '</span></div>' +
    '<div class="sub">started ' + escapeHtml(clock(a.t0)) + ' &middot; ' + escapeHtml(dur(a.duration_ms)) + (a.status === 'running' ? '' : ' total') + '</div>' +
    (a.last_line ? '<div class="sub mono">' + escapeHtml(a.last_line) + '</div>' : '') + '</button>';
}
function peerTitle(extra) {
  var p = peerRec(peer);
  title.innerHTML = peerNameHtml(peer) + '<small>' + escapeHtml(extra || (peerWhere(peer) + (p && p.online ? ' · online' : ' · ' + (isPoller(peer) ? pollerLabel(p) : 'offline')))) + '</small>';
}
// The agents as a tree (a.parent = aid of the agent that launched it; no parent, or one that is not in the list = top
// level). One line per agent (label, status, elapsed), a grey last-action line only while it runs. Finished agents are folded
// into a "done (N)" row per level (tap = open; the rows are in the page, hidden, while it is closed); a finished agent that
// still has a running descendant stays visible as the path to it. Indent 14 px per level, from level 6 on no deeper.
var AGENT_MAX_DEPTH = 6;
function agentRow(a) {
  var run = a.status === 'running';
  return '<button class="row acard arow" type="button" data-agent="' + escapeHtml(a.aid) + '">' +
    '<div class="name">' + escapeHtml(agentTitle(a)) + '</div><span class="chip st-' + escapeHtml(a.status) + '">' + escapeHtml(a.status) + '</span>' +
    '<span class="sub el">started ' + escapeHtml(clock(a.t0)) + ' &middot; ' + escapeHtml(dur(a.duration_ms)) + (run ? '' : ' total') + '</span>' +
    (run && a.last_line ? '<div class="sub mono">' + escapeHtml(a.last_line) + '</div>' : '') + '</button>';
}
function agentTree(list) {
  var byAid = {}, kids = {}, roots = [], seen = {}, liveC = {};
  list.forEach(function (a) { byAid[a.aid] = a; });
  list.forEach(function (a) {
    var p = a.parent && a.parent !== a.aid && byAid[a.parent] ? a.parent : '';
    if (p) (kids[p] = kids[p] || []).push(a); else roots.push(a);
  });
  function live(a) {
    if (liveC[a.aid] !== undefined) return liveC[a.aid];
    liveC[a.aid] = false;
    var r = a.status === 'running';
    (kids[a.aid] || []).forEach(function (c) { if (live(c)) r = true; });
    return (liveC[a.aid] = r);
  }
  function size(a, vis) {
    if (vis[a.aid]) return 0;
    vis[a.aid] = true;
    var n = 1;
    (kids[a.aid] || []).forEach(function (c) { n += size(c, vis); });
    return n;
  }
  // -> { shown, done } html of one level; all: no folding (inside an opened "done" row)
  function level(items, depth, key, all) {
    var shown = '', rest = [];
    items.forEach(function (a) { if (!seen[a.aid]) { if (all || live(a)) shown += node(a, depth, all); else rest.push(a); } });
    var done = '';
    if (rest.length) {
      var vis = {}, n = 0, gk = 'adone:' + key, open = !!openGroups[gk];
      rest.forEach(function (a) { n += size(a, vis); });
      done = '<button class="adone" type="button" data-grp="' + escapeHtml(gk) + '">' + (open ? '&#9662; ' : '&#9656; ') + 'done (' + n + ')</button>' +
        '<div class="adonebody"' + (open ? '' : ' hidden') + '>' + rest.map(function (a) { return seen[a.aid] ? '' : node(a, depth, true); }).join('') + '</div>';
    }
    return { shown: shown, done: done };
  }
  function node(a, depth, all) {
    seen[a.aid] = true;
    var html = agentRow(a), ks = (kids[a.aid] || []).filter(function (c) { return !seen[c.aid]; });
    if (ks.length) {
      var l = level(ks, depth + 1, a.aid, all);
      var inner = l.shown + l.done;
      html += depth + 1 < AGENT_MAX_DEPTH ? '<div class="atree">' + inner + '</div>' : inner;
    }
    return html;
  }
  var top = level(roots, 0, '', false);
  list.forEach(function (a) { if (!seen[a.aid]) top.shown += node(a, 0, false); });      // only a parent cycle leaves any
  return top;
}
function renderAgents() {
  var html = '';
  if (!agents.length) html = viewStale ? '<div class="banner">Loading...</div>' : '<div class="banner">No subagents or background tasks seen for this session.</div>';
  else {
    var run = agents.filter(function (a) { return a.status === 'running'; }).length;
    var t = agentTree(agents);
    if (run) html += '<h2>Running (' + run + ')</h2>';
    html += t.shown;
    if (t.done) html += '<h2>Recent</h2>' + t.done;
  }
  view.innerHTML = html;
  peerTitle('agents');
}
function renderAgentFeed() {
  var a = agents.filter(function (x) { return x.aid === agentId; })[0];
  var html = a ? '<div class="msgs">' + agentCard(a).replace('<button class="row acard"', '<div class="row acard"').replace('</button>', '</div>') : '<div class="msgs">';
  if (a && !a.sub) html += '<div class="banner">No transcript is available for this one (only its status is known).</div>';
  else if (!agentFeed.length) html += viewStale ? '<div class="banner">Loading...</div>' : '<div class="banner">No activity yet.</div>';
  html += actsHtml(agentFeed.map(function (ev) { return { ev: ev }; }));
  if (a && a.status === 'running') html += '<div class="working"><i></i><i></i><i></i> working&hellip;</div>';
  html += '</div>';
  var stick = nearBottom();
  var jfresh = agentFeed.filter(function (ev) { return ev.seq > jumpSeq; }).length;
  jumpSeq = agentSeq;
  jumpCount('a|' + peer + '|' + agentId, stick, jfresh);
  view.innerHTML = html;
  mmdScan();
  if (stick) view.scrollTop = view.scrollHeight;
  jumpUpdate();
  peerTitle(a ? agentTitle(a) : 'agent');
}
// The running subagents as a small tree above the composer (it does not scroll with the feed): one row per running agent,
// children indented under their nearest running ancestor with a branch glyph, parents by start time, depth first. A row is
// "<dot in the agent's hue> name-or-type description"; a tap opens that agent's feed. More than TREE_ROWS rows: the top-level
// rows only and a "+N" row that opens the agents list. Hidden when nothing runs.
var treeEl = $('agentchips');
var TREE_ROWS = 5, TREE_DEPTH = 4;
function agentHue(id) { var h = 5381, s = String(id); for (var i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0; return h % 6; }
function treeLabel(a) { return a.name || a.atype || 'agent'; }      // not agentTitle (type first): the agents list keeps that
// all agents -> [{ a, d }] of the running ones in display order; a parent cycle cannot loop
function treeRows(all) {
  var byAid = {}, runIds = {};
  all.forEach(function (a) { byAid[a.aid] = a; });
  var run = all.map(function (a, i) { return { a: a, i: i }; }).filter(function (x) { return x.a.status === 'running'; })
    .sort(function (x, y) { return (x.a.t0 || 0) - (y.a.t0 || 0) || x.i - y.i; }).map(function (x) { return x.a; });
  run.forEach(function (a) { runIds[a.aid] = true; });
  function up(a) {      // the nearest running ancestor, through finished ones; '' = none / unknown
    var seen = {}, p = a.parent;
    seen[a.aid] = true;
    while (p && !seen[p]) { if (runIds[p]) return p; seen[p] = true; if (!byAid[p]) return ''; p = byAid[p].parent; }
    return '';
  }
  var kids = {}, roots = [], out = [], done = {};
  run.forEach(function (a) { var p = up(a); if (p) (kids[p] = kids[p] || []).push(a); else roots.push(a); });
  function add(a, d) {
    if (done[a.aid]) return;
    done[a.aid] = true; out.push({ a: a, d: d });
    (kids[a.aid] || []).forEach(function (c) { add(c, d + 1); });
  }
  roots.forEach(function (a) { add(a, 0); });
  run.forEach(function (a) { add(a, 0); });      // only a parent cycle leaves any
  return out;
}
function treeRowHtml(r) {
  var a = r.a, label = treeLabel(a), desc = typeof a.text === 'string' ? a.text.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
  return '<button class="atr k' + agentHue(a.aid) + ' d' + Math.min(r.d, TREE_DEPTH) + '" type="button" data-agent="' + escapeHtml(a.aid) + '" title="' + escapeHtml(label + (desc ? ' \u2014 ' + desc : '')) + '">' +
    (r.d ? '<span class="abr">\u2514</span>' : '') + '<i></i><b>' + escapeHtml(label) + '</b>' + (desc ? '<span class="adesc">' + escapeHtml(desc) + '</span>' : '') + '</button>';
}
function renderTree(force) {
  if (!force && inputFocused() && (dockEl.hidden || !dockBody.hidden)) { dockLock(); dockDirty = true; return; }
  var rows = peer && screen === 'feed' ? treeRows(agents) : [];
  if (!rows.length) { treeEl.hidden = true; treeEl.innerHTML = ''; return; }
  var shown = rows.length > TREE_ROWS ? rows.filter(function (r) { return !r.d; }).slice(0, TREE_ROWS) : rows;
  treeEl.innerHTML = shown.map(treeRowHtml).join('') + (shown.length < rows.length ? '<button class="atr more" type="button" data-agents="1">+' + (rows.length - shown.length) + '</button>' : '');
  treeEl.hidden = false;
}
// The context meter between the tree and the input: the main transcript's latest usage (an activity event { k: 'ctx', tokens },
// kept apart from the feed), on a fixed 0-300K line with a tick at 200K; past 300K the line is full and the number is the real one.
// Hidden while unknown.
var ctxEl = $('ctxmeter'), ctxFill = $('ctxfill'), ctxTxt = $('ctxtxt'), ctxTick = $('ctxtick');
var CTX_MAX = 300000, CTX_TICK = 200000, ctxTokens = 0;
ctxTick.style.left = (CTX_TICK / CTX_MAX * 100).toFixed(1) + '%';
function renderCtx(force) {
  var want = !!(peer && screen === 'feed' && ctxTokens > 0);
  if (!force && inputFocused() && ctxEl.hidden !== !want) { dockDirty = true; return; }
  if (!want) { ctxEl.hidden = true; return; }
  ctxEl.hidden = false;
  ctxEl.className = ctxTokens > CTX_MAX ? 'bad' : ctxTokens > CTX_TICK ? 'warn' : '';
  ctxFill.style.width = Math.min(100, ctxTokens / CTX_MAX * 100).toFixed(1) + '%';
  ctxTxt.textContent = Math.max(1, Math.round(ctxTokens / 1000)) + 'K';
}
// The session's task list as a compact strip above the composer, beside the agent tree: the own list first, then one
// division per other active session of the project. View only. Every string from the hub is escaped; the fold controls
// (panel, own/other division) only redraw this element. Hidden when the peer has no list.
var tasksEl = $('taskchips');
var TASK_GLYPH = { todo: '○', doing: '▸', blocked: '■' };
function taskStatus(s) { s = String(s == null ? '' : s); return s === 'doing' || s === 'blocked' || s === 'done' || s === 'cancelled' ? s : 'todo'; }
function taskNum(n) { n = Number(n); return isFinite(n) && n > 0 ? Math.floor(n) : 0; }
function taskCounts(c) { c = c || {}; return taskNum(c.open) + '/' + taskNum(c.total); }
// "step n/N": N items, n = resolved (done + cancelled) + 1 while an item is doing, else the resolved count
function taskStep(v) {
  var c = (v && v.counts) || {}, total = taskNum(c.total), resolved = Math.max(0, total - taskNum(c.open));
  var doing = (Array.isArray(v && v.items) ? v.items : []).some(function (it) { return it && taskStatus(it.status) === 'doing'; });
  return 'step ' + Math.min(total, resolved + (doing ? 1 : 0)) + '/' + total;
}
function taskStaleMin(v) { var at = Number(v.touched_at) || Number(v.updated_at) || 0; return at ? Math.max(1, Math.round((Date.now() - at) / 60000)) : 0; }
function taskKey(v, i) { return String(v && v.key != null ? v.key : (v && v.session ? v.session : '') + '|' + (v && v.project ? v.project : '') + '|' + i); }
function taskFoldOpen(key) { return key === 'panel' || key === 'own' ? taskFold[key] !== false : taskFold[key] === true; }
function taskFoldToggle(key) { taskFold[key] = !taskFoldOpen(key); }
// items in their order column (ties keep the hub's order)
function taskItems(v) {
  return (Array.isArray(v && v.items) ? v.items : []).map(function (it, i) { return { it: it, i: i }; }).sort(function (a, b) {
    var x = Number(a.it && a.it.order), y = Number(b.it && b.it.order);
    return (isFinite(x) ? x : 0) - (isFinite(y) ? y : 0) || a.i - b.i;
  }).map(function (r) { return r.it || {}; });
}
// one row is one line (CSS ellipsis); a tap wraps that row (class full), remembered over re-renders in taskFull,
// keyed by division key + item index and dropped when the peer changes
var taskFull = Object.create(null), taskFullPeer = null;
function taskFullSync() { if (taskFullPeer !== peer) { taskFull = Object.create(null); taskFullPeer = peer; } }
function taskItemHtml(it, key, i) {
  it = it || {};
  var st = taskStatus(it.status);
  var fk = key == null ? null : key + '|' + i, full = fk != null && taskFull[fk] === true;
  return '<div class="tkitem' + (full ? ' full' : '') + '"' + (fk != null ? ' data-taskitem="' + escapeHtml(fk) + '"' : '') + '>' +
    '<span class="tk ' + st + '" aria-hidden="true">' + TASK_GLYPH[st] + '</span>' +
    '<span class="tktitle">' + escapeHtml(it.title) + '</span>' +
    (it.owner ? '<span class="towner">' + escapeHtml(it.owner) + '</span>' : '') + '</div>';
}
function taskHeadHtml(v, key, opened) {
  var when = v.updated_at ? 'updated ' + ago(v.updated_at) : '', mins = v.stale ? taskStaleMin(v) : 0;
  return '<button class="tkhead" type="button" data-taskhead="' + escapeHtml(key) + '" aria-expanded="' + (opened ? 'true' : 'false') + '">' +
    '<span class="tkchev">' + (opened ? '&#9662;' : '&#9656;') + '</span>' +
    '<span class="tkname">' + escapeHtml(v.session) + '</span>' +
    '<span class="tknum">' + escapeHtml(taskStep(v)) + '</span>' +
    (when ? '<span class="tkago">' + escapeHtml(when) + '</span>' : '') +
    (mins ? '<span class="tkstale">no update for ' + escapeHtml(mins) + ' min</span>' : '') + '</button>';
}
function taskDivisionHtml(v, key, own) {
  var opened = taskFoldOpen(key), open = [];
  // a finished item is gone from the strip; the header keeps the count (step n/N)
  taskItems(v).forEach(function (it, i) {
    var st = taskStatus(it.status);
    if (st !== 'done' && st !== 'cancelled') open.push({ it: it, i: i });
  });
  var h = '<div class="tkdiv' + (v.stale ? ' stale' : '') + '">' + taskHeadHtml(v, key, opened);
  if (v.scope) h += '<div class="tkscope">' + escapeHtml(v.scope) + '</div>';
  if (!opened) {
    if (!own && open.length) h += '<div class="tkbody">' + taskItemHtml(open[0].it, key, open[0].i) + '</div>';      // a closed other: header and its first open item
  } else if (open.length) {
    h += '<div class="tkbody">';
    open.forEach(function (r) { h += taskItemHtml(r.it, key, r.i); });
    h += '</div>';
  }
  return h + '</div>';
}

function tasksHtml(t) {
  taskFullSync();
  if (!t || (!t.own && !(Array.isArray(t.others) && t.others.length))) return '';
  var open = taskFoldOpen('panel');
  var h = '<div class="tkwrap"><div class="tkbar"><button class="tkhead" type="button" data-taskhead="panel" aria-expanded="' + (open ? 'true' : 'false') + '">' +
    '<span class="tkchev">' + (open ? '&#9662;' : '&#9656;') + '</span><span class="tkname">Tasks</span></button></div>';
  if (!open) return h + '</div>';
  if (t.own) h += taskDivisionHtml(t.own, 'own', true);
  (Array.isArray(t.others) ? t.others : []).forEach(function (v, i) { if (v) h += taskDivisionHtml(v, 'o:' + taskKey(v, i), false); });
  return h + '</div>';
}
function renderTasks(force) {
  if (!force && inputFocused() && (dockEl.hidden || !dockBody.hidden)) { dockLock(); dockDirty = true; return; }
  var t = tasks;
  var show = peer && screen === 'feed' && t && (t.own || (Array.isArray(t.others) && t.others.length));
  if (!show) { tasksEl.hidden = true; tasksEl.innerHTML = ''; return; }
  tasksEl.innerHTML = tasksHtml(t);
  tasksEl.hidden = false;
}
tasksEl.addEventListener('click', function (ev) {
  var el = ev.target && ev.target.closest ? ev.target : null;
  var head = el && el.closest('[data-taskhead]');
  if (head) { taskFoldToggle(head.getAttribute('data-taskhead')); renderTasks(true); return; }
  var row = el && el.closest('[data-taskitem]');
  if (row) { var fk = row.getAttribute('data-taskitem'); taskFullSync(); taskFull[fk] = taskFull[fk] !== true; renderTasks(true); }
});
treeEl.addEventListener('click', function (ev) {
  var c = ev.target.closest ? ev.target.closest('[data-agent]') : null;
  if (c && peer) { location.hash = '#/peer/' + encodeURIComponent(peer) + '/agent/' + encodeURIComponent(c.getAttribute('data-agent')); return; }
  if (ev.target.closest && ev.target.closest('[data-agents]') && peer) location.hash = '#/peer/' + encodeURIComponent(peer) + '/agents';
});
// One dock above the input (inside the composer, below the scrolling view): the task lists and the running agents, collapsed
// to a one-line summary by default and expanded on tap. The expanded state is kept per peer in localStorage; memory only
// without storage. Hidden when the peer has neither tasks nor running agents.
var DOCK_KEY = 'agentMeshChat.dock', DOCK_PEERS = 100;
function dockLoad() {
  var o = Object.create(null);
  try {
    var raw = localStorage.getItem(DOCK_KEY), p = raw ? JSON.parse(raw) : null;
    if (p && typeof p === 'object' && !Array.isArray(p)) Object.keys(p).forEach(function (k) { if (p[k]) o[k] = 1; });
  } catch (e) {}
  return o;
}
var dockOpen = dockLoad();
function dockIsOpen(key) { return !!dockOpen[key]; }
function dockSet(key, on) {
  if (on) dockOpen[key] = 1; else delete dockOpen[key];
  var keys = Object.keys(dockOpen);
  while (keys.length > DOCK_PEERS) delete dockOpen[keys.shift()];      // drop the oldest-inserted peer
  try { localStorage.setItem(DOCK_KEY, JSON.stringify(dockOpen)); } catch (e) {}
}
var dockEl = $('dock'), dockBar = $('dockbar'), dockBody = $('dockbody'), dockSum = $('docksum'), dockInd = $('dockind');
var dockIndHtml = '', dockCan = false;      // dockCan: there is a card to open (a panel alone has none)
// While #input has focus, lock the dock's min-height and defer growth / hide / expanded-body redraws until blur so the composer never twitches.
// Only a box the owner tapped or typed in counts: route() focuses #input by script on every thread open, and that
// must not hold the dock back until the next blur.
var dockDirty = false, dockLockH = 0, inputEngaged = false;
function inputFocused() { return inputEngaged && typeof document !== 'undefined' && document.activeElement === input; }
function inputEngage() { if (!inputEngaged) { inputEngaged = true; dockLock(); } }
['pointerdown', 'keydown', 'input'].forEach(function (t) { input.addEventListener(t, inputEngage); });
function dockHeight() {
  if (dockEl.hidden) return 0;
  var h = dockEl.getBoundingClientRect ? dockEl.getBoundingClientRect().height : (dockEl.offsetHeight || 0);
  return h > 0 ? Math.ceil(h) : 0;
}
function dockLock() {
  if (!dockLockH && !dockEl.hidden) {
    dockLockH = dockHeight();
    if (dockLockH > 0) dockEl.style.minHeight = dockLockH + 'px';
  }
}
input.addEventListener('focus', function () {
  if (!inputEngaged) return;
  dockLockH = dockHeight();
  if (dockLockH > 0) dockEl.style.minHeight = dockLockH + 'px';
});
input.addEventListener('blur', function () {
  inputEngaged = false;
  dockLockH = 0;
  dockEl.style.minHeight = '';
  if (dockDirty) {
    dockDirty = false;
    renderTree(true);
    renderCtx(true);
    renderTasks(true);
    renderDock(true);
  }
});
// the first doing item of the own list, else the first blocked one, on one line
function dockLead(own) {
  var items = taskItems(own), lead = null;
  items.forEach(function (it) { if (!lead && taskStatus(it.status) === 'doing') lead = { k: 'doing', t: it.title }; });
  items.forEach(function (it) { if (!lead && taskStatus(it.status) === 'blocked') lead = { k: 'blocked', t: it.title }; });
  if (!lead) return '';
  var s = String(lead.t == null ? '' : lead.t).replace(/\s+/g, ' ').trim();
  return s ? lead.k + ': ' + short(s, 19) : '';
}
// the bar is the toggle header of the expanded card: open, it shows only the step count (the card lists the doing item).
// Running agents and the panel are dots beside this text (#dockind)
function dockSummary(expanded) {
  var parts = [];
  if (tasks) {
    if (tasks.own) { parts.push(taskStep(tasks.own)); var lead = expanded ? '' : dockLead(tasks.own); if (lead) parts.push(lead); }
    else if (Array.isArray(tasks.others) && tasks.others.length) {
      var open = 0, total = 0;
      tasks.others.forEach(function (v) { var c = (v && v.counts) || {}; open += taskNum(c.open); total += taskNum(c.total); });
      parts.push('Tasks ' + open + '/' + total);
    }
  }
  return parts.join(' · ');
}
// only on a change, so that a redraw does not restart the jump
function dockDots(ind) { if (ind !== dockIndHtml) { dockIndHtml = ind; hopSync(dockInd); dockInd.innerHTML = ind; } }
function renderDock(force) {
  var live = !!(peer && screen === 'feed'), rows = live ? treeRows(agents) : [];
  var hasTasks = !!(live && tasks && (tasks.own || (Array.isArray(tasks.others) && tasks.others.length)));
  var can = !!(rows.length || hasTasks);
  var pn = live ? panelInd(actPanel, '') : '';
  // with a task text and a panel on the line the word "agents" gives way, so the step count stays readable
  var ind = agentsInd(rows.length, '', !(hasTasks && pn)) + pn;
  var want = live && (can || ind);
  var open = live && can && dockIsOpen(peer);
  if (!force && inputFocused()) {
    dockLock();
    if ((dockEl.hidden && want) || (!dockEl.hidden && (!want || open || !dockBody.hidden))) {
      dockDirty = true;
      if (!dockEl.hidden) dockDots(ind);      // the box waits for blur, the dots do not: a finished run must not keep jumping
      return;
    }
  }
  dockEl.hidden = !want;
  dockBody.hidden = !open;
  if (dockBar.setAttribute) dockBar.setAttribute('aria-expanded', open ? 'true' : 'false');
  var chev = dockBar.querySelector ? dockBar.querySelector('.dkchev') : null;
  dockCan = can;
  if (chev) chev.textContent = ind && !can ? '' : open ? '▾' : '▸';
  dockSum.textContent = dockEl.hidden ? '' : dockSummary(open);
  dockDots(ind);
  // a panel alone has no card to open
  if (dockBar.setAttribute) dockBar.setAttribute('aria-disabled', ind && !can ? 'true' : 'false');
  // a blocked item stays visible behind a collapsed bar: the summary text names the doing one, the border turns red
  dockBar.className = !dockEl.hidden && tasks && tasks.own && taskItems(tasks.own).some(function (it) { return taskStatus(it.status) === 'blocked'; }) ? 'warn' : '';
  jumpUpdate();
}
dockBar.addEventListener('click', function () {
  if (!peer || dockEl.hidden || !dockCan) return;
  var stick = nearBottom();
  dockSet(peer, !dockIsOpen(peer));
  dockDirty = false;
  dockLockH = 0;
  dockEl.style.minHeight = '';
  renderTree(true);
  renderTasks(true);
  renderDock(true);
  if (inputFocused() && !dockEl.hidden) {
    dockLockH = dockHeight();
    if (dockLockH > 0) dockEl.style.minHeight = dockLockH + 'px';
  }
  if (stick) view.scrollTop = view.scrollHeight;      // a toggle never yanks the thread away from its bottom
  jumpUpdate();
});
// ---- Changes: git status of the session folder and one file's diff, read through the agentd (lib/repoview.js) ----

function repoRec() {
  var r = peerRec(peer);
  return r && r.node && r.cwd ? r : null;
}
function repoNum(n) { n = Number(n); return isFinite(n) && n > 0 ? n : 0; }
function repoErr(r, what) {
  var e = r.body && r.body.error, msg = r.body && r.body.message;
  if (e === 'unknown_dir') return 'This folder is not a known session folder.';
  if (e === 'denied') return 'The machine refuses to show this folder.';
  if (e === 'not_repo') return 'This folder is not a git repository.';
  if (e === 'not_found') return 'That folder no longer exists.';
  if (e === 'outside' || e === 'bad_path' || e === 'not_allowed_path') return 'That path is not available.';
  if (r.status === 503) return 'That machine is offline.';
  if (r.status === 504) return 'The machine did not answer in time.';
  if (r.status === 0) return 'The hub is unreachable.';
  return msg ? String(msg) : 'Could not load ' + what + '.';
}
function repoMsg(text, bad, retry) {
  return '<div class="repomsg' + (bad ? ' bad' : '') + '">' + escapeHtml(text) +
    (retry ? '<br><button class="reporetry" type="button" data-' + retry + '="1">Retry</button>' : '') + '</div>';
}
function repoLoad() {
  var rec = repoRec();
  if (!rec) { renderRepo(); return; }
  var g = ++repo.gen;
  repo.loading = true; repo.err = ''; repo.data = null;
  renderRepo();
  api('GET', '/v1/agentd/repo?node=' + encodeURIComponent(rec.node) + '&dir=' + encodeURIComponent(rec.cwd)).then(function (r) {
    if (g !== repo.gen) return;      // the screen was left for another route
    repo.loading = false;
    if (r.status === 200 && r.body && r.body.ok !== false) repo.data = r.body; else repo.err = repoErr(r, 'changes');
    renderRepo();
  });
}
function repoStatusClass(st) {
  st = String(st || '');
  return st === 'M' || st === 'A' || st === 'D' || st === 'R' || st === 'U' ? st : 'Q';
}
function repoFileRow(f) {
  var p = String(f.path == null ? '' : f.path);
  var i = p.lastIndexOf('/'), base = i >= 0 ? p.slice(i + 1) : p, dir = i >= 0 ? p.slice(0, i + 1) : '';
  var right = f.binary ? 'binary' : f.sensitive ? 'hidden'
    : '<b class="fadd">+' + repoNum(f.add) + '</b> <b class="fdel">-' + repoNum(f.del) + '</b>';
  return '<button class="frow" type="button" data-diffpath="' + escapeHtml(p) + '">' +
    '<span class="fst ' + repoStatusClass(f.status) + '">' + escapeHtml(String(f.status || '?')) + '</span>' +
    '<span class="fmain"><span class="fname">' + escapeHtml(base) + '</span>' + (dir ? '<span class="fdir">' + escapeHtml(dir) + '</span>' : '') + '</span>' +
    '<span class="fnum">' + right + '</span></button>';
}
function renderRepo() {
  peerTitle('Changes');
  if (!repoRec()) { view.innerHTML = repoMsg('This session has no folder to show.'); return; }
  if (repo.err) { view.innerHTML = repoMsg(repo.err, true, 'reporetry'); return; }
  if (repo.data) {
    var d = repo.data;
    if (d.repo === false) { view.innerHTML = repoMsg('This folder is not a git repository.'); return; }
    var files = Array.isArray(d.files) ? d.files : [];
    var html = '<div class="repohead"><span class="repobranch">' + escapeHtml(d.branch || 'no branch') + '</span>' +
      '<span class="repocount">' + files.length + (files.length === 1 ? ' file' : ' files') + '</span>' +
      '<button class="reporefresh" type="button" data-repofiles="1">Files</button>' +
      '<button class="reporefresh" type="button" data-reporefresh="1">Refresh</button></div>';
    if (d.truncated) html += '<div class="reponote">Showing the first ' + files.length + ' files</div>';
    html += files.length ? files.map(repoFileRow).join('') : repoMsg('No changes. The working tree is clean.');
    view.innerHTML = html;
    return;
  }
  if (repo.loading) { view.innerHTML = repoMsg('Loading changes...'); return; }
  repoLoad();
}
function diffBaseName(p) { p = String(p || ''); var i = p.lastIndexOf('/'); return i >= 0 ? p.slice(i + 1) : p; }
function diffClass(line) {
  if (line.indexOf('diff ') === 0 || line.indexOf('index ') === 0 || line.indexOf('---') === 0 || line.indexOf('+++') === 0) return 'dmeta';
  if (line.indexOf('@@') === 0) return 'dhunk';
  if (line.charAt(0) === '+') return 'dadd';
  if (line.charAt(0) === '-') return 'ddel';
  return '';
}
function diffLoad(path) {
  var rec = repoRec();
  if (!rec) return;
  var g = repo.gen, ent = { gen: g, err: '', data: null };
  repo.diffs[path] = ent;
  renderDiff();
  api('GET', '/v1/agentd/repo/diff?node=' + encodeURIComponent(rec.node) + '&dir=' + encodeURIComponent(rec.cwd) + '&path=' + encodeURIComponent(path)).then(function (r) {
    if (repo.gen !== g || repo.diffs[path] !== ent) return;      // left the screen, or a newer load replaced this one
    if (r.status === 200 && r.body && r.body.ok !== false) ent.data = r.body; else ent.err = repoErr(r, 'the diff');
    renderDiff();
  });
}
function renderDiff() {
  peerTitle(diffBaseName(diffPath));
  var path = diffPath || '';
  if (!repoRec()) { view.innerHTML = repoMsg('This session has no folder to show.'); return; }
  var ent = repo.diffs[path];
  if (!ent || (!ent.data && !ent.err && ent.gen !== repo.gen)) { diffLoad(path); return; }
  if (ent.err) { view.innerHTML = repoMsg(ent.err, true, 'diffretry'); return; }
  var d = ent.data;
  if (!d) { view.innerHTML = repoMsg('Loading diff...'); return; }
  if (d.sensitive) { view.innerHTML = repoMsg('This file is hidden because it may hold secrets.'); return; }
  if (d.binary) { view.innerHTML = repoMsg('Binary file, no preview.'); return; }
  var text = String(d.diff == null ? '' : d.diff);
  if (!text) { view.innerHTML = repoMsg('No textual changes.'); return; }
  var lines = text.split('\n');
  var html = d.truncated ? '<div class="reponote">The diff is cut at 200 KB</div>' : '';
  html += '<pre class="diff">' + lines.map(function (line, i) {
    return '<span class="' + diffClass(line) + '">' + escapeHtml(line) + (i < lines.length - 1 ? '\n' : '') + '</span>';
  }).join('') + '</pre>';
  view.innerHTML = html;
}

// ---- Files: a read-only listing of the session folder and one text file, through the agentd (lib/repoview.js) ----

function fsSize(n) {
  n = repoNum(n);
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return Math.round(n / 1024) + ' KB';
  return Math.round(n / (1024 * 1024)) + ' MB';
}
function filesBaseName(dir) {
  dir = String(dir || '');
  if (!dir) return 'Files';
  var i = dir.lastIndexOf('/');
  return i >= 0 ? dir.slice(i + 1) : dir;
}
function fileErr(r) {
  var e = r.body && r.body.error;
  if (e === 'not_found') return 'That file no longer exists.';
  if (e === 'not_text') return 'Binary file, no preview.';
  if (e === 'sensitive' || (r.status === 403 && e === 'denied')) return 'This file is hidden because it may hold secrets.';
  return repoErr(r, 'this file');
}
function fsLoad(dir) {
  var rec = repoRec();
  if (!rec) { renderFiles(); return; }
  var g = repo.gen, ent = { gen: g, err: '', data: null };
  repo.fs[dir] = ent;
  renderFiles();
  api('GET', '/v1/agentd/fs?node=' + encodeURIComponent(rec.node) + '&dir=' + encodeURIComponent(rec.cwd) + (dir ? '&path=' + encodeURIComponent(dir) : '')).then(function (r) {
    if (repo.gen !== g || repo.fs[dir] !== ent) return;      // left the screen, or a newer load replaced this one
    if (r.status === 200 && r.body && r.body.ok !== false) ent.data = r.body; else ent.err = repoErr(r, 'this folder');
    renderFiles();
  });
}
function fsCrumbs(dir) {
  dir = String(dir || '');
  var parts = dir ? dir.split('/').filter(function (s) { return s !== ''; }) : [];
  var html = '<div class="fscrumbs">' + (dir
    ? '<button class="fscrumb" type="button" data-filesdir="">/</button>'
    : '<span class="fscrumb">/</span>');
  var acc = [];
  parts.forEach(function (p, i) {
    acc.push(p);
    var path = acc.join('/');
    html += '<span class="fscrumb">/</span>' + (i < parts.length - 1
      ? '<button class="fscrumb" type="button" data-filesdir="' + escapeHtml(path) + '">' + escapeHtml(p) + '</button>'
      : '<span class="fscrumb">' + escapeHtml(p) + '</span>');
  });
  return html + '</div>';
}
function fsRow(ent, dir) {
  var name = String(ent.name == null ? '' : ent.name);
  var child = dir ? dir + '/' + name : name;
  var icon = '<span class="ficon">' + (ent.type === 'dir' ? '\u25B8' : '\u2022') + '</span>';
  var main = '<span class="fmain"><span class="fname">' + escapeHtml(name) + '</span></span>';
  if (ent.hidden) return '<div class="frow fhidden">' + icon + main + '<span class="fnum">hidden</span></div>';
  if (ent.type === 'dir') return '<button class="frow" type="button" data-filesdir="' + escapeHtml(child) + '">' + icon + main + '</button>';
  return '<button class="frow" type="button" data-filepath="' + escapeHtml(child) + '">' + icon + main +
    '<span class="fnum">' + escapeHtml(fsSize(ent.size)) + '</span></button>';
}
function renderFiles() {
  var dir = filesDir || '';
  peerTitle(filesBaseName(dir));
  if (!repoRec()) { view.innerHTML = repoMsg('This session has no folder to show.'); return; }
  var ent = repo.fs[dir];
  if (!ent || (!ent.data && !ent.err && ent.gen !== repo.gen)) { fsLoad(dir); return; }
  if (ent.err) { view.innerHTML = repoMsg(ent.err, true, 'filesretry'); return; }
  var d = ent.data;
  if (!d) { view.innerHTML = repoMsg('Loading files...'); return; }
  var entries = Array.isArray(d.entries) ? d.entries : [];
  var html = '<div class="repohead"><span class="repobranch">' + escapeHtml(dir ? '/' + dir : '/') + '</span>' +
    '<span class="repocount">' + entries.length + (entries.length === 1 ? ' item' : ' items') + '</span>' +
    '<button class="reporefresh" type="button" data-fileschanges="1">Changes</button>' +
    '<button class="reporefresh" type="button" data-filesrefresh="1">Refresh</button></div>';
  html += fsCrumbs(dir);
  if (d.truncated) html += '<div class="reponote">Showing the first ' + entries.length + ' entries</div>';
  html += entries.length ? entries.map(function (e) { return fsRow(e, dir); }).join('') : repoMsg('This folder is empty');
  view.innerHTML = html;
}
function fileLoad(path) {
  var rec = repoRec();
  if (!rec) { renderFile(); return; }
  var g = repo.gen, ent = { gen: g, err: '', data: null };
  repo.files[path] = ent;
  renderFile();
  api('GET', '/v1/agentd/file?node=' + encodeURIComponent(rec.node) + '&dir=' + encodeURIComponent(rec.cwd) + '&path=' + encodeURIComponent(path)).then(function (r) {
    if (repo.gen !== g || repo.files[path] !== ent) return;      // left the screen, or a newer load replaced this one
    if (r.status === 200 && r.body && r.body.ok !== false) ent.data = r.body; else ent.err = fileErr(r);
    renderFile();
  });
}
function renderFile() {
  var path = filePath || '';
  peerTitle(diffBaseName(path));
  if (!repoRec()) { view.innerHTML = repoMsg('This session has no folder to show.'); return; }
  var ent = repo.files[path];
  if (!ent || (!ent.data && !ent.err && ent.gen !== repo.gen)) { fileLoad(path); return; }
  if (ent.err) { view.innerHTML = repoMsg(ent.err, true, 'fileretry'); return; }
  var d = ent.data;
  if (!d) { view.innerHTML = repoMsg('Loading file...'); return; }
  var text = String(d.text == null ? '' : d.text).replace(/\r\n?/g, '\n');
  var html = '<div class="filehead"><span class="fpath">' + escapeHtml(path) + '</span>' +
    '<span class="fnum">' + escapeHtml(fsSize(d.size)) + '</span></div>';
  if (d.truncated) html += '<div class="reponote">The file is cut at 200 KB</div>';
  if (!text) { view.innerHTML = html + repoMsg('This file is empty'); return; }
  var lines = text.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  var cut = lines.length > 5000;
  if (cut) lines = lines.slice(0, 5000);
  if (cut) html += '<div class="reponote">Showing the first 5000 lines</div>';
  html += '<div class="filewrap"><pre class="fileview">' + lines.map(function (line, i) {
    return '<span class="ln">' + (i + 1) + '</span>' + escapeHtml(line) + (i < lines.length - 1 ? '\n' : '');
  }).join('') + '</pre></div>';
  view.innerHTML = html;
}

function renderPeer(force) {
  if (screen === 'agents') renderAgents();
  else if (screen === 'agent') renderAgentFeed();
  else if (screen === 'changes') renderRepo();
  else if (screen === 'diff') renderDiff();
  else if (screen === 'files') renderFiles();
  else if (screen === 'file') renderFile();
  else renderThread(force);
  renderTree(force);
  renderCtx(force);
  renderTasks(force);
  renderDock(force);
}
function addAgentFeed(list) {
  var changed = false;
  list.forEach(function (ev) { if (ev.seq > agentSeq) { agentFeed.push(ev); agentSeq = ev.seq; changed = true; } });
  if (agentFeed.length > 200) agentFeed = agentFeed.slice(agentFeed.length - 200);
  return changed;
}

// ---- live updates: Server-Sent Events over fetch (EventSource cannot send the token header) ----

// "New since your last visit": the activity seq seen last, kept per thread on this phone (100 threads).
var SEEN_KEY = 'agentMeshChat.seen', seen = {};
try { seen = JSON.parse(localStorage.getItem(SEEN_KEY)) || {}; } catch (e) {}
function seenPut(p) {
  if (!p || !actSeq) return;
  delete seen[p]; seen[p] = actSeq;
  var keys = Object.keys(seen);
  while (keys.length > 100) delete seen[keys.shift()];
  try { localStorage.setItem(SEEN_KEY, JSON.stringify(seen)); } catch (e) {}
}
// the open thread's line: after mark, up to fresh.to = the newest seq of the first load (-1 until then), so what arrives while
// he watches is not "new". top = the scroll position when the thread was opened at the line.
var fresh = { mark: 0, to: -1, done: false, top: -1 };
function freshStart(p) { fresh = { mark: (p && seen[p]) || 0, to: -1, done: false, top: -1 }; }
function freshBound() { if (fresh.to < 0) fresh.to = actSeq; }
function freshAtLine() { return fresh.top >= 0 && Math.abs(view.scrollTop - fresh.top) < 2; }
// put the line at the top: on opening only when more than one screen follows it, later while he has not scrolled
function freshShow(again) {
  var el = view.querySelector && view.querySelector('.sincemark');
  if (!el) return;
  var top = view.scrollTop + el.getBoundingClientRect().top - view.getBoundingClientRect().top;
  if (!again && view.scrollHeight - top <= view.clientHeight) return;
  view.scrollTop = top; fresh.top = view.scrollTop;
}

function addActivity(list) {
  var changed = false;
  list.forEach(function (ev) {
    if (ev.seq <= actSeq) return;
    actSeq = ev.seq;
    if (ev.k === 'ctx') {      // the context meter's value: the newest one wins, it is never a feed row
      var n = Number(ev.tokens);
      if (isFinite(n) && n >= 0) { if (n !== ctxTokens) changed = true; ctxTokens = n; }
    } else { activity.push(ev); changed = true; }
  });
  if (activity.length > 3000) {      // the hub keeps at most 2500 per session
    activity = activity.slice(activity.length - 3000);
    if (fullFrom) fullFrom = Math.max(fullFrom, activity[0].seq);
  }
  return changed;
}

// where "Load older" pages back from: the hub's full_from, else (an old hub) the oldest loaded event
function gapLow() {
  var low = fullFrom;
  if (!fullFrom) activity.forEach(function (ev) { if (!low || ev.seq < low) low = ev.seq; });
  return low;
}
// is there activity older than low to fetch? Below a full_from there is, whatever an earlier "Load older" answered.
function gapOpen(low) { return ringOldest > 0 && low > ringOldest && (fullFrom > 0 || !olderDone); }
// adds the rows not loaded yet (never a ctx one), by seq. actSeq stays: it is where the stream and the poll go on
function mergeRows(list) {
  var have = Object.create(null), n = activity.length;
  activity.forEach(function (ev) { have[ev.seq] = 1; });
  list.forEach(function (ev) { if (ev.k !== 'ctx' && !have[ev.seq]) activity.push(ev); });
  activity.sort(function (a, b) { return a.seq - b.seq; });
  return activity.length > n;
}
// what a first load has below its newest events: older text, and full_from. The higher full_from stays.
function mergeOlder(events, from) {
  var changed = mergeRows(events);
  if (from > fullFrom) { fullFrom = from; changed = true; }
  return changed;
}
// "Load older": show the rows already loaded but hidden by viewMax, then page back through the hub's ring (?before=<seq>).
function loadOlder() {
  if (olderBusy) return;
  var p0 = peer, low = gapLow();
  olderAnchor = view.scrollHeight - view.scrollTop;
  viewMax += 400;
  if (!gapOpen(low)) { renderPeer(); return; }
  olderBusy = true;
  renderPeer();
  authed('GET', '/v1/chat/activity?session=' + SESSION + '&peer=' + encodeURIComponent(p0) + '&before=' + low + '&limit=200').then(function (r) {
    olderBusy = false;
    if (peer !== p0) return;
    if (r.status === 200) {
      mergeRows(r.body.events);
      // low < fullFrom: full_from came while this was on the way, the gap is above what it brought
      if (fullFrom && low >= fullFrom && r.body.events.length) fullFrom = Math.min(fullFrom, r.body.events[0].seq);
      if (!r.body.has_more) olderDone = true;
      if (r.body.oldest_seq) ringOldest = r.body.oldest_seq;
    }
    olderAnchor = view.scrollHeight - view.scrollTop;      // this draw moves rows too: the first one used up the anchor
    renderPeer();
  });
}

function handleFrame(frame) {
  var event = 'message', data = '';
  frame.split('\n').forEach(function (line) {
    if (line.indexOf('event:') === 0) event = line.slice(6).trim();
    else if (line.indexOf('data:') === 0) data += line.slice(5).trim();
  });
  if (!data) return false;
  var d;
  try { d = JSON.parse(data); } catch (e) { return false; }
  if (event === 'activity') return addActivity([d]);
  if (event === 'reset') { activity = []; actSeq = 0; ctxTokens = 0; olderDone = false; viewMax = VIEW_FIRST; fullFrom = 0; return true; }
  if (event === 'older') return d.peer === peer && mergeOlder(d.events, d.full_from);
  if (event === 'status') { freshBound(); var moved = fullFrom > 0 && d.oldest_seq > 0 && d.oldest_seq !== ringOldest; if (d.oldest_seq) ringOldest = d.oldest_seq; var s = d.status || null; var pn = d.panel || null; var ch = moved || s !== actStatus || (d.limit_resets_at || 0) !== limitAt || JSON.stringify(pn) !== JSON.stringify(actPanel); actStatus = s; limitAt = d.limit_resets_at || 0; actPanel = pn; return ch; }
  if (event === 'msg') { again = true; return false; }
  if (event === 'agents') { agents = d.agents || []; return true; }
  return false;
}

function closeStream() {
  clearTimeout(streamTimer);
  if (stream) { var s = stream; stream = null; try { s.abort(); } catch (e) {} }
  streamOk = false;
}

function openStream() {
  closeStream();
  if (!peer || !creds.token || typeof AbortController === 'undefined' || typeof TextDecoder === 'undefined') return;
  var ac = new AbortController(), p = peer;
  stream = ac;
  var headers = authHeaders();
  headers.accept = 'text/event-stream';
  if (actSeq) headers['last-event-id'] = String(actSeq);
  fetch('/v1/chat/stream?session=' + SESSION + '&peer=' + encodeURIComponent(p), { headers: headers, cache: 'no-store', signal: ac.signal }).then(function (res) {
    if (!res.ok || !res.body) { if (res.status === 401 || res.status === 404 || res.status === 409) creds.token = ''; if (res.status === 401 && typeof REMOTE !== 'undefined') res.json().then(function (b) { if (b && b.error === 'login_required') { offlineClear(); location.href = '/chat/login'; } }, function () {}); throw new Error('stream ' + res.status); }
    streamOk = true;
    var reader = res.body.getReader(), dec = new TextDecoder(), buf = '';
    function pump() {
      return reader.read().then(function (r) {
        if (r.done) throw new Error('closed');
        buf += dec.decode(r.value, { stream: true });
        var changed = false, i;
        while ((i = buf.indexOf('\n\n')) >= 0) { if (handleFrame(buf.slice(0, i))) changed = true; buf = buf.slice(i + 2); }
        if (changed && peer === p) renderPeer();
        if (again && !busy) { again = false; lastSig = ''; tick(); }
        return pump();
      });
    }
    return pump();
  }).catch(function () {}).then(function () {
    if (stream !== ac) return;       // closed on purpose
    stream = null; streamOk = false;
    if (peer === p) streamTimer = setTimeout(function () { (creds.token ? Promise.resolve() : register()).then(openStream); }, 2000);
  });
}

function tick() {
  if (ctlView) return refreshCtl();
  if (searchView) return Promise.resolve();      // the search screen is left alone by the poll
  if (todoView) {
    if (todo.form) return Promise.resolve();
    var todoDue = Date.now() - todo.at > 15000;
    return Promise.all([todoDue && loadTodos(), Date.now() - ctl.at > 10000 && refreshCtl(),
      todoDue && loadTodoPeers().then(function (ch) { if (ch && todoView) renderTodo(); })]);
  }
  if (asksView) return tickAsks();
  if (isRemote() && !newScreen) openAsksStream();
  if (newScreen) return Promise.resolve();
  if (inChat() && !asksOk) loadAsks();      // in-chat ask: the poll is the fallback while the ask stream is down
  // the home list's "Needs attention" group needs asks.list: read it when the page has none or the last read is old (a healthy
  // ask stream keeps it current, so the poll steps aside then; its connecting counts frame does the first read)
  if (!peer && !olderView && isRemote() && !asksOk && (!asks.loaded || Date.now() - asks.loadAt > 15000)) loadAsks();
  if ((asks.dirty || feedDirty) && inChat() && !viewTyping()) { feedDirty = false; asks.dirty = false; renderPeer(true); }
  else if (inChat() && lastSig && !viewTyping() && askTimeSig() !== asks.timeSig) { asks.timeSig = askTimeSig(); redrawAsks(); }      // a countdown or age line of an in-chat card changed
  if (busy) { if (Date.now() - busyAt < TICK_MAX) return Promise.resolve(); tickGen++; }
  var tg = tickGen;
  busy = true; busyAt = Date.now();
  var work;
  if (peer) {
    var p0 = peer;
    var calls = [authed('GET', '/v1/chat/thread?session=' + SESSION + '&peer=' + encodeURIComponent(p0)), api('GET', '/v1/peers'), authed('GET', '/v1/chat/sessions?session=' + SESSION)];
    var ai = -1, gi = -1, fi = -1, ti = -1, a0 = agentId, s0 = screen;
    // while the event stream is up it delivers the activity; this is the fallback
    if (!streamOk) ai = calls.push(authed('GET', '/v1/chat/activity?session=' + SESSION + '&peer=' + encodeURIComponent(p0) + '&since=' + actSeq)) - 1;
    // the agents list changes without the stream saying so (duration, last line): poll it while it is on screen
    if (!streamOk || screen !== 'feed') gi = calls.push(authed('GET', '/v1/chat/agents?session=' + SESSION + '&peer=' + encodeURIComponent(p0))) - 1;
    // the task list is not pushed: read it with the same poll, only while the chat is open and the page is visible
    if (s0 === 'feed' && !document.hidden) ti = calls.push(authed('GET', '/v1/chat/tasks?session=' + SESSION + '&peer=' + encodeURIComponent(p0))) - 1;
    if (screen === 'agent' && agentId) fi = calls.push(authed('GET', '/v1/chat/activity?session=' + SESSION + '&peer=' + encodeURIComponent(p0) + '&agent=' + encodeURIComponent(agentId) + '&since=' + agentSeq)) - 1;
    work = Promise.all(calls).then(function (rs) {
      if (tg !== tickGen) return;
      viewStale = false;
      setConn(rs[1].status === 200);
      if (rs[1].status === 200) { peers = rs[1].body.peers; me = rs[1].body.you.node; offlineAt = Date.now(); draftFill(); }      // the list itself is only cached from the home tick: this view never refreshes the threads
      if (rs[2].status === 200) sess = rs[2].body.sessions || {};
      if (peer !== p0) return;
      if (rs[2].status === 200) actPanel = (sess[p0] && sess[p0].panel) || null;      // the stream's status events come sooner
      if (rs[0].status !== 200) {
        var down = rs[0].status === 0 || rs[0].status === -1 || netDown();
        if (!down) return;
        var wasOff = offlineShown;
        offlineShown = true;
        if (!entries.length) {      // cold start: the cached thread stands in; live entries are never replaced
          var ct = cacheThread(p0);
          if (ct) { entries = ct.entries.slice(); renderPeer(); return; }
        }
        if (!wasOff) renderPeer();
        return;
      }
      if (offlineShown) lastSig = '';      // the banner has to go, also when nothing else changed
      offlineShown = false;
      if (ai >= 0 && rs[ai].status === 200) {
        if (rs[ai].body.reset) { activity = []; actSeq = 0; ctxTokens = 0; olderDone = false; viewMax = VIEW_FIRST; fullFrom = 0; }
        if (rs[ai].body.oldest_seq) ringOldest = rs[ai].body.oldest_seq;
        var got = rs[ai].body, had = activity.length ? activity[0].seq : 0;
        addActivity(got.events);
        // a first load: rows addActivity took as seen (the stream was faster) are merged too. Rows that were here and
        // start above this reply's head leave a gap below them.
        if (got.full_from) mergeOlder(got.older.concat(got.events), had > got.head_seq + 1 ? had : got.full_from);
        freshBound();
        actStatus = rs[ai].body.status || null;
        limitAt = rs[ai].body.limit_resets_at || 0;
      }
      if (gi >= 0 && rs[gi].status === 200) agents = rs[gi].body.agents || [];
      if (ti >= 0 && rs[ti].status === 200) tasks = rs[ti].body || null;      // a failure keeps the last view
      if (fi >= 0 && rs[fi].status === 200 && screen === s0 && agentId === a0) {
        if (rs[fi].body.reset) { agentFeed = []; agentSeq = 0; jumpSeq = 0; }
        addAgentFeed(rs[fi].body.events);
      }
      var sig = JSON.stringify(rs[0].body.entries) + JSON.stringify(peers.map(function (p) { return [p.online, p.label_k, p.display_name]; })) + actSeq + '|' + activity.length + '|' + fullFrom + '|' + actStatus + '|' + screen + '|' + agentSeq + '|' + JSON.stringify(agents) + '|' + JSON.stringify(actPanel) + '|' + limitAt + '|' + (sess[p0] ? sess[p0].status + ':' + sess[p0].limit_resets_at : '') + '|' + JSON.stringify(tasks) + '|' + (offlineShown ? 1 : 0);
      if (rs[0].body.moved_to) return followMove(p0, rs[0].body.moved_to);
      entries = rs[0].body.entries;
      cacheWriteThread(p0, entries);
      var oc = outReconcile(entries);
      if (sig !== lastSig || oc) { lastSig = sig; renderPeer(); }
    });
  } else {
    work = Promise.all([authed('GET', '/v1/chat/threads?session=' + SESSION), api('GET', '/v1/peers'), authed('GET', '/v1/chat/sessions?session=' + SESSION), isRemote() && !asksOk ? authed('GET', '/v1/chat/asks/count?session=' + SESSION) : null]).then(function (rs) {
      if (tg !== tickGen) return;
      viewStale = false;
      setConn(rs[1].status === 200);
      if (rs[1].status === 200) { peers = rs[1].body.peers; me = rs[1].body.you.node; draftFill(); }
      if (rs[0].status === 200) { threads = rs[0].body.threads; fatal = ''; (rs[0].body.moved || []).forEach(function (m) { followMove(m.from, m.to); }); }
      else if (rs[1].status === 403) fatal = 'This device is not on the hub allowlist (hub.json nodes). Ask the owner to add it.';
      if (rs[2].status === 200) sess = rs[2].body.sessions || {};
      if (rs[0].status === 200 && rs[1].status === 200) { offlineShown = false; cacheWriteList(); }
      else if (rs[0].status === 0 || rs[0].status === -1 || rs[1].status === 0 || rs[1].status === -1 || netDown()) offlineShown = true;
      if (rs[3] && rs[3].status === 200 && !asksOk) setAskCounts(rs[3].body);      // the stream's counts are newer than a poll that was in flight when it connected
      if (peer || newScreen || ctlView || asksView || searchView || todoView) return;      // the user left the home screen while this was loading
      var sig = JSON.stringify([threads, peers.map(function (p) { return [p.address, p.online, p.peer, p.label_k, p.display_name]; }), fatal, sess, asks.counts, attentionSig(), offlineShown]);
      if (sig !== lastSig) { lastSig = sig; renderList(); }
      if (isRemote() && Date.now() - ctl.at > 10000) refreshCtl();
      if (isRemote() && Date.now() - todo.at > 15000) loadTodos();
    });
  }
  return work.then(function () { if (tg === tickGen) busy = false; }, function () { if (tg === tickGen) busy = false; }).then(function () {
    stillDots();      // every tick path, also the ones that redraw nothing
    if (again && tg === tickGen) { again = false; lastSig = ''; return tick(); }
  });
}

function route() {
  draftKeep();
  if (location.hash !== '#/todo/' + todo.edit) todo.edit = '';      // left the form: a later push link opens the card again
  seenPut(peer);
  feedDirty = false; ctlDirty = false; newDirty = false;
  dockDirty = false; dockLockH = 0; dockEl.style.minHeight = ''; inputEngaged = false;
  if (typingBlurT !== null) { clearTimeout(typingBlurT); typingBlurT = null; }
  askFlushAll();      // leaving the Inbox / the chat (any route) flushes an answer still waiting out its undo delay
  Object.keys(asks.justT).forEach(askJustStop);
  Object.keys(asks.goneT).forEach(askGoneStop);
  asks.just = {};      // and the receipt lines of asks answered on the page just left collapse into Answered
  jumpReset();
  pendClear();      // the waiting strip belongs to the thread that was open
  branchClose(); smodeClose(); todoSendClose(); picClose();      // so do the sheets: their go functions must not fire against the new screen
  searchEl.hidden = true;      // the search field shows on its own screen only (renderSearch shows it again)
  // the Discuss prefill lives across the one hash change it causes; a route anywhere else (or 30 s) drops it
  if (pendingPrefill && (Date.now() - pendingPrefill.at > PREFILL_MS || !/^#\/peer\/[^\/]+$/.test(location.hash))) pendingPrefill = null;
  var nm = /^#\/new(?:\/([^\/]+))?$/.exec(location.hash);
  if (!nm) clearTodoPrefill();
  else activeTodoPrefill();
  var cm = /^#\/ctl\/([^\/]+)\/([a-f0-9]{16})$/.exec(location.hash);
  if (cm && isRemote()) {
    peer = null; newScreen = false; newNode = null; newDirs = null; newDir = null; newBrowse = null;
    ctlView = { node: decodeURIComponent(cm[1]), id: cm[2] }; searchView = false; todoView = false;
    asksView = false; asks.focus = ''; asks.tapFocus = ''; askFocusStop();
    closeStream();
    back.hidden = false; composer.hidden = true; lastSig = '';
    renderCtl(true);
    ctl.at = 0; refreshCtl();
    showMute(); stopSync();
    return;
  }
  ctlView = null;
  var sm = /^#\/search(?:\/([^\/]+))?$/.exec(location.hash);
  if (sm && isRemote()) {
    peer = null; newScreen = false; newNode = null; newDirs = null; newDir = null; newBrowse = null;
    ctlView = null; searchView = true; todoView = false;
    asksView = false; asks.focus = ''; asks.tapFocus = ''; askFocusStop();
    olderView = false; filterEl.hidden = true; filterEl.value = '';
    closeStream();
    back.hidden = false; composer.hidden = true; lastSig = '';
    renderSearch(sm[1] ? decodeURIComponent(sm[1]) : '');
    showMute(); stopSync();
    return;
  }
  searchView = false;
  var tm = /^#\/todo(?:\/(new|td_[0-9a-f]{12}))?$/.exec(location.hash);
  if (tm && isRemote()) {
    peer = null; newScreen = false; newNode = null; newDirs = null; newDir = null; newBrowse = null;
    ctlView = null; searchView = false; todoView = true;
    asksView = false; asks.focus = ''; asks.tapFocus = ''; askFocusStop();
    olderView = false; filterEl.hidden = true; filterEl.value = '';
    closeStream();
    back.hidden = false; composer.hidden = true; lastSig = '';
    var tid = tm[1] || '';
    if (tid === 'new') { if (!todo.form || todo.form.id) todo.form = todoFormOf(null); renderTodo(); }
    else if (tid) todoOpenForm(tid);
    else { todo.form = null; todo.edit = ''; renderTodo(); loadTodos(); }
    loadTodoPeers().then(function (ch) { if (ch && todoView) renderTodo(); });
    if (!ctl.json) { ctl.at = 0; refreshCtl(); }      // the run status of a card comes from the agentd session list
    showMute(); stopSync();
    return;
  }
  todoView = false;
  if (nm && isRemote()) {
    if (!newScreen) { newStep = ''; staged = []; stageGen++; sendWhenReady = false; renderStaged(); }      // files staged for a thread do not go into a new session
    peer = null; newScreen = true;
    asksView = false; asks.focus = ''; asks.tapFocus = ''; askFocusStop();
    var node = nm[1] ? decodeURIComponent(nm[1]) : null;
    if (node !== newNode) { newNode = node; newDir = null; newDirs = null; newBrowse = null; if (node) openNewDirs(node); }
    closeStream();
    back.hidden = false; composer.hidden = true; lastSig = '';
    renderNew(true);
    if (!node) refreshCtl();
    showMute(); stopSync();
    return;
  }
  var am = /^#\/(asks|reports)(?:\/([A-Za-z0-9_-]{1,64}))?$/.exec(location.hash);
  if (am && isRemote()) {
    var onRep = am[1] === 'reports', wasInbox = asksView;
    if (!asksView) {
      asks.keep = {}; asks.gone = {}; asks.hidden = {}; asks.msg = {}; asks.sheet = false; standDisarm(); stand.msg = '';
      Object.keys(awayS.st).forEach(function (k) { if (awayS.st[k].night) { awayS.st[k].night.confirm = false; awayS.st[k].night.err = ''; } });
    }
    else Object.keys(asks.gone).concat(Object.keys(asks.keep)).forEach(askGoneStart);      // route() stopped the timers: still in the Inbox (another tab / ask), the greyed cards keep their lifetime
    var tabChanged = inboxTab !== (onRep ? 'reports' : 'asks');
    inboxTab = onRep ? 'reports' : 'asks';
    if (!wasInbox || tabChanged) view.scrollTop = 0;      // entered from a scrolled thread / the other tab: start at the tabs, not mid-list (a redraw in the same tab keeps its place)
    var fid = onRep ? '' : am[2] || '';
    if (fid !== asks.focus) { asks.focus = fid; asks.focusDone = ''; }
    if (asks.tapFocus && asks.tapFocus !== fid) asks.tapFocus = '';      // another view than the tapped ask: not a tap landing any more
    asks.focusTries = 0; asks.focusFinal = false; askFocusStop();
    asksView = true; peer = null; newScreen = false; todoView = false; newNode = null; newDirs = null; newDir = null; newBrowse = null;
    olderView = false; filterEl.hidden = true; filterEl.value = '';
    closeStream();
    back.hidden = false; composer.hidden = true; lastSig = '';
    if (onRep) reportsRoute(am[2] || '', !wasInbox); else reportsLeaveTab();
    renderAsks();
    openAsksStream();
    if (onRep) { loadReports(); if (reports.focus) loadReportDetail(reports.focus); }
    else { loadAsks(); loadAway(); loadStanding(); }
    showMute(); stopSync();
    return;
  }
  asksView = false;
  asks.focus = ''; asks.focusDone = ''; askFocusStop();      // the Inbox was left: the tapped ask is no longer highlighted
  asks.tapFocus = ''; asks.focusFinal = false;
  newScreen = false; todoView = false; newNode = null; newDirs = null; newDir = null; newBrowse = null;
  var wasOlder = olderView;
  olderView = location.hash === '#/older';
  filterEl.hidden = !olderView;
  if (!olderView && wasOlder) filterEl.value = '';
  var m = /^#\/peer\/([^\/]+)(?:\/(agents)|\/agent\/(.+)|\/(changes)|\/diff\/([^\/]+)|\/(files)(?:\/([^\/]+))?|\/file\/([^\/]+))?$/.exec(location.hash);
  var np = m ? decodeURIComponent(m[1]) : null;
  var moved = np !== peer;
  peer = np;
  var follow = moved && np !== null && np === followTo;      // the same session under its new name: what is in the composer stays
  followTo = null;
  if (moved && !follow) input.value = draftShown = np ? draftGet(np) : '';
  screen = m && m[2] ? 'agents' : m && m[3] ? 'agent' : m && m[4] ? 'changes' : m && m[5] ? 'diff' : m && m[6] ? 'files' : m && m[8] ? 'file' : 'feed';
  agentId = m && m[3] ? decodeURIComponent(m[3]) : null;
  diffPath = m && m[5] ? decodeURIComponent(m[5]) : null;
  filesDir = m && m[6] ? (m[7] ? decodeURIComponent(m[7]) : '') : null;
  filePath = m && m[8] ? decodeURIComponent(m[8]) : null;
  agentFeed = []; agentSeq = 0; jumpSeq = 0; lastSig = '';
  if (moved) {
    entries = []; activity = []; actSeq = 0; actStatus = null; limitAt = 0; agents = []; actPanel = null; ctxTokens = 0;
    viewMax = VIEW_FIRST; fullFrom = 0; ringOldest = 0; olderDone = false; olderBusy = false; olderAnchor = null;
    tasks = null; taskFold = Object.create(null);
    freshStart(np);
    stopT.armed = ''; clearTimeout(stopT.armTimer); stopT.armTimer = null;
    if (!follow) {
      if (pick) pickLeave();
      staged = []; stageGen++; sendWhenReady = false; renderStaged();
    }
    closeStream();
    repo = { gen: 0, loading: false, err: '', data: null, diffs: {}, fs: {}, files: {} };
  }
  repo.gen++; repo.loading = false;      // every navigation: a late answer for the screen that was left is dropped
  back.hidden = !peer && !olderView;
  composer.hidden = !peer || screen !== 'feed';
  atReset();      // a path suggestion from the thread that was left never follows another route
  renderTree(true);
  renderCtx(true);
  renderTasks(true);
  renderDock(true);
  view.innerHTML = '';
  if (peer) {
    title.textContent = peer;
    if (screen === 'feed') {
      input.focus();
      growInput();
      if (pendingPrefill && pendingPrefill.peer === peer) {
        if (!String(input.value || '').trim()) {
          input.value = pendingPrefill.text;
          input.focus();
          try { if (typeof input.setSelectionRange === 'function') input.setSelectionRange(input.value.length, input.value.length); } catch (e) {}
          growInput();
        } else toast('Draft kept');      // a half-written message is never replaced
        pendingPrefill = null;
      }
    }
    if (pendingPrefill) pendingPrefill = null;
    if (moved) openStream(); if (inChat()) { openAsksStream(); loadAsks(); }
  } else { renderList(); view.scrollTop = 0; }      // entered by navigation: the list starts at the top (the periodic refresh does not come through here)
  tickGen++; busy = false;      // a tick still running for the view we left must not make the new view wait for the next poll
  showMute(); stopSync();       // every branch that leaves the thread hides them
  tick();
}

// long press on a session row pins it to the top (kept on this phone only)
function pinList() { return Array.isArray(creds.pins) ? creds.pins : []; }
function togglePin(addr) {
  var p = peerRec(addr), alias = p ? pinAliasOf(p) : addr;
  var pins = pinList().filter(function (a) { return a !== addr && a !== alias; });
  var on = pins.length === pinList().length;
  if (on) pins.unshift(alias);
  creds.pins = pins.slice(0, 50); save(creds);
  toast(on ? 'Pinned' : 'Unpinned');
  if (!peer && !ctlView && !newScreen && !searchView) renderList();
}
var lpTimer = null, lpFired = false, lpXY = null;
view.addEventListener('touchstart', function (e) {
  var el = e.target && e.target.closest ? e.target.closest('[data-peer]') : null;
  lpFired = false; clearTimeout(lpTimer);
  if (!el || !e.touches || e.touches.length !== 1) return;
  lpXY = [e.touches[0].clientX, e.touches[0].clientY];
  lpTimer = setTimeout(function () { lpFired = true; togglePin(el.getAttribute('data-peer')); }, 550);
}, { passive: true });
view.addEventListener('touchmove', function (e) {
  if (lpXY && e.touches && (Math.abs(e.touches[0].clientX - lpXY[0]) > 10 || Math.abs(e.touches[0].clientY - lpXY[1]) > 10)) clearTimeout(lpTimer);
}, { passive: true });
view.addEventListener('touchend', function () { clearTimeout(lpTimer); lpXY = null; }, { passive: true });
// swipe a report card: left archives it, right opens its snooze strip; a swipe swallows the click that follows it
var repSwipe = { on: false, fired: false, sx: 0, sy: 0, dx: 0, id: '', row: null };
view.addEventListener('touchstart', function (e) {
  repSwipe.on = false; repSwipe.row = null; repSwipe.id = ''; repSwipe.dx = 0;
  if (!(asksView && inboxTab === 'reports' && !reports.focus)) return;
  if (!e.touches || e.touches.length !== 1) return;
  var row = e.target && e.target.closest ? e.target.closest('[data-repopen]') : null;
  if (!row || e.touches[0].clientX < 24) return;      // the left edge belongs to the system back gesture
  repSwipe.row = row; repSwipe.id = row.getAttribute('data-repopen');
  repSwipe.sx = e.touches[0].clientX; repSwipe.sy = e.touches[0].clientY;
}, { passive: true });
view.addEventListener('touchmove', function (e) {
  if (!repSwipe.row || !e.touches || e.touches.length !== 1) return;
  var dx = e.touches[0].clientX - repSwipe.sx, dy = e.touches[0].clientY - repSwipe.sy;
  if (!repSwipe.on) {
    if (Math.abs(dx) <= 12 || Math.abs(dx) <= 1.5 * Math.abs(dy)) return;
    repSwipe.on = true;
    if (repSwipe.row.style) repSwipe.row.style.transition = 'none';
  }
  repSwipe.dx = Math.max(-140, Math.min(140, dx));
  if (repSwipe.row.style) repSwipe.row.style.transform = 'translateX(' + repSwipe.dx + 'px)';
}, { passive: true });
function repSwipeEnd() {
  var row = repSwipe.row, id = repSwipe.id, dx = repSwipe.dx, was = repSwipe.on;
  repSwipe.on = false; repSwipe.row = null; repSwipe.id = ''; repSwipe.dx = 0;
  if (!row) return;
  if (row.style) { row.style.transform = ''; row.style.transition = ''; }
  if (!was) return;
  repSwipe.fired = true;
  setTimeout(function () { repSwipe.fired = false; }, 400);
  if (dx <= -90) reportArchiveSwipe(id);
  else if (dx >= 90) { reports.snzFor = id; renderReports(); }
}
view.addEventListener('touchend', repSwipeEnd, { passive: true });
view.addEventListener('touchcancel', function () {      // an interrupted gesture (iOS edge swipe, a call) never archives or snoozes
  var row = repSwipe.row;
  repSwipe.on = false; repSwipe.row = null; repSwipe.id = ''; repSwipe.dx = 0;
  if (row && row.style) { row.style.transform = ''; row.style.transition = ''; }
}, { passive: true });
// the digest note lives in dgState, so a re-render of the thread keeps what was typed
view.addEventListener('input', function (ev) {
  var t = ev.target, id = t && t.getAttribute ? t.getAttribute('data-dgnote') : null;
  if (id) dgSt(id).note = String(t.value || '').slice(0, DG_NOTE_MAX);
});
view.addEventListener('input', function (ev) {
  var t = ev.target, id = t && t.getAttribute ? (t.getAttribute('data-asktext') || t.getAttribute('data-askretext')) : null;
  if (id) asks.drafts[id] = String(t.value || '').slice(0, 2000);
});
view.addEventListener('change', function (ev) {
  var t = ev.target;
  if (t && t.id === 'newmodel') modelOtherToggle('newmodel', 'newmodelother');
});
// the "Send to" select: keep the choice in todoSel so a poll redraw does not reset it, then redraw (the button text changes)
view.addEventListener('change', function (ev) {
  var t = ev.target, id = t && t.getAttribute ? t.getAttribute('data-todosend') : null;
  if (!id) return;
  todoSel[String(id)] = String(t.value || 'new');
  renderTodo();
});
view.addEventListener('change', function (ev) {
  var t = ev.target, id = t && t.getAttribute ? t.getAttribute('data-todoto') : null;
  if (!id) return;
  var st = todoSt(String(id));
  st.sel = String(t.value || ''); st.chosen = true; st.err = ''; st.pin = '';
  var picked = todoPick(todoById(id)).hit;
  st.pin = (picked && picked.to.conv) || '';
  renderTodo();
});
view.addEventListener('input', function (ev) {
  var t = ev.target, key = t && t.getAttribute ? t.getAttribute('data-todotext') : null;
  if (!key) return;
  var k = String(key).split('|');
  todoDraftSet(k[0], k[1], 't', String(t.value || '').slice(0, 2000));
  todoGrow(t, true);
  renderTodo();
});
// the standing-approval form lives in stand.form, so a re-draw keeps what was chosen; the text field only updates the summary (no re-draw: the keyboard stays)
view.addEventListener('change', function (ev) {
  var t = ev.target, k = t && t.getAttribute ? t.getAttribute('data-saf') : null;
  if (!k) return;
  if (k === 'merge' || k === 'deploy') stand.form[k] = !!t.checked;
  else if (k === 'hours') stand.form.hours = Number(t.value) || 0;
  else if (k === 'project') stand.form.project = String(t.value || '');
  else return;
  stand.apArm = '';
  renderAsks();
});
view.addEventListener('input', function (ev) {
  var t = ev.target, k = t && t.getAttribute ? t.getAttribute('data-saf') : null;
  if (k !== 'other') return;
  stand.form.other = String(t.value || '').slice(0, 300);
  var sum = view.querySelector ? view.querySelector('[data-sasum]') : null;
  if (sum) sum.innerHTML = standSummary(standForm());
});
view.addEventListener('contextmenu', function (ev) { if (ev.target && ev.target.closest && ev.target.closest('[data-peer]')) ev.preventDefault(); });

// A tap on a picture in a message shows it large. The large picture has its own history entry: Back closes it and stays here.
var picEl = null, picFrom = null, picShown = 0;      // picFrom: what had the focus before the box; picShown: how many boxes so far
function picClose() {
  if (!picEl) return;
  document.body.removeChild(picEl); picEl = null;
  composer.inert = false;
  if (picFrom && picFrom.focus && picFrom.isConnected) picFrom.focus();
  picFrom = null;
}
function picShow(box) {
  var from = picEl ? picFrom : document.activeElement;
  picClose();
  document.body.appendChild(box); picEl = box; picFrom = from; picShown++;
  composer.inert = true;      // no focus into the composer behind the box
  try { if (!(history.state && history.state.pic)) history.pushState({ pic: 1 }, ''); } catch (e) {}
}
function picBack() { picClose(); try { if (history.state && history.state.pic) history.back(); } catch (e) {} }
function picOpen(img) {
  var box = document.createElement('div'), big = document.createElement('img');
  box.className = 'imgbox'; big.src = img.getAttribute('src'); big.alt = img.getAttribute('alt') || '';
  box.appendChild(big); box.addEventListener('click', picBack); picShow(box);
}
window.addEventListener('popstate', picClose);
if (typeof document !== 'undefined' && document.addEventListener) document.addEventListener('keydown', function (ev) { if (picEl && (ev.key === 'Escape' || ev.key === 'Esc')) picBack(); });
view.addEventListener('click', function (ev) {
  if (lpFired) { lpFired = false; return; }      // the click that ends a long press
  var el = ev.target.closest ? ev.target.closest('[data-peer]') : null;
  if (el) { location.hash = '#/peer/' + encodeURIComponent(el.getAttribute('data-peer')); return; }
  var pk = ev.target.closest ? ev.target.closest('[data-pick]') : null;
  if (pk) { pickChoose(pk.getAttribute('data-pick')); return; }
  if (ev.target.closest && ev.target.closest('[data-pick-cancel]')) { pickCancel(); return; }
  var cpy = ev.target.closest ? ev.target.closest('[data-copy]') : null;
  if (cpy) { copyBlock(cpy); return; }
  var msrc = ev.target.closest ? ev.target.closest('[data-mmdsrc]') : null;
  if (msrc) { mmdToggle(msrc); return; }
  var mdraw = ev.target.closest ? ev.target.closest('[data-mmddraw]') : null;
  if (mdraw) { mmdTap(mdraw); return; }
  var mfull = ev.target.closest ? ev.target.closest('[data-mmdfull]') : null;
  if (mfull) { mmdFull(mfull); return; }
  var acpy = ev.target.closest ? ev.target.closest('[data-actcopy]') : null;
  if (acpy) {
    var rw = acpy.parentNode, prev = rw ? rw.previousElementSibling : null;
    while (prev && !(prev.className && (' ' + prev.className + ' ').indexOf(' asst ') >= 0)) prev = prev.previousElementSibling;
    if (prev) {
      var cl = prev.cloneNode(true); [].forEach.call(cl.querySelectorAll('.md-copy,.mmd-src,.mmd-msg,.mmd-draw'), function (b) { b.parentNode.removeChild(b); });
      var ico = acpy.innerHTML;
      copyText(String(cl.textContent || '').trim()).then(function (ok) {
        acpy.title = ok ? 'Copied' : 'Copy failed';
        acpy.classList.add(ok ? 'done' : 'fail');
        clearTimeout(acpy.copyTimer);
        acpy.copyTimer = setTimeout(function () { acpy.title = 'Copy reply'; acpy.classList.remove('done', 'fail'); }, 1500);
      });
    }
    return;
  }
  var brn = ev.target.closest ? ev.target.closest('[data-branch]') : null;
  if (brn) {
    if (!(isRemote() && peer && screen === 'feed')) return;
    var all = view.querySelectorAll ? [].slice.call(view.querySelectorAll('[data-branch]')) : [];
    if (all.length && all[all.length - 1] !== brn) { toast('Only the latest reply can be branched'); return; }
    branchOpen();
    return;
  }
  var ort = ev.target.closest ? ev.target.closest('[data-outretry]') : null;
  if (ort) { outRetry(ort.getAttribute('data-outretry')); return; }
  var odc = ev.target.closest ? ev.target.closest('[data-outdiscard]') : null;
  if (odc) { outDiscard(odc.getAttribute('data-outdiscard')); return; }
  var ai = ev.target.closest ? ev.target.closest('[data-asks]') : null;
  if (ai) { location.hash = inboxTab === 'reports' ? '#/reports' : '#/asks'; return; }
  var itb = ev.target.closest ? ev.target.closest('[data-inbtab]') : null;
  if (itb) { location.hash = itb.getAttribute('data-inbtab') === 'reports' ? '#/reports' : '#/asks'; return; }
  var rop = ev.target.closest ? ev.target.closest('[data-repopen]') : null;
  if (rop) {
    if (repSwipe.fired) { repSwipe.fired = false; return; }      // the click that ends a swipe
    location.hash = '#/reports/' + encodeURIComponent(rop.getAttribute('data-repopen')); return;
  }
  if (ev.target.closest && ev.target.closest('[data-repreadall]')) { reportReadAll(); return; }
  var rfl = ev.target.closest ? ev.target.closest('[data-repfilter]') : null;
  if (rfl) {
    var rf = rfl.getAttribute('data-repfilter');
    rf = rf === 'session' || rf === 'node' ? rf : '';
    if (rf !== reports.filter) { reports.filter = rf; reports.list = []; reports.arch = []; reports.loaded = false; reports.err = ''; loadReports(true); }
    renderReports();
    return;
  }
  var pic = ev.target.closest ? ev.target.closest('img.thumb') : null;
  if (pic) { picOpen(pic); return; }
  var zi = ev.target.closest ? ev.target.closest('[data-imgopen]') : null;
  if (zi) { reports.zoom = zi.getAttribute('data-imgopen'); renderReports(); return; }
  if (ev.target.closest && ev.target.closest('[data-imgclose]')) { reports.zoom = ''; renderReports(); return; }
  if (ev.target.closest && ev.target.closest('[data-repfold]')) { reports.showArch = !reports.showArch; renderReports(); if (reports.showArch) loadReports(true); return; }
  if (ev.target.closest && ev.target.closest('[data-repsnzfold]')) { reports.showSnz = !reports.showSnz; renderReports(); return; }
  var szc = ev.target.closest ? ev.target.closest('[data-repsnz]') : null;
  if (szc) { var szp = String(szc.getAttribute('data-repsnz')).split('|'); reportSnooze(szp[0], szp[1]); return; }
  if (ev.target.closest && ev.target.closest('[data-repsnzx]')) { reports.snzFor = ''; renderReports(); return; }
  if (ev.target.closest && ev.target.closest('[data-repsnzopen]')) {
    var so = reports.detail && reports.detail.report;
    if (so) { reports.snzFor = reports.snzFor === so.report_id ? '' : so.report_id; renderReports(); }
    return;
  }
  if (ev.target.closest && ev.target.closest('[data-repsnzoff]')) {
    var sf = reports.detail && reports.detail.report;
    if (sf) reportSnoozeUntil(sf.report_id, null);
    return;
  }
  if (ev.target.closest && ev.target.closest('[data-repdiscuss]')) { reportDiscuss(); return; }
  if (ev.target.closest && ev.target.closest('.reptodo')) { reportTodo(); return; }
  var atd = ev.target.closest ? ev.target.closest('.asktodo') : null;
  if (atd) { var atc = atd.closest ? atd.closest('[data-askcard]') : null; if (atc) askTodo(atc.getAttribute('data-askcard')); return; }
  if (ev.target.closest && ev.target.closest('[data-repmark]')) { reportAct('mark'); return; }
  if (ev.target.closest && ev.target.closest('[data-reparch]')) { reportAct('arch'); return; }
  if (ev.target.closest && ev.target.closest('[data-repdel]')) { reports.delArm = true; renderReports(); return; }
  if (ev.target.closest && ev.target.closest('[data-repdelcancel]')) { reports.delArm = false; renderReports(); return; }
  if (ev.target.closest && ev.target.closest('[data-repdelgo]')) { reportAct('del'); return; }
  if (ev.target.closest && ev.target.closest('[data-apvall]')) { asks.sheet = true; renderAsks(); return; }
  if (ev.target.closest && ev.target.closest('[data-apvno]')) { asks.sheet = false; renderAsks(); return; }
  if (ev.target.closest && ev.target.closest('[data-apvgo]')) { askApproveGo(); return; }
  if (ev.target.closest && ev.target.closest('[data-retcard]')) {
    retS.start = 0; renderAsks();      // tap = dismiss, and the list is scrolled into view
    var rf = view.querySelector ? view.querySelector('[data-askcard]') : null;
    if (rf && rf.scrollIntoView) rf.scrollIntoView({ block: 'start' });
    return;
  }
  var arc = ev.target.closest ? ev.target.closest('[data-askrefchange]') : null;
  if (arc) { askRefChange(arc.getAttribute('data-askrefchange')); return; }
  var aop = ev.target.closest ? ev.target.closest('[data-askopt]') : null;
  var adt = ev.target.closest ? ev.target.closest('[data-askdet]') : null;
  if (adt) { var did = adt.getAttribute('data-askdet'); if (asks.det[did]) delete asks.det[did]; else asks.det[did] = true; redrawAsks(true); return; }
  if (aop) {
    var ap = String(aop.getAttribute('data-askopt')).split('|'), ax = Number(ap.pop()), aid = ap.join('|'), aa = findAsk(aid);
    if (aa && aa.signed && ax === aa.signed.approve) { askSign(aid); return; }      // the passkey signs it: no undo delay, the prompt opens inside this tap
    askSend(aid, { option: ax }); return;
  }
  var asn = ev.target.closest ? ev.target.closest('[data-asksend]') : null;
  if (asn) {
    var sid = asn.getAttribute('data-asksend'), stxt = String(asks.drafts[sid] || '').trim();
    if (!stxt) { asks.msg[sid] = 'Type an answer first'; redrawAsks(); return; }
    askSend(sid, { text: stxt });
    return;
  }
  var abk = ev.target.closest ? ev.target.closest('[data-askback]') : null;
  if (abk) { askBack(abk.getAttribute('data-askback')); return; }
  var adc = ev.target.closest ? ev.target.closest('[data-askdecide]') : null;
  if (adc) { askSend(adc.getAttribute('data-askdecide'), { decide: true }); return; }
  var ach = ev.target.closest ? ev.target.closest('[data-askchange]') : null;
  if (ach) {
    var cid = ach.getAttribute('data-askchange');
    if (asks.change[cid]) delete asks.change[cid];
    else { asks.change[cid] = true; delete asks.drafts[cid]; }
    delete asks.notify[cid]; asks.msg[cid] = '';
    redrawAsks(true);
    return;
  }
  var aro = ev.target.closest ? ev.target.closest('[data-askreopt]') : null;
  if (aro) { var rp = String(aro.getAttribute('data-askreopt')).split('|'), rx = Number(rp.pop()); askChangeSubmit(rp.join('|'), { option: rx }); return; }
  var ars = ev.target.closest ? ev.target.closest('[data-askresend]') : null;
  if (ars) {
    var rid = ars.getAttribute('data-askresend'), rtxt = String(asks.drafts[rid] || '').trim();
    if (!rtxt) { asks.msg[rid] = 'Type an answer first'; redrawAsks(true); return; }
    askChangeSubmit(rid, { text: rtxt });
    return;
  }
  var ant = ev.target.closest ? ev.target.closest('[data-asknotify]') : null;
  if (ant) { var nid = ant.getAttribute('data-asknotify'), nbody = asks.notify[nid] || {}; delete asks.notify[nid]; reanswerAsk(nid, Object.assign({ notify: true }, nbody)); return; }
  var adl = ev.target.closest ? ev.target.closest('[data-askdeliver]') : null;
  if (adl) { var dp = String(adl.getAttribute('data-askdeliver')), di = dp.indexOf('|'); if (di > 0) deliverAsk(dp.slice(0, di), dp.slice(di + 1)); return; }
  var akp = ev.target.closest ? ev.target.closest('[data-askkeep]') : null;
  if (akp) { delete asks.notify[akp.getAttribute('data-askkeep')]; redrawAsks(true); return; }
  var aud = ev.target.closest ? ev.target.closest('[data-askundo]') : null;
  if (aud) { toastClear(aud.getAttribute('data-askundo')); askUndo(aud.getAttribute('data-askundo')); return; }
  var aan = ev.target.closest ? ev.target.closest('[data-askans]') : null;
  if (aan) { asks.showAnswered = !asks.showAnswered; renderAsks(); return; }
  var sar = ev.target.closest ? ev.target.closest('[data-sarevoke]') : null;
  if (sar) { standRevoke(sar.getAttribute('data-sarevoke')); return; }
  if (ev.target.closest && ev.target.closest('[data-saapprove]')) { standCreate(); return; }
  if (ev.target.closest && ev.target.closest('[data-sanew]')) { stand.open = !stand.open; standDisarm(); renderAsks(); return; }
  if (ev.target.closest && ev.target.closest('[data-saended]')) { stand.showEnded = !stand.showEnded; renderAsks(); return; }
  var aaw = ev.target.closest ? ev.target.closest('[data-away]') : null;
  if (aaw) { toggleAway(aaw.getAttribute('data-away')); return; }
  var amd = ev.target.closest ? ev.target.closest('[data-mode]') : null;
  if (amd) { toggleMode(amd.getAttribute('data-modenode'), amd.getAttribute('data-mode')); return; }
  var anc = ev.target.closest ? ev.target.closest('[data-nightcancel]') : null;
  if (anc) { nightArm(anc.getAttribute('data-nightcancel'), true); return; }
  var ango = ev.target.closest ? ev.target.closest('[data-nightgo]') : null;
  if (ango) { cancelNight(ango.getAttribute('data-nightgo')); return; }
  var anno = ev.target.closest ? ev.target.closest('[data-nightno]') : null;
  if (anno) { nightArm(anno.getAttribute('data-nightno'), false); return; }
  var anlk = ev.target.closest ? ev.target.closest('[data-nightlink]') : null;
  if (anlk) { if (ev.preventDefault) ev.preventDefault(); inboxTab = 'asks'; location.hash = '#/asks'; return; }
  var dgi = ev.target.closest ? ev.target.closest('[data-dgitem]') : null;
  if (dgi) { var dp = String(dgi.getAttribute('data-dgitem')).split('|'), ds = dgSt(dp[0]); if (ds.sel[dp[1]]) delete ds.sel[dp[1]]; else ds.sel[dp[1]] = true; renderPeer(true); return; }
  var dga = ev.target.closest ? ev.target.closest('[data-dgall]') : null, dgn = ev.target.closest ? ev.target.closest('[data-dgnone]') : null;
  if (dga || dgn) {
    var dd = dgLast[dga ? dga.getAttribute('data-dgall') : dgn.getAttribute('data-dgnone')];
    if (dd) { var da = dgSt(dd.id); da.sel = Object.create(null); if (dga) dd.items.forEach(function (it) { da.sel[it.id] = true; }); renderPeer(true); }
    return;
  }
  var dgg = ev.target.closest ? ev.target.closest('[data-dggroup]') : null;
  if (dgg) { var gp2 = String(dgg.getAttribute('data-dggroup')).split('|'); dgSt(gp2[0]).group = gp2[1]; renderPeer(true); return; }
  var dgs = ev.target.closest ? ev.target.closest('[data-dgsend]') : null;
  if (dgs) { dgSend(dgs.getAttribute('data-dgsend'), false); return; }
  var dgr = ev.target.closest ? ev.target.closest('[data-dgreview]') : null;
  if (dgr) { dgSend(dgr.getAttribute('data-dgreview'), true); return; }
  if (ev.target.closest && ev.target.closest('[data-resume]')) { resumeNow(); return; }
  if (ev.target.closest && ev.target.closest('[data-ctlresume]')) { resumeCtl(); return; }
  var cs = ev.target.closest ? ev.target.closest('[data-ctl]') : null;
  if (cs) { var cp = String(cs.getAttribute('data-ctl')).split('|'); location.hash = '#/ctl/' + encodeURIComponent(cp[0]) + '/' + cp[1]; return; }
  var crn = ev.target.closest ? ev.target.closest('[data-ctlrename]') : null;
  if (crn) { renameSession(); return; }
  var cse = ev.target.closest ? ev.target.closest('[data-ctlsend]') : null;
  if (cse) { sendToSession(); return; }
  // no re-render: the line stays under the finger and the text opens below it
  var tm = ev.target.closest ? ev.target.closest('[data-todomsg]') : null;
  if (tm) { var tk = tm.getAttribute('data-todomsg'); if (openGroups[tk]) delete openGroups[tk]; else openGroups[tk] = true; tm.setAttribute('aria-expanded', String(!!openGroups[tk])); return; }
  var tc = ev.target.closest ? ev.target.closest('[data-msgcopy]') : null;
  if (tc) { copyText(tc.previousElementSibling.textContent).then(function (ok) { tc.textContent = ok ? 'Copied' : 'Copy failed'; setTimeout(function () { tc.textContent = 'Copy'; }, 1500); }); return; }
  var gr = ev.target.closest ? ev.target.closest('[data-grp]') : null;
  if (gr) { var gk = gr.getAttribute('data-grp'); if (openGroups[gk]) delete openGroups[gk]; else openGroups[gk] = true; if (screen === 'agent') renderAgentFeed(); else if (screen === 'agents') renderAgents(); else renderThread(true); return; }
  var vr = ev.target.closest ? ev.target.closest('[data-ver]') : null;
  if (vr) { sendDiagnostics(); return; }
  if (ev.target.closest && ev.target.closest('[data-signout]')) { signOut(); return; }
  var fc = ev.target.closest ? ev.target.closest('[data-fchip]') : null;
  if (fc) {
    var fv = String(fc.getAttribute('data-fchip'));
    if (HOME_FILTERS.indexOf(fv) >= 0) { homeFilter = fv; homeFilterSet(fv); renderList(); }
    return;
  }
  if (ev.target.closest && ev.target.closest('[data-loadold]')) { loadOlder(); return; }
  var od = ev.target.closest ? ev.target.closest('[data-older]') : null;
  if (od) { location.hash = '#/older'; return; }
  var nw = ev.target.closest ? ev.target.closest('[data-new]') : null;
  if (nw) { location.hash = '#/new'; return; }
  var sq = ev.target.closest ? ev.target.closest('[data-search]') : null;
  if (sq) { location.hash = '#/search'; return; }
  if (ev.target.closest && ev.target.closest('[data-searchretry]')) { if (searchView) searchRun(searchQ); return; }
  if (ev.target.closest && ev.target.closest('[data-todotile]')) { location.hash = '#/todo'; return; }
  var thd = ev.target.closest ? ev.target.closest('[data-todohead]') : null;
  if (thd) { var hst = todoSt(thd.getAttribute('data-todohead')); hst.open = !hst.open; if (hst.open && !hst.chosen) hst.sel = null; renderTodo();
    var hc = !hst.open && view.querySelector('[data-todocard="' + thd.getAttribute('data-todohead') + '"]');      // closed from the stuck header: the card's top is above the screen
    if (hc && hc.getBoundingClientRect && hc.getBoundingClientRect().top < view.getBoundingClientRect().top) hc.scrollIntoView({ block: 'start' });
    return; }
  var tqo = ev.target.closest ? ev.target.closest('[data-todoopt]') : null;
  if (tqo) {
    var ok = String(tqo.getAttribute('data-todoopt')).split('|'), ot = todoById(ok[0]);
    var oq = todoQs(ot).filter(function (q) { return q.id === ok[1]; })[0];
    if (oq) todoDraftSet(ok[0], ok[1], 'o', todoDraft(ot, oq).o === Number(ok[2]) ? undefined : Number(ok[2]));      // a second tap clears
    renderTodo();
    return;
  }
  var tqa = ev.target.closest ? ev.target.closest('[data-todoanswer]') : null;
  if (tqa) { todoAnswerSend(tqa.getAttribute('data-todoanswer')); return; }
  var tqt = ev.target.closest ? ev.target.closest('[data-todoretry]') : null;
  if (tqt) { tqt.blur(); todoPostAnswer(tqt.getAttribute('data-todoretry')); return; }
  var tqy = ev.target.closest ? ev.target.closest('[data-todocopy]') : null;
  if (tqy) {
    copyText(tqy.parentNode.previousElementSibling.value).then(function (ok) { tqy.textContent = ok ? 'Copied' : 'Copy failed'; });
    return;
  }
  var tqc = ev.target.closest ? ev.target.closest('[data-todocheck]') : null;
  if (tqc) { var ck = String(tqc.getAttribute('data-todocheck')).split('|'); todoCheck(ck[0], ck[1]); return; }
  var tqr = ev.target.closest ? ev.target.closest('[data-todorelease]') : null;
  if (tqr) { var rk = String(tqr.getAttribute('data-todorelease')).split('|'); tqr.blur(); todoRelease(rk[0], rk[1]); return; }      // a focused button is never removed by a redraw
  var tsl = ev.target.closest ? ev.target.closest('[data-todostart]') : null;
  if (tsl) { todoStartOrSend(tsl.getAttribute('data-todostart')); return; }
  var tdn = ev.target.closest ? ev.target.closest('[data-tododone]') : null;
  if (tdn) { todoStatus(tdn.getAttribute('data-tododone'), 'done'); return; }
  var tdr = ev.target.closest ? ev.target.closest('[data-tododrop]') : null;
  if (tdr) { todoStatus(tdr.getAttribute('data-tododrop'), 'dropped'); return; }
  var tro = ev.target.closest ? ev.target.closest('[data-todoreopen]') : null;
  if (tro) { todoStatus(tro.getAttribute('data-todoreopen'), 'open'); return; }
  if (ev.target.closest && ev.target.closest('[data-todonotifyclear]')) { var nc = $('todonotify'); if (nc) nc.value = ''; if (todo.form) todo.form.notify = ''; return; }
  var ted = ev.target.closest ? ev.target.closest('[data-todoedit]') : null;
  if (ted) { todo.edit = ted.getAttribute('data-todoedit'); location.hash = '#/todo/' + encodeURIComponent(todo.edit); return; }
  var trn = ev.target.closest ? ev.target.closest('[data-todorun]') : null;
  if (trn) { var trp = String(trn.getAttribute('data-todorun')).split('|'); location.hash = '#/ctl/' + encodeURIComponent(trp[0]) + '/' + trp[1]; return; }
  var trnp = ev.target.closest ? ev.target.closest('[data-todorunpeer]') : null;
  if (trnp) { location.hash = '#/peer/' + encodeURIComponent(trnp.getAttribute('data-todorunpeer')); return; }
  if (ev.target.closest && ev.target.closest('[data-todonew]')) { location.hash = '#/todo/new'; return; }
  if (ev.target.closest && ev.target.closest('[data-todosave]')) { todoSave(); return; }
  if (ev.target.closest && ev.target.closest('[data-todocancel]')) { todo.form = null; location.hash = '#/todo'; return; }
  if (ev.target.closest && ev.target.closest('[data-todofold]')) { todo.closed = !todo.closed; renderTodo(); return; }
  if (ev.target.closest && ev.target.closest('[data-todosent]')) { todo.sent = !todo.sent; renderTodo(); return; }
  var nn = ev.target.closest ? ev.target.closest('[data-newnode]') : null;
  if (nn) { location.hash = '#/new/' + encodeURIComponent(nn.getAttribute('data-newnode')); return; }
  var nd = ev.target.closest ? ev.target.closest('[data-newdir]') : null;
  if (nd) { newDir = (newDirs || [])[Number(nd.getAttribute('data-newdir'))] || null; renderNew(true); return; }
  var nf = ev.target.closest ? ev.target.closest('[data-newfreq]') : null;
  if (nf) { var fq = newFreq[Number(nf.getAttribute('data-newfreq'))]; if (fq) chooseDir(fq.dir); return; }
  var bd = ev.target.closest ? ev.target.closest('[data-browse]') : null;
  if (bd && newBrowse && newBrowse.entries) { var be = newBrowse.entries[Number(bd.getAttribute('data-browse'))]; if (be) browseTo(newNode, be.path); return; }
  var bu = ev.target.closest ? ev.target.closest('[data-browseup]') : null;
  if (bu && newBrowse && newBrowse.parent) { browseTo(newNode, newBrowse.parent); return; }
  var gp = ev.target.closest ? ev.target.closest('[data-gopath]') : null;
  if (gp) { var tp = $('newpath').value.trim(); if (tp) browseTo(newNode, tp); return; }
  var ud = ev.target.closest ? ev.target.closest('[data-usedir]') : null;
  if (ud) { useBrowsed(); return; }
  var ns = ev.target.closest ? ev.target.closest('[data-start]') : null;
  if (ns) { startSession(); return; }
  if (newScreen && !newBusy && ev.target.closest) {
    if (ev.target.closest('[data-newphoto]')) { $('photo').click(); return; }
    if (ev.target.closest('[data-newpick]')) { $('pick').click(); return; }
    if (ev.target.closest('#newstaged')) { stagedClick(ev); return; }
  }
  var sp = ev.target.closest ? ev.target.closest('[data-stop]') : null;
  if (sp) {
    var key = sp.getAttribute('data-stop');
    if (stopArm === key) { stopSession(key); return; }
    stopArm = key; renderList();
    setTimeout(function () { if (stopArm === key) { stopArm = ''; if (!peer && !newScreen) renderList(); } }, 5000);
    return;
  }
  if (ev.target.closest && ev.target.closest('[data-reporefresh]')) { repo.diffs = {}; repoLoad(); return; }
  if (ev.target.closest && ev.target.closest('[data-reporetry]')) { repoLoad(); return; }
  if (ev.target.closest && ev.target.closest('[data-diffretry]')) { delete repo.diffs[diffPath || '']; renderDiff(); return; }
  var fp = ev.target.closest ? ev.target.closest('[data-diffpath]') : null;
  if (fp && peer) { location.hash = '#/peer/' + encodeURIComponent(peer) + '/diff/' + encodeURIComponent(fp.getAttribute('data-diffpath')); return; }
  if (ev.target.closest && ev.target.closest('[data-repofiles]') && peer) { location.hash = '#/peer/' + encodeURIComponent(peer) + '/files'; return; }
  if (ev.target.closest && ev.target.closest('[data-fileschanges]') && peer) { location.hash = '#/peer/' + encodeURIComponent(peer) + '/changes'; return; }
  if (ev.target.closest && ev.target.closest('[data-filesrefresh]')) { delete repo.fs[filesDir || '']; renderFiles(); return; }
  if (ev.target.closest && ev.target.closest('[data-filesretry]')) { delete repo.fs[filesDir || '']; renderFiles(); return; }
  if (ev.target.closest && ev.target.closest('[data-fileretry]')) { delete repo.files[filePath || '']; renderFile(); return; }
  var fdr = ev.target.closest ? ev.target.closest('[data-filesdir]') : null;
  if (fdr && peer) {
    var fdv = fdr.getAttribute('data-filesdir');
    location.hash = '#/peer/' + encodeURIComponent(peer) + '/files' + (fdv ? '/' + encodeURIComponent(fdv) : '');
    return;
  }
  var ffl = ev.target.closest ? ev.target.closest('[data-filepath]') : null;
  if (ffl && peer) { location.hash = '#/peer/' + encodeURIComponent(peer) + '/file/' + encodeURIComponent(ffl.getAttribute('data-filepath')); return; }
  var ag = ev.target.closest ? ev.target.closest('[data-agents]') : null;
  if (ag && peer) { location.hash = '#/peer/' + encodeURIComponent(peer) + '/agents'; return; }
  var ac = ev.target.closest ? ev.target.closest('[data-agent]') : null;
  if (ac && peer) { location.hash = '#/peer/' + encodeURIComponent(peer) + '/agent/' + encodeURIComponent(ac.getAttribute('data-agent')); return; }
  var dl = ev.target.closest ? ev.target.closest('[data-dl]') : null;
  if (dl) { var parts = String(dl.getAttribute('data-dl')).split('|'); download(parts[0], parts[1], parts.slice(2).join('|')); }
});
back.addEventListener('click', function () {
  if (searchView) location.hash = '';
  else if (todoView && location.hash !== '#/todo') location.hash = '#/todo';
  else if (todoView) location.hash = '';
  else if (ctlView) location.hash = '';
  else if (newScreen && newDir !== null) { newDir = null; renderNew(true); }
  else if (newScreen && newNode) location.hash = '#/new';
  else if (newScreen) location.hash = '';
  else if (asksView && inboxTab === 'reports' && reports.focus) location.hash = '#/reports';
  else if (peer && screen === 'file') {
    var fp2 = filePath || '', fx = fp2.lastIndexOf('/');
    var fdir = fx >= 0 ? fp2.slice(0, fx) : '';
    location.hash = '#/peer/' + encodeURIComponent(peer) + '/files' + (fdir ? '/' + encodeURIComponent(fdir) : '');
  }
  else if (peer && screen === 'files' && filesDir) {
    var d2 = filesDir, dx = d2.lastIndexOf('/');
    var pdir = dx >= 0 ? d2.slice(0, dx) : '';
    location.hash = '#/peer/' + encodeURIComponent(peer) + '/files' + (pdir ? '/' + encodeURIComponent(pdir) : '');
  }
  else if (peer && screen === 'files') location.hash = '#/peer/' + encodeURIComponent(peer);
  else if (peer && screen === 'diff') location.hash = '#/peer/' + encodeURIComponent(peer) + '/changes';
  else if (peer && screen === 'changes') location.hash = '#/peer/' + encodeURIComponent(peer);
  else if (peer && screen === 'agent') location.hash = '#/peer/' + encodeURIComponent(peer) + '/agents';
  else if (peer && screen === 'agents') location.hash = '#/peer/' + encodeURIComponent(peer);
  else location.hash = '';
});
window.addEventListener('hashchange', route);
filterEl.addEventListener('input', function () { if (olderView) renderList(); });
searchEl.addEventListener('input', function () {
  if (!searchView) return;
  searchQ = String(searchEl.value == null ? '' : searchEl.value);
  clearTimeout(searchTimer); searchTimer = null;
  var q = searchQuery();
  searchGen++;      // an answer still in flight belongs to an older text
  if (q.length < 2) { searchGen++; searchState = null; searchDraw(); return; }      // too short: no request
  searchTimer = setTimeout(function () {
    searchTimer = null;
    if (!searchView) return;
    // the query in the hash (so Back from a result returns to the same results) without a new history entry
    try { if (typeof history !== 'undefined' && history.replaceState) history.replaceState(null, '', '#/search/' + encodeURIComponent(q)); } catch (e) {}
    searchRun(q);
  }, SEARCH_MS);
});

// the composer grows with its text; a prefill applied by route() calls it too
function growInput() {
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, window.innerHeight * 0.3) + 'px';
  sendLabel();
}
input.addEventListener('input', growInput);
input.addEventListener('input', function () { draftShown = null; draftPut(peer, input.value); });

// ---- @ path autocomplete: a token like "@src/a" lists the open session folder (the Files request) and a tap completes it ----
var AT_DEBOUNCE = 120, AT_CACHE_MS = 30000, AT_MAX = 8;
var atCache = Object.create(null), atSeq = 0, atTimer = null;
function atToken() {
  if (!isRemote() || !repoRec() || screen !== 'feed') return null;
  var v = String(input.value == null ? '' : input.value);
  var caret = typeof input.selectionStart === 'number' ? input.selectionStart : v.length;
  var m = /(^|\s)@([^\s@]*)$/.exec(v.slice(0, caret));
  if (!m) return null;
  var frag = m[2];
  if (frag.charAt(0) === '/' || frag.indexOf('\\') >= 0) return null;
  var parts = frag.split('/'), i;
  for (i = 0; i < parts.length; i++) if (parts[i] === '..') return null;
  var slash = frag.lastIndexOf('/');
  var dir = slash >= 0 ? frag.slice(0, slash) : '', prefix = slash >= 0 ? frag.slice(slash + 1) : frag;
  if (dir.indexOf('./') === 0) dir = dir.slice(2);
  return { at: m.index + m[1].length, frag: frag, dir: dir, prefix: prefix };
}
function atRender(tok, entries) {
  var el = $('atstrip'), prefix = tok.prefix.toLowerCase(), dirs = [], files = [], i, e, name;
  for (i = 0; i < entries.length; i++) {
    e = entries[i];
    if (!e || e.hidden) continue;
    name = String(e.name == null ? '' : e.name);
    if (name.toLowerCase().indexOf(prefix) !== 0) continue;
    (e.type === 'dir' ? dirs : files).push(e);
  }
  var list = dirs.concat(files).slice(0, AT_MAX);
  if (!list.length) { el.hidden = true; el.innerHTML = ''; return; }
  el.innerHTML = list.map(function (e) {
    var name = String(e.name == null ? '' : e.name), isDir = e.type === 'dir';
    var path = tok.dir ? tok.dir + '/' + name : name;
    return '<button type="button" class="atitem" data-atpath="' + escapeHtml(path) + '" data-attype="' + (isDir ? 'dir' : 'file') + '">' +
      escapeHtml(name) + (isDir ? '/' : '') + '</button>';
  }).join('');
  el.hidden = false;
}
function atHide() {
  atSeq++;
  if (atTimer !== null) { clearTimeout(atTimer); atTimer = null; }
  var el = $('atstrip');
  el.hidden = true; el.innerHTML = '';
}
function atReset() { atCache = Object.create(null); atHide(); }
function atUpdate() {
  var tok = atToken();
  if (!tok) { atHide(); return; }
  atSeq++;
  var seq = atSeq, rec = repoRec();
  if (atTimer !== null) clearTimeout(atTimer);
  atTimer = null;
  var key = peer + '\n' + rec.node + '\n' + rec.cwd + '\n' + tok.dir, hit = atCache[key];
  if (hit && Date.now() - hit.at < AT_CACHE_MS) { atRender(tok, hit.entries); return; }
  var dir = tok.dir;
  atTimer = setTimeout(function () {
    atTimer = null;
    if (seq !== atSeq) return;
    api('GET', '/v1/agentd/fs?node=' + encodeURIComponent(rec.node) + '&dir=' + encodeURIComponent(rec.cwd) + (dir ? '&path=' + encodeURIComponent(dir) : '')).then(function (r) {
      if (seq !== atSeq) return;
      if (!(r.status === 200 && r.body && r.body.ok !== false && Array.isArray(r.body.entries))) { atHide(); return; }
      atCache[key] = { at: Date.now(), entries: r.body.entries };
      atRender(tok, r.body.entries);
    });
  }, AT_DEBOUNCE);
}
function atComplete(path, type) {
  var tok = atToken();
  if (!tok) return;
  var v = String(input.value == null ? '' : input.value);
  var caret = typeof input.selectionStart === 'number' ? input.selectionStart : v.length;
  if (caret < tok.at + 1) return;
  var insert = '@' + path + (type === 'dir' ? '/' : ' ');
  input.value = v.slice(0, tok.at) + insert + v.slice(caret);
  var pos = tok.at + insert.length;
  try { input.selectionStart = pos; } catch (e) {}
  try { if (typeof input.setSelectionRange === 'function') input.setSelectionRange(pos, pos); } catch (e) {}
  growInput();
  if (type === 'dir') atUpdate(); else atHide();
}
input.addEventListener('input', function () { atUpdate(); });
$('atstrip').addEventListener('pointerdown', function (ev) { if (ev && ev.preventDefault) ev.preventDefault(); });
$('atstrip').addEventListener('mousedown', function (ev) { if (ev && ev.preventDefault) ev.preventDefault(); });
$('atstrip').addEventListener('click', function (ev) {
  var t = ev.target, b = t && t.closest ? t.closest('[data-atpath]') : null;
  if (!b) return;
  atComplete(b.getAttribute('data-atpath') || '', b.getAttribute('data-attype') === 'dir' ? 'dir' : 'file');
});
// Quick replies: one tap sends the short order. While there is a draft they dim and do nothing, so a tap never overwrites
// one; the row stays, so the composer does not change height while the owner types.
// "Perm given" grants authority, so a tap only fills the composer and the owner taps Send: a wrong tap gives nothing.
// A tap within a second of a chip send does nothing: the second tap of a double tap would send the order twice.
var quickSentAt = 0;
$('quick').addEventListener('pointerdown', function (ev) { if (ev && ev.preventDefault) ev.preventDefault(); });      // the keyboard stays as it is
$('quick').addEventListener('click', function (ev) {
  var t = ev.target, b = t && t.closest ? t.closest('[data-quick]') : null;
  if (!b || sending || input.value.trim() || staged.length || nowMs() - quickSentAt < 1000) return;
  input.value = b.getAttribute('data-quick');
  growInput();
  if (input.value === 'Perm given') return;
  quickSentAt = nowMs();
  composer.requestSubmit ? composer.requestSubmit() : $('send').click();
});
// Enter sends, Shift+Enter inserts a newline. Not while an IME (zh-TW, Japanese, ...) is composing:
// there Enter confirms the candidate.
input.addEventListener('keydown', function (ev) {
  if (ev.key !== 'Enter' || ev.shiftKey || ev.isComposing || ev.keyCode === 229) return;
  ev.preventDefault();
  composer.requestSubmit ? composer.requestSubmit() : $('send').click();
});

// ---- attachments: photo (shrunk here) or any file, uploaded raw, sent with the next message ----

var busyStaged = function () { return staged.some(function (c) { return c.state === 'prep' || c.state === 'up'; }); };
var stagedBytes = function () { return staged.reduce(function (n, c) { return n + (c.size || 0); }, 0); };

function renderStaged() {
  var el = $('staged');
  if (newScreen) { renderNewStaged(); return; }
  if (!staged.length) { el.hidden = true; el.innerHTML = ''; $('send').disabled = sending; sendLabel(); return; }
  el.hidden = false;
  el.innerHTML = stagedHtml();
  $('send').disabled = sending || busyStaged(); sendLabel();
  if (sendWhenReady && !busyStaged()) { sendWhenReady = false; composer.requestSubmit ? composer.requestSubmit() : $('send').click(); }
}
function stagedHtml() {
  return staged.map(function (c) {
    var st = c.state === 'prep' ? 'Preparing&hellip;' : c.state === 'up' ? 'Uploading&hellip;' : c.state === 'err' ? escapeHtml(c.err || 'failed') : '';
    return '<span class="chip ' + c.state + '">&#128206; <span class="nm">' + escapeHtml(c.name) + '</span>' +
      (c.size ? ' <span class="st">(' + escapeHtml(sizeLabel(c.size)) + ')</span>' : '') +
      (st ? ' <span class="st">' + st + '</span>' : '') +
      (c.state === 'err' ? '<button type="button" class="retry" data-retry="' + c.cid + '" aria-label="Retry ' + escapeHtml(c.name) + '">Retry</button>' : '') +
      '<button type="button" class="unstage" data-rm="' + c.cid + '" aria-label="Remove ' + escapeHtml(c.name) + '">&times;</button></span>';
  }).join('') + (staged.length > 1 ? '<span class="total">' + staged.length + ' files, ' + escapeHtml(sizeLabel(stagedBytes())) + ' of 25 MB</span>' : '');
}
// the New session form has its own chips box; only that box and the Start button change, the typed text stays
function startLabel() { return newBusy ? 'Starting...' : busyStaged() ? 'Uploading...' : 'Start session'; }
function renderNewStaged() {
  var box = $('newstaged'), b = $('newstart');
  if (box) { box.hidden = !staged.length; box.innerHTML = stagedHtml(); }
  if (b) { b.disabled = newBusy || busyStaged(); b.textContent = startLabel(); }
}

// Long edge <= MAX_EDGE, JPEG at JPEG_Q: a phone photo becomes a few hundred KB to ~2 MB, and the
// re-encode drops EXIF (GPS position, camera). -> Promise<Blob>
function shrinkImage(file) {
  return new Promise(function (resolve, reject) {
    function draw(src, w, h, done) {
      var s = Math.min(1, MAX_EDGE / Math.max(w, h));
      var cw = Math.max(1, Math.round(w * s)), ch = Math.max(1, Math.round(h * s));
      var c = document.createElement('canvas');
      c.width = cw; c.height = ch;
      var g = c.getContext('2d');
      g.fillStyle = '#fff'; g.fillRect(0, 0, cw, ch);    // transparent PNGs would turn black in a JPEG
      g.drawImage(src, 0, 0, cw, ch);
      if (done) done();
      c.toBlob(function (b) { if (b) resolve(b); else reject(new Error('could not encode the photo')); }, 'image/jpeg', JPEG_Q);
    }
    function viaImage() {
      var url = URL.createObjectURL(file), im = new Image();
      im.onload = function () { draw(im, im.naturalWidth || im.width, im.naturalHeight || im.height, function () { URL.revokeObjectURL(url); }); };
      im.onerror = function () { URL.revokeObjectURL(url); reject(new Error('this image cannot be read')); };
      im.src = url;
    }
    if (typeof createImageBitmap === 'function') {
      createImageBitmap(file).then(function (bmp) { draw(bmp, bmp.width, bmp.height, function () { if (bmp.close) bmp.close(); }); }, viaImage);
    } else viaImage();
  });
}

function photoName() {
  var d = new Date(), p = function (n) { return (n < 10 ? '0' : '') + n; };
  return 'photo-' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) + '.jpg';
}

// the same name twice (several photos in one second, several "image.jpg") gets -2, -3, ... in the chips
function uniqueName(name) {
  var taken = function (n) { return staged.some(function (c) { return c.name.toLowerCase() === n.toLowerCase(); }); };
  if (!taken(name)) return name;
  var dot = name.lastIndexOf('.'), base = dot > 0 ? name.slice(0, dot) : name, ext = dot > 0 ? name.slice(dot) : '';
  for (var i = 2; ; i++) if (!taken(base + '-' + i + ext)) return base + '-' + i + ext;
}

// shrink (images) or take as is, check the 25 MB total, upload raw; the chip shows each step.
// c.data keeps the prepared bytes while the chip is not uploaded, so Retry does not shrink again.
function runChip(c, gen) {
  var gone = function () { return gen !== stageGen || staged.indexOf(c) < 0; };
  var isImage = /^image\//.test(c.src.type || '');
  var prep = c.data ? Promise.resolve(c.data) : isImage ? shrinkImage(c.src) : Promise.resolve(c.src);
  c.state = c.data ? 'up' : 'prep'; c.err = ''; renderStaged();
  return prep.then(function (blob) {
    if (gone()) return;
    var others = stagedBytes() - (c.size || 0);
    if (others + blob.size > MAX_UPLOAD) {
      staged.splice(staged.indexOf(c), 1); renderStaged();
      toast('Attachment: too large, ' + c.name + ' would take the message over 25 MB (' + sizeLabel(others) + ' already attached)');
      return;
    }
    c.data = blob; c.size = blob.size; c.state = 'up'; renderStaged();
    return authed('POST', '/v1/upload?session=' + SESSION + '&name=' + encodeURIComponent(c.name), undefined, blob).then(function (r) {
      if (gone()) return;
      if (r.status !== 200) throw new Error(r.body && r.body.message ? r.body.message : r.status === 0 ? 'no connection' : 'upload failed (' + r.status + ')');
      c.blob = r.body.blob; c.size = r.body.size; c.state = 'ok'; c.data = null; renderStaged();
    });
  }).catch(function (e) {
    if (gone()) return;
    c.state = 'err'; c.err = e && e.message ? e.message : 'failed'; renderStaged();
  });
}

function queueChip(c) {
  var gen = stageGen;
  stageChain = stageChain.then(function () { return runChip(c, gen); });
}

function stage(files) {
  if (!(peer || newScreen && newDir !== null) || !files.length) return;
  files.forEach(function (file) {
    if (staged.length >= MAX_FILES) { toast('Attachment: at most ' + MAX_FILES + ' files per message'); return; }
    var isImage = /^image\//.test(file.type || '');
    // photos are counted after the shrink; anything else is checked now so an oversize file never starts uploading
    if (!isImage && stagedBytes() + (file.size || 0) > MAX_UPLOAD) {
      toast('Attachment: too large, ' + (file.name || 'file') + ' (' + sizeLabel(file.size || 0) + ') would take the message over 25 MB (' + sizeLabel(stagedBytes()) + ' already attached)');
      return;
    }
    var c = { cid: ++stageSeq, name: uniqueName(isImage ? photoName() : file.name || 'file'), size: isImage ? 0 : file.size || 0, state: 'prep', blob: '', data: null, err: '', src: file };
    staged.push(c);
    queueChip(c);
  });
  renderStaged();
}

function picked(ev) {
  var fl = ev.target && ev.target.files ? Array.prototype.slice.call(ev.target.files) : [];
  try { ev.target.value = ''; } catch (e) {}
  stage(fl);
}
$('photo').addEventListener('change', picked);
$('pick').addEventListener('change', picked);
$('camera').addEventListener('click', function () { $('photo').click(); });
$('attach').addEventListener('click', function () { $('pick').click(); });
$('staged').addEventListener('click', stagedClick);
function stagedClick(ev) {
  var t = ev.target || {}, ds = t.dataset || {};
  if (ds.rm || t.id === 'unstage') {
    // t.id === 'unstage' is the old single-attachment button: it removes everything staged
    staged = ds.rm ? staged.filter(function (c) { return String(c.cid) !== ds.rm; }) : [];
    sendWhenReady = false;
    renderStaged();
  } else if (ds.retry) {
    var c = staged.filter(function (x) { return String(x.cid) === ds.retry; })[0];
    if (c && c.state === 'err') { c.state = 'prep'; queueChip(c); renderStaged(); }
  }
}

// ---- outbox: a message is written to storage before any network call and removed only when the hub has it ----
// An iOS home screen app that goes to the home screen mid-send loses the fetch (the upload, the POST or only its answer). So Send does
// not post from the composer: it writes { id, to, text, from_session, created, attempts, state, files } to IndexedDB (Blobs fit there;
// localStorage for entries without raw files when IndexedDB is unavailable; memory only if neither works), clears the composer and lets
// outFlush() deliver it. id is the idempotency key of POST /v1/send: a retry of a request that did reach the hub gets the original answer
// and creates nothing (docs/DESIGN.md). Entries leave the outbox on a 200 or a final 4xx (state 'failed', with the hub's message);
// 0 / 5xx / 429 / 401 keep them and stop the pass, the 5th failed attempt makes them 'failed' (tap to retry, or discard).
var OUT_KEY = 'agentMeshOutbox.v1', OUT_DB = 'agentMeshOutbox', OUT_STORE = 'out';
var OUT_MAX_ATTEMPTS = 5, OUT_TIMER_MS = 15000, OUT_STUCK_MS = 60000, OUT_DONE_MS = 120000, OUT_KEEPALIVE_MAX = 60 * 1024, OUT_IDB_MS = 5000;
var outbox = [];               // entries the hub has not confirmed, oldest first (memory is the working copy, storage the mirror)
var outDone = [];              // confirmed entries { id, to, text, files, created, msg_id, at } shown until the thread lists them
var outGen = 0;                // a pass of an older generation (superseded by a resume) must not touch the entries any more
var outFlushing = null, outFlushAt = 0, outTimer = null;
var outDb = null;              // Promise<IDBDatabase | null>
var outLs = false;             // localStorage holds (or held) entries

function outId() {
  var a = new Uint8Array(16);
  crypto.getRandomValues(a);
  var s = 'ob-';
  for (var i = 0; i < a.length; i++) s += (a[i] < 16 ? '0' : '') + a[i].toString(16);
  return s;
}

function outOpen() {
  if (outDb) return outDb;
  outDb = new Promise(function (resolve) {
    try {
      if (typeof indexedDB === 'undefined' || !indexedDB) { resolve(null); return; }
      var rq = indexedDB.open(OUT_DB, 1);
      rq.onupgradeneeded = function () { try { rq.result.createObjectStore(OUT_STORE, { keyPath: 'id' }); } catch (e) {} };
      var timer = setTimeout(function () { resolve(null); }, OUT_IDB_MS);      // an open that never answers (iOS has hung here): localStorage / memory take over
      rq.onsuccess = function () { clearTimeout(timer); resolve(rq.result); };
      rq.onerror = function () { clearTimeout(timer); resolve(null); };
      rq.onblocked = function () { clearTimeout(timer); resolve(null); };
    } catch (e) { resolve(null); }
  });
  return outDb;
}
// one transaction; fn(store) -> request. A connection that iOS closed while the app slept is opened again once.
function outIdb(mode, fn, retried) {
  return outOpen().then(function (db) {
    if (!db) throw new Error('no IndexedDB');
    return new Promise(function (resolve, reject) {
      var rq, tx;
      try { tx = db.transaction(OUT_STORE, mode); rq = fn(tx.objectStore(OUT_STORE)); } catch (e) { reject(e); return; }
      var timer = setTimeout(function () { reject(new Error('IndexedDB timed out')); }, OUT_IDB_MS);
      tx.oncomplete = function () { clearTimeout(timer); resolve(rq ? rq.result : undefined); };
      tx.onerror = tx.onabort = function () { clearTimeout(timer); reject(tx.error || new Error('IndexedDB failed')); };
    });
  }).catch(function (e) {
    if (retried) throw e;
    return outOpen().then(function (db) {
      if (!db) throw e;
      outDb = null;                              // reopen
      return outIdb(mode, fn, true);
    });
  });
}
// what is stored: no transient fields
function outRec(e) {
  return { id: e.id, to: e.to, text: e.text, from_session: e.from_session, created: e.created, attempts: e.attempts, state: e.state, err: e.err || '',
    files: e.files.map(function (f) { return { name: f.name, size: f.size || 0, blob: f.blob || '', data: f.data || null }; }) };
}
function outLsWrite() {
  var list = outbox.filter(function (e) { return !e.files.some(function (f) { return !f.blob; }); }).map(outRec);      // raw bytes do not fit in localStorage
  try {
    if (!list.length && !outLs) return true;
    localStorage.setItem(OUT_KEY, JSON.stringify(list));
    outLs = list.length > 0;
    return true;
  } catch (e) { return false; }
}
// -> Promise<'idb' | 'ls' | 'mem'>: where the entry is kept now. Never rejects.
function outSave(e) {
  return outIdb('readwrite', function (st) { return st.put(outRec(e)); }).then(function () { return 'idb'; }, function () {
    if (!e.files.some(function (f) { return !f.blob; }) && outLsWrite()) return 'ls';
    return 'mem';
  }).catch(function () { return 'mem'; });
}
function outDrop(id) {
  var p = outIdb('readwrite', function (st) { return st['delete'](id); }).catch(function () {});
  if (outLs) outLsWrite();
  return p;
}
function outNorm(r) {
  if (!r || typeof r.id !== 'string' || typeof r.to !== 'string' || typeof r.text !== 'string' || !Array.isArray(r.files)) return null;
  return { id: r.id, to: r.to, text: r.text, from_session: typeof r.from_session === 'string' && r.from_session ? r.from_session : SESSION, created: Number(r.created) || 0,
    attempts: Number(r.attempts) || 0, state: r.state === 'failed' ? 'failed' : 'sending', err: typeof r.err === 'string' ? r.err : '',
    files: r.files.filter(function (f) { return f && typeof f.name === 'string'; }).map(function (f) { return { name: f.name, size: Number(f.size) || 0, blob: typeof f.blob === 'string' ? f.blob : '', data: f.data || null }; }) };
}
// at start: read what an earlier run left behind (IndexedDB first, then localStorage) and merge it with what was added meanwhile
function outLoad() {
  var found = [];
  var fromIdb = outIdb('readonly', function (st) { return st.getAll(); }).then(function (rows) { (rows || []).forEach(function (r) { found.push(r); }); }, function () {});
  return fromIdb.then(function () {
    try {
      var raw = localStorage.getItem(OUT_KEY);
      if (raw) { outLs = true; (JSON.parse(raw) || []).forEach(function (r) { found.push(r); }); }
    } catch (e) {}
    found.forEach(function (r) {
      var e = outNorm(r);
      if (e && !outbox.some(function (x) { return x.id === e.id; })) outbox.push(e);
    });
    outbox.sort(function (a, b) { return a.created - b.created; });
    outRender();
  }).catch(function () {});
}
var outReady = outLoad();

function outAdd(e) {
  e.hold = true;      // a running pass must not send it before the write is durable
  outbox.push(e);
  return outSave(e).then(function (where) { e.hold = false; return where; });
}
function outShown(list) {
  var t = Date.now(), known = {};
  (list || []).forEach(function (x) { if (x.idem) known[x.idem] = true; });
  outDone = outDone.filter(function (d) { return t - d.at < OUT_DONE_MS && !known[d.id]; });
  return outbox.concat(outDone).filter(function (o) { return o.to === peer && !known[o.id]; }).sort(function (a, b) { return a.created - b.created; });
}
function outRender() { if (peer && screen === 'feed') { lastSig = ''; renderPeer(); } }
// the thread lists a message with the key of an entry: the hub has it, the entry (waiting for a lost answer) can go
function outReconcile(list) {
  var known = {}, changed = false;
  (list || []).forEach(function (x) { if (x.idem) known[x.idem] = true; });
  outbox.filter(function (e) { return known[e.id] && !e.busy; }).forEach(function (e) {
    outbox.splice(outbox.indexOf(e), 1); outDrop(e.id); changed = true;
  });
  return changed;
}
function outHtml(o) {
  var n = o.files ? o.files.length : 0;
  var body = escapeHtml((o.text || '') + (n ? (o.text ? '\n' : '') + '[' + n + ' file' + (n === 1 ? '' : 's') + ']' : ''));
  var meta;
  if (o.state === 'failed') {
    meta = '<button type="button" class="outbtn" data-outretry="' + escapeHtml(o.id) + '">failed &mdash; tap to retry</button>' +
      '<button type="button" class="outbtn" data-outdiscard="' + escapeHtml(o.id) + '">discard</button>' + (o.err ? ' <span class="bad">' + escapeHtml(short(o.err, 160)) + '</span>' : '');
  } else if (o.state === 'sent') meta = escapeHtml(clock(o.created)) + ' &middot; sent';
  else {
    // a phone with no network says so, instead of pretending a request is in flight
    var off = netDown();
    meta = escapeHtml(clock(o.created)) + ' &middot; ' + (off ? 'queued &middot; will send when online' : 'sending&hellip;' + (o.attempts ? ' (retrying)' : ''));
  }
  return '<div class="bubble out pend" data-pend="' + escapeHtml(o.id) + '">' + body + '</div><div class="meta out">' + meta + '</div>';
}

function outRetryable(st) { return st === 0 || st === -1 || st === 401 || st === 408 || st === 425 || st === 429 || st >= 500; }
function outErr(r) { return r.status === -1 ? fatal || 'cannot reach the hub' : r.status === 404 ? 'not found' + (r.body && r.body.message ? ': ' + r.body.message : '') : r.body && r.body.message ? r.body.message : r.status === 0 ? 'no connection' : 'error ' + r.status; }

function outConfirm(e, body) {
  var i = outbox.indexOf(e);
  if (i >= 0) outbox.splice(i, 1);
  outDrop(e.id);
  outDone.push({ id: e.id, to: e.to, text: e.text, files: e.files, created: e.created, state: 'sent', attempts: 0, msg_id: body && body.msg_id, at: Date.now() });
  lastSig = ''; tick();      // the thread (and the home list) show the hub's copy; the 'sent' bubble stands in until then
}
function outFail(e, msg, final) {
  e.busy = false; e.err = msg;
  if (final) e.state = 'failed';
  else if (++e.attempts >= OUT_MAX_ATTEMPTS && !netDown()) e.state = 'failed';      // a phone with no network keeps the message queued
  if (e.state === 'failed') toast('Not sent: ' + msg);
  return outSave(e);
}
function outUpload(e) {
  var p = Promise.resolve(null);
  e.files.forEach(function (f) {
    if (f.blob || !f.data) return;
    p = p.then(function (bad) {
      if (bad) return bad;
      return authed('POST', '/v1/upload?session=' + encodeURIComponent(e.from_session) + '&name=' + encodeURIComponent(f.name), undefined, f.data).then(function (r) {
        if (r.status !== 200) return r;
        f.blob = r.body.blob; f.size = r.body.size || f.size;      // f.data stays until the hub has the message: it may have to go up again
        return outSave(e).then(function () { return null; });
      });
    });
  });
  return p;
}
// one entry: upload what is not up, then POST /v1/send. -> Promise<boolean>: false stops the pass (the hub or the network is not there)
function outSend(e, gen, reup) {
  e.busy = true;
  if (e.files.some(function (f) { return !f.blob && !f.data; })) return outFail(e, 'an attachment is missing on this phone: attach it again', true).then(function () { return true; });
  return outUpload(e).then(function (bad) {
    if (bad) return bad;
    var body = { to: e.to, text: e.text, from_session: e.from_session, idempotency_key: e.id };
    if (e.files.length) body.files = e.files.map(function (f) { return { name: f.name, blob: f.blob }; });
    var small = JSON.stringify(body).length <= OUT_KEEPALIVE_MAX;
    return authed('POST', '/v1/send', body, undefined, small ? { keepalive: true } : undefined);
  }).then(function (r) {
    var live = gen === outGen && outbox.indexOf(e) >= 0;
    if (r.status === 200) { if (outbox.indexOf(e) >= 0) outConfirm(e, r.body); return gen === outGen; }
    if (!live) return false;      // an answer for a pass a resume replaced: the new pass owns the entry
    if (r.status === 400 && r.body && r.body.error === 'bad_files') {
      // an uploaded id the hub no longer has (it restarted, or the hour is up): send the kept bytes again
      var redo = e.files.filter(function (f) { return f.blob && f.data; });
      if (redo.length && !reup) { redo.forEach(function (f) { f.blob = ''; }); return outSend(e, gen, true); }
      return outFail(e, 'an attachment is no longer on the hub and was not kept on this phone: attach it again', true).then(function () { return true; });
    }
    if (r.status === 409 && r.body && r.body.error === 'ambiguous') {
      var cands = Array.isArray(r.body.candidates) ? r.body.candidates.filter(function (c) { return c && typeof c.conversation_id === 'string'; }) : [];
      if (e.to === peer && screen === 'feed' && !pick && cands.length) {
        e.busy = false; e.hold = true; pick = { id: e.id, to: e.to, cands: cands };      // held: no pass sends it until the owner picks
        outRender();
        return true;
      }
      return outFail(e, 'several sessions share this name: open the one you want and send again', true).then(function () { return true; });
    }
    if (outRetryable(r.status)) return outFail(e, outErr(r), false).then(function () { return false; });
    return outFail(e, outErr(r), true).then(function () { return true; });
  });
}
function outPass(gen) {
  var tried = {};
  function next() {
    if (gen !== outGen) return null;
    var e = outbox.filter(function (x) { return x.state === 'sending' && !x.hold && !tried[x.id]; })[0];
    if (!e) return null;
    tried[e.id] = 1;
    outRender();
    return outSend(e, gen, false).then(function (go) { outRender(); return go ? next() : null; });
  }
  return Promise.resolve(next());
}
// single flight, oldest first. force (a resume: the fetches of a suspended page never answer): start a new pass at once, the old one is dropped.
function outFlush(force) {
  if (outFlushing && !force && Date.now() - outFlushAt < OUT_STUCK_MS) return outFlushing;
  outGen++;
  var gen = outGen;
  outbox.forEach(function (e) { e.busy = false; });
  outFlushAt = Date.now();
  var run = outReady.then(function () { return outPass(gen); }).catch(function () {}).then(function () {
    if (outFlushing === run) { outFlushing = null; outbox.forEach(function (e) { e.busy = false; }); }
    outTimerSet();
  });
  outFlushing = run;
  return run;
}
// a modest timer while entries wait and the page is visible (resume / online / submit trigger the rest)
function outTimerSet() {
  if (outTimer !== null) { clearTimeout(outTimer); outTimer = null; }
  if (document.hidden || !outbox.some(function (e) { return e.state === 'sending'; })) return;
  outTimer = setTimeout(function () { outTimer = null; outFlush(); }, OUT_TIMER_MS);
}
function outRetry(id) {
  var e = outbox.filter(function (x) { return x.id === id; })[0];
  if (!e) return;
  e.state = 'sending'; e.attempts = 0; e.err = '';
  outSave(e); outRender(); outFlush();
}
// the text goes back into an empty composer: nothing the owner wrote is thrown away unseen
function outDiscard(id) {
  var e = outbox.filter(function (x) { return x.id === id; })[0];
  if (!e) return;
  outbox.splice(outbox.indexOf(e), 1);
  outDrop(id);
  if (e.to === peer && !input.value.trim() && e.text) { input.value = e.text; draftPut(peer, e.text); }
  outRender();
}

composer.addEventListener('submit', function (ev) {
  ev.preventDefault();
  var text = input.value.trim();
  if ((!text && !staged.length) || !peer || sending) return;
  if (pick) { toast('Choose a session first'); return; }
  if (busyStaged()) { sendWhenReady = true; toast('Sending when the uploads are done'); return; }
  if (staged.some(function (c) { return c.state === 'err'; })) { toast('Remove or retry the attachment that failed first'); return; }
  if (freshAtLine()) { view.scrollTop = view.scrollHeight; fresh.top = -1; }      // parked at "new since": show what he sends
  var resume = resumeInfo(peer);
  if (resume && (resume.kind === 'idle' || resume.kind === 'stopped')) {      // offline peer whose conversation an agentd owns: it runs the turn, not the outbox
    if (staged.length) { toast('Attachments cannot be sent to a session that has to be resumed. Remove them first.'); return; }
    if (resume.kind === 'stopped') agentdResumeSend(resume, text); else agentdSendNow(resume, text);
    return;
  }
  delete intAt[peer];             // a new turn from this phone counts as busy again, whatever the hub still says
  var sent = staged.slice();      // a file added while this is written is not part of it: only these chips go away
  var entry = { id: outId(), to: peer, text: text, from_session: SESSION, created: Date.now(), attempts: 0, state: 'sending', err: '',
    files: sent.map(function (c) { return { name: c.name, size: c.size || 0, blob: c.blob || '', data: c.blob ? null : c.data || null }; }) };
  sending = true; $('send').disabled = true;
  outAdd(entry).then(function (where) {
    sending = false;
    // the message is in the outbox now (not lost, whatever happens to the app): the composer is free again
    sentClear(entry.to, text);
    staged = staged.filter(function (c) { return sent.indexOf(c) < 0; });
    if (!staged.length) stageGen++;
    renderStaged(); outRender();
    if (where === 'mem') toast('Could not save the message on this phone: it is kept in memory only and is lost if the app closes before it is sent');
    outFlush();
  });
});
if (typeof window !== 'undefined' && window.addEventListener) window.addEventListener('online', function () { outFlush(true); if (typeof tick === 'function') tick(); });

// Remote origin (passkey session cookie): sign out
// The button lives in the home footer (renderList), away from the header taps; a confirm guards a stray tap.
function signOut() {
  if (!confirm('Sign out of Mesh chat?')) return;
  drafts = {}; draftSave();
  // the cache goes before the POST: a signed-out phone must not show cached threads (and the wait is short)
  signedOut = true;      // a tick that is still in flight must not write the cache again
  Promise.race([offlineClear(), new Promise(function (ok) { setTimeout(ok, 1000); })]).then(function () {
    return api('POST', '/chat/logout', {});
  }).then(function () { return offlineClear(); }).then(function () { location.href = '/chat/login'; });
}

// ---- notifications (Web Push; needs https and, on iOS 16.4+, the app added to the Home Screen) ----

var bell = $('bell');
var nav = typeof navigator !== 'undefined' ? navigator : null;
var pushSub = null;
function pushSupported() {
  return !!nav && 'serviceWorker' in nav && typeof PushManager !== 'undefined' && typeof Notification !== 'undefined' && (typeof window === 'undefined' || window.isSecureContext !== false);
}
function isIos() { return !!nav && /iPad|iPhone|iPod/.test(nav.userAgent || ''); }
function isStandalone() { return !!nav && (nav.standalone === true || (typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(display-mode: standalone)').matches)); }
function showBell() { bell.hidden = !nav; bell.innerHTML = pushSub ? '&#128276;' : '&#128277;'; bell.title = pushSub ? 'Notifications on (tap to turn off)' : 'Turn on notifications'; showScope(); }
// Notify for: all sessions (finished / needs you, whoever started the work) or only the ones this phone messaged; kept on the hub
var scopeBtn = $('scope'), notifyScope = null;
var SCOPE_TEXT = { all: 'all sessions', mine: 'only sessions I messaged' };
function showScope() {
  scopeBtn.hidden = !(nav && pushSub && notifyScope);
  scopeBtn.textContent = notifyScope === 'mine' ? 'Mine' : 'All';
  scopeBtn.title = 'Notify for: ' + (SCOPE_TEXT[notifyScope] || '') + ' (tap to change)';
  showMute();
}
function loadScope() {
  return authed('GET', '/v1/chat/push/prefs?session=' + SESSION).then(function (r) {
    if (r.status !== 200) return;
    if (SCOPE_TEXT[r.body.scope]) notifyScope = r.body.scope;
    if (Array.isArray(r.body.muted) && r.body.muted.every(function (k) { return typeof k === 'string'; })) mutedKeys = r.body.muted;
    showScope();
  }, function () {});
}
// Per-session mute (hub/notify.js): the hub sends no push for a muted session except a blocking ask. Blocking asks ignore it.
var muteBtn = $('mute'), mutedKeys = [], stopBtn = $('stopturn'), repoBtn = $('repobtn'), exportBtn = $('exportbtn'), mcfgBtn = $('mcfgbtn'), mcfgPanel = $('mcfgpanel'), nameBtn = $('namebtn');
// Changes: the thread header opens the git status of the open session's folder, when that folder is known to this node.
function repoSync() {
  var rec = peerRec(peer);
  repoBtn.hidden = !(isRemote() && peer && screen === 'feed' && rec && rec.node && rec.cwd);
  repoBtn.textContent = 'Changes';      // the text stays for the label; the header shows an icon (CSS)
  repoBtn.title = 'Changes in this session folder';
}
// Export: the same header saves the open thread as redacted Markdown (GET /v1/chat/export).
function exportSync() {
  if (!exportBtn) return;
  exportBtn.hidden = !(isRemote() && peer && screen === 'feed');
  exportBtn.textContent = 'Export';
  exportBtn.title = 'Export this thread';
}
// "Name": a display name for the open session, kept by the hub per conversation; the address does not change.
function nameSync() {
  var rec = peerRec(peer);
  nameBtn.hidden = !(isRemote() && peer && screen === 'feed' && rec && rec.conversation_id);
  nameBtn.textContent = 'Name';
  nameBtn.title = 'Give this session a display name';
}
nameBtn.addEventListener('click', function () {
  var at = peer, rec = peerRec(at);
  if (nameBtn.hidden || !rec) return;
  var name = prompt('Display name (empty = ' + rec.session + ')', rec.display_name || '');
  if (name === null) return;
  authed('POST', '/v1/chat/alias', { session: SESSION, peer: at, name: name }).then(function (r) {
    if (r.status !== 200) throw new Error(r.body && r.body.message ? String(r.body.message) : 'Name: failed');
    peers.forEach(function (p) { if (p && p.conversation_id === rec.conversation_id) p.display_name = r.body.name; });
    if (peer === at && screen === 'feed') renderThread(true);
  }).catch(function (e) { toast(e.message); });
});
// The response is raw text with a content-disposition filename; an error is JSON like the other calls. A stale
// token registers again once and retries, the way authed() does.
function exportFetch(p) {
  var path = '/v1/chat/export?session=mobile&peer=' + encodeURIComponent(p);
  var go = function () {
    return fetch(path, { headers: authHeaders(), cache: 'no-store' }).then(function (res) {
      return res.text().then(function (text) {
        var cd = res.headers && res.headers.get ? String(res.headers.get('content-disposition') || '') : '';
        var m = /filename="([^"]*)"/.exec(cd);
        var body;
        if (res.status !== 200) { try { body = JSON.parse(text); } catch (e) { body = {}; } }
        return { status: res.status, text: text, filename: m ? m[1] : 'thread.md', body: body };
      });
    }, function () { return { status: 0, text: '', filename: 'thread.md', body: {} }; });
  };
  var first = creds.token ? go() : register().then(function (ok) { return ok ? go() : { status: -1, text: '', filename: 'thread.md', body: {} }; });
  return first.then(function (r) {
    var b = r.body || {};
    var stale = r.status === 401 && b.error !== 'approval_refused' || r.status === 404 && b.error === 'unknown_session' || r.status === 409 && b.error === 'superseded';
    if (!stale) return r;
    return register().then(function (ok) { return ok ? go() : { status: -1, text: '', filename: 'thread.md', body: {} }; });
  });
}
// Model / effort of the open thread, for a session an agentd started: a chip in the header ("opus · high", "default"), and for
// a headless one a panel with the two selects and Save (POST /v1/agentd/configure; it applies from the next message). A window
// session's claude is already running: its chip is read-only (/model and /effort at the machine).
function mcfgClose() {
  mcfg.open = false; mcfg.peer = '';
  mcfgPanel.hidden = true; mcfgPanel.innerHTML = '';
}
function mcfgTarget() {
  if (!(isRemote() && peer && screen === 'feed')) return null;
  var t = stopTarget();
  return t && t.s ? t : null;
}
function mcfgSync() {
  var base = isRemote() && peer && screen === 'feed';
  var t0 = base ? stopTarget() : null;
  if (t0 && stopT.node !== t0.node) { stopT.node = t0.node; stopT.list = null; stopT.at = 0; stopT.err = false; }
  if (t0 && (stopT.list === null || Date.now() - stopT.at > 15000) && !stopT.loading) {
    stopT.loading = true;
    var node = t0.node, p0 = peer;
    api('GET', '/v1/agentd/sessions?node=' + encodeURIComponent(node)).then(function (r) {
      stopT.list = r.status === 200 ? r.body.sessions || [] : [];
      stopT.err = r.status !== 200;
      stopT.at = Date.now();
      stopT.loading = false;
      stopSync(); mcfgSync();
      loadPend(true);
      // the resume banner depends on this list, and it only matters for an offline peer
      if (peer === p0 && screen === 'feed' && peerRec(peer) && !peerRec(peer).online) renderThread();
    }, function () {
      if (stopT.list === null) stopT.list = [];      // nothing known: the banner says the list could not be loaded (the mesh send stays)
      stopT.err = true; stopT.loading = false; stopT.at = Date.now();
      loadPend(true);
      if (peer === p0 && screen === 'feed' && peerRec(peer) && !peerRec(peer).online) renderThread();
    });
  }
  var s = t0 && stopT.list !== null ? t0.s : null;
  if (!s) { mcfgBtn.hidden = true; if (mcfg.open) mcfgClose(); return; }
  var ro = s.mode !== 'headless';
  mcfgBtn.hidden = false;
  mcfgBtn.textContent = modelEffortLabel(s);
  mcfgBtn.className = ro ? 'ro' : '';
  mcfgBtn.title = ro ? 'Change at the machine (/model, /effort)' : 'Model and effort: tap to change (applies from the next message)';
  if (mcfg.open && (ro || mcfg.peer !== peer)) mcfgClose();
}
function mcfgOpen(s) {
  mcfg.open = true; mcfg.peer = peer; mcfg.busy = false;
  mcfgPanel.innerHTML = modelSelectHtml('mcfgmodel', 'mcfgmodelother', modelSelOf(s.model), s.model || '') + effortSelectHtml('mcfgeffort', s.effort || '') +
    '<button class="startbtn" id="mcfgsave" type="button">Save</button>' +
    '<div class="hint">Applies from the next message to this session (a run in progress keeps its settings).</div>';
  mcfgPanel.hidden = false;
  $('mcfgmodel').addEventListener('change', function () { modelOtherToggle('mcfgmodel', 'mcfgmodelother'); });
  $('mcfgsave').addEventListener('click', mcfgSave);
}
function mcfgSave() {
  var t = mcfgTarget();
  if (!t || mcfg.busy || t.s.mode !== 'headless') return;
  var model = modelValue('mcfgmodel', 'mcfgmodelother'), effort = $('mcfgeffort').value;
  var s = t.s, p = peer;
  mcfg.busy = true; $('mcfgsave').disabled = true;
  api('POST', '/v1/agentd/configure', { node: t.node, id: s.id, model: model || null, effort: effort || null }).then(function (r) {
    mcfg.busy = false;
    if (r.status === 200) {
      s.model = model || null; s.effort = effort || null;
      toast('Saved. It applies with the next message.');
      if (peer === p) mcfgClose();
      stopT.at = 0; mcfgSync(); ctl.at = 0; refreshCtl();
      return;
    }
    toast(r.body && (r.body.message || r.body.error) ? r.body.message || r.body.error : 'Could not save (' + r.status + ')');
    if (mcfg.open && $('mcfgsave')) $('mcfgsave').disabled = false;
  }, function () { mcfg.busy = false; toast('Could not save'); if (mcfg.open && $('mcfgsave')) $('mcfgsave').disabled = false; });
}
mcfgBtn.addEventListener('click', function () {
  var t = mcfgTarget();
  if (mcfgBtn.hidden || !t) return;
  if (t.s.mode !== 'headless') { toast('Change at the machine (/model, /effort)'); return; }
  if (mcfg.open && mcfg.peer === peer) { mcfgClose(); return; }
  mcfgOpen(t.s);
});
function showMute() {
  var on = !!peer && mutedKeys.indexOf(peer) >= 0;
  muteBtn.hidden = !(nav && pushSub && peer && screen === 'feed');      // a thread only, never the list, the Inbox or the agent screens
  muteBtn.textContent = on ? 'Muted' : 'Mute';
  muteBtn.className = on ? 'on' : '';
  muteBtn.title = on ? 'Notifications from this session are muted (tap to unmute)' : 'Mute notifications from this session (blocking questions still come through)';
  repoSync(); exportSync(); nameSync(); mcfgSync(); moreSync();
}
// "..." in a thread header opens the less used buttons; a muted thread says so on the button itself
var moreBtn = $('more'), moreOpen = false, moreAt = '';
function moreSync() {
  var head = document.querySelector ? document.querySelector('header') : null;
  if (!moreBtn) return;
  var on = isRemote() && !!peer && screen === 'feed', muted = !muteBtn.hidden && muteBtn.className === 'on';
  if (moreAt !== location.hash) { moreAt = location.hash; moreOpen = false; }
  moreBtn.hidden = !on;
  moreBtn.textContent = muted ? 'Muted' : '\u22ef';
  moreBtn.className = muted ? 'on' : '';
  moreBtn.title = muted ? 'This session is muted: tap for more actions' : 'More actions';
  if (moreBtn.setAttribute) moreBtn.setAttribute('aria-expanded', on && moreOpen ? 'true' : 'false');
  if (head) head.className = on ? (moreOpen ? 'th open' : 'th') : '';
}
if (moreBtn && moreBtn.addEventListener) {
  moreBtn.addEventListener('click', function () { moreOpen = !moreOpen; moreSync(); });
  [scopeBtn, muteBtn, repoBtn, exportBtn, nameBtn, mcfgBtn].forEach(function (b) { b.addEventListener('click', function () { moreOpen = false; moreSync(); }); });
}
repoBtn.addEventListener('click', function () {
  if (repoBtn.hidden || !peer) return;
  location.hash = '#/peer/' + encodeURIComponent(peer) + '/changes';
});
var exportBusy = false;
function exportSave(text, filename) {
  var blob = new Blob([text], { type: 'text/markdown' });
  if (isStandalone()) { fileOpen(blob, filename); return; }
  fileSave(blob, filename);
  toast('Exported');
}
exportBtn.addEventListener('click', function () {
  if (!exportBtn || exportBtn.hidden || !peer || exportBusy) return;
  exportBusy = true;
  exportFetch(peer).then(function (r) {
    if (r.status !== 200) { toast(r.body && r.body.message || 'Could not export (' + r.status + ')'); return; }
    var text = r.text, filename = r.filename;
    var nav = typeof navigator !== 'undefined' ? navigator : null;
    if (nav && nav.share && typeof File === 'function' && nav.canShare) {
      try {
        var file = new File([text], filename, { type: 'text/markdown' });
        if (nav.canShare({ files: [file] })) return nav.share({ files: [file], title: filename }).then(function () {}, function (err) {
          if (!err || err.name !== 'AbortError') exportSave(text, filename);      // a share needs the download fallback only when it fails
        });
      } catch (e) { /* fall through to the text share or the download */ }
    }
    if (nav && nav.share) return nav.share({ title: filename, text: text }).then(function () {}, function (err) {
      if (!err || err.name !== 'AbortError') exportSave(text, filename);
    });
    exportSave(text, filename);
  }).then(function () { exportBusy = false; }, function () { exportBusy = false; });
});
muteBtn.addEventListener('click', function () {
  if (!peer || muteBtn.hidden) return;
  var p = peer, before = mutedKeys.slice(), on = mutedKeys.indexOf(p) < 0;
  mutedKeys = on ? mutedKeys.concat([p]) : mutedKeys.filter(function (k) { return k !== p; });
  showMute();
  authed('POST', '/v1/chat/push/mute', { session: SESSION, peer: p, on: on }).then(function (r) {
    if (r.status !== 200) throw new Error(r.body && r.body.message ? String(r.body.message) : 'Mute setting: failed');
    if (Array.isArray(r.body.muted)) mutedKeys = r.body.muted.filter(function (k) { return typeof k === 'string'; });
    showMute();
    toast((on ? 'Muted ' : 'Unmuted ') + String(p.split('/').pop()));
  }).catch(function (e) {
    mutedKeys = before; showMute();
    toast(e && e.message ? e.message : 'Mute setting: failed');
  });
});
// Stop this turn (POST /v1/agentd/interrupt): a thread header button while the open session is busy and it is a headless
// session an agentd started. The hub keeps a killed turn "busy" for up to 3 minutes (the run's hooks never report idle),
// so a successful interrupt is remembered for 3 minutes and keeps the button hidden until a new message is sent.
function turnBusy() {
  if (!peer) return false;
  if (intAt[peer] && Date.now() - intAt[peer] < 180000) return false;
  return actStatus === 'busy' || !!(sess[peer] && sess[peer].status === 'busy');
}

// A message to an offline peer whose conversation an agentd owns goes to that agentd (which runs claude -p --resume),
// not to the mesh outbox: an idle session takes it at once, a stopped one is resumed first. Without a matching session
// in the node's list (agentd offline, or the session is gone) the ordinary outbox path stays.
// -> { node, s, kind: 'idle'|'stopped'|'failed'|'unknown' } | null
function resumeInfo(peer) {
  if (!(isRemote() && peer && screen === 'feed')) return null;
  var pr = peerRec(peer);
  if (!pr || pr.online || isPoller(peer)) return null;
  var list = stopT.node === pr.node ? stopT.list : null;
  if (list === null) return null;      // not known yet: keep the ordinary path
  var t = stopTarget();
  var s = t && t.node === pr.node ? t.s : null;
  if (!s) return { node: pr.node, s: null, kind: 'unknown' };
  var st = s.status;
  if (st === 'stopped') return { node: pr.node, s: s, kind: 'stopped' };
  if (st === 'failed') return { node: pr.node, s: s, kind: 'failed' };
  if (st === 'idle' || st === 'limited' || st === 'starting' || st === 'running' || st === 'exited') return { node: pr.node, s: s, kind: 'idle' };
  return { node: pr.node, s: null, kind: 'unknown' };
}

function resumeBannerHtml() {
  var r = resumeInfo(peer);
  if (!r) return '';
  if (r.kind === 'idle') {
    if (r.s && (r.s.status === 'running' || r.s.status === 'starting')) return '<div class="banner">Session is busy: your message is queued and sent when it is free</div>';
    return '<div class="banner">Idle session: sending resumes it here (claude -p --resume)</div>';
  }
  if (r.kind === 'stopped') return '<div class="banner">This session was stopped. <button class="startbtn" data-resume="1" type="button">Resume</button> Its conversation waits at the machine (/resume).</div>';
  if (r.kind === 'failed') return '<div class="banner">This session never started; start a new one.</div>';
  if (!stopT.err) return '';      // a list that loaded without this session is an ordinary offline peer, not a broken agentd
  return '<div class="banner">This session cannot be resumed from this phone: agentd on ' + escapeHtml(r.node) + ' is not reachable. A message waits until it is open at the machine (/resume).</div>';
}

function sendLabel() {
  var r = peer ? resumeInfo(peer) : null;
  var rs = !!(r && (r.kind === 'idle' || r.kind === 'stopped') && String(input.value || '').trim());
  var sb = $('send');
  $('quick').className = String(input.value || '').trim() || (typeof staged !== 'undefined' && staged.length) ? 'off' : '';
  if (!sb || !sb.classList || !sb.setAttribute) return;      // a bare element (tests) has no class list
  sb.setAttribute('aria-label', rs ? 'Resume and send' : 'Send'); sb.title = rs ? 'Resume and send' : 'Send'; sb.classList.toggle('resume', rs);
  sb.classList.toggle('notext', !String(input.value || '').trim() && !(typeof staged !== 'undefined' && staged.length));
}

function resumeDone() { sending = false; $('send').disabled = false; }
function sentClear(to, text) {
  if (peer === to && input.value.trim() === text) { input.value = ''; input.style.height = 'auto'; draftPut(to, ''); atReset(); }
  else if (draftGet(to).trim() === text) draftPut(to, '');      // the owner moved on: only that thread's stored draft goes
}

function agentdSendNow(r, text) {
  var p = peer;
  sending = true; $('send').disabled = true;
  controlCall('POST', '/v1/agentd/send', { node: r.node, id: r.s.id, text: text }).then(function (res) {
    resumeDone();
    if (res.status === 200) {
      sentClear(p, text);
      toast('Sent. Resuming...');
      stopT.at = 0;
      loadPend(true);
      if (peer) renderThread(true);
      return;
    }
    if (!res.hinted) toast(res.body && res.body.message ? res.body.message : 'Could not send (' + res.status + ')');
  }, function () { resumeDone(); toast('Could not send'); });
}

function agentdResumeSend(r, text) {
  var p = peer;
  sending = true; $('send').disabled = true;
  controlCall('POST', '/v1/agentd/resume', { node: r.node, id: r.s.id }).then(function (res) {
    if (res.status !== 200) {
      resumeDone();
      if (!res.hinted) toast(res.body && res.body.message ? res.body.message : 'Could not resume (' + res.status + ')');
      return;
    }
    r.s.status = 'idle';
    return controlCall('POST', '/v1/agentd/send', { node: r.node, id: r.s.id, text: text }).then(function (res2) {
      resumeDone();
      if (res2.status === 200) {
        sentClear(p, text);
        toast('Sent. Resuming...');
        stopT.at = 0;
        loadPend(true);
        if (peer) renderThread(true);
        return;
      }
      if (!res2.hinted) toast(res2.body && res2.body.message ? res2.body.message : 'Could not send (' + res2.status + ')');
      if (peer) renderThread(true);      // the resume did go through: do not leave the old banner behind
    });
  }, function () { resumeDone(); toast('Could not resume'); });
}

function resumeNow() {
  var r = resumeInfo(peer);
  if (!r || r.kind !== 'stopped' || sending) return;
  sending = true; $('send').disabled = true;
  controlCall('POST', '/v1/agentd/resume', { node: r.node, id: r.s.id }).then(function (res) {
    resumeDone();
    if (res.status === 200) {
      r.s.status = 'idle';
      toast('Resumed. Sending now resumes it here.');
      stopT.at = 0;
      if (peer) renderThread(true);
      return;
    }
    if (!res.hinted) toast(res.body && res.body.message ? res.body.message : 'Could not resume (' + res.status + ')');
  }, function () { resumeDone(); toast('Could not resume'); });
}

// ---- send modes (long press on Send) and the waiting strip (agentd queue) ----

// The open peer's agentd session, only when it is headless and a turn is going: the send-mode sheet's gate.
function smodeTarget() {
  if (!(isRemote() && peer && screen === 'feed')) return null;
  var t = stopTarget();
  return t && t.s && t.s.mode === 'headless' && t.s.status === 'running' ? t : null;
}
function smodeClose() {
  smodes.open = false; smodes.peer = ''; smodes.node = ''; smodes.id = '';
  smodesEl.hidden = true; smodesEl.innerHTML = '';
}
function smodeOpen() {
  var t = smodeTarget();
  if (!t) { smodeClose(); return; }
  smodes.open = true; smodes.peer = peer; smodes.node = t.node; smodes.id = t.s.id;
  smodesEl.innerHTML = '<button type="button" data-smode="queue">Queue - send after this turn</button>' +
    '<button type="button" data-smode="interrupt">Interrupt and send</button>';
  smodesEl.hidden = false;
}
function smodeText() {
  var text = String(input.value || '').trim();
  if (!text) toast('Type a message first');
  return text;
}
function smodeQueue() {
  if (!smodes.open || smodes.peer !== peer) { smodeClose(); return; }
  var text = smodeText();
  if (!text) return;
  var node = smodes.node, id = smodes.id;
  smodeClose();
  agentdSendNow({ node: node, s: { id: id } }, text);
}
function smodeInterrupt() {
  if (!smodes.open || smodes.peer !== peer) { smodeClose(); return; }
  var text = smodeText();
  if (!text) return;
  var p = peer, node = smodes.node, id = smodes.id;
  smodeClose();
  sending = true; $('send').disabled = true;
  controlCall('POST', '/v1/agentd/send', { node: node, id: id, text: text, mode: 'interrupt' }).then(function (r) {
    resumeDone();
    if (r.status === 200) {
      sentClear(p, text);
      toast('Interrupted. Sending...');
      if (peer === p) loadPend(true);
      return;
    }
    if (!r.hinted) toast(r.body && r.body.message ? r.body.message : 'Could not send (' + r.status + ')');
    if (peer === p) loadPend(true);
  }, function () { resumeDone(); toast('Could not send'); });
}

// ---- branch (a new agentd session forked from the latest reply) ----
function branchClose() {
  branchS.open = false; branchS.peer = ''; branchS.node = ''; branchS.id = '';
  branchEl.hidden = true; branchEl.innerHTML = '';
}
function branchOpen() {
  var t = stopTarget();
  if (t && !t.s && stopT.list === null && !stopT.loading) {      // the sessions list was never read: read it once, then look again
    stopT.loading = true;
    api('GET', '/v1/agentd/sessions?node=' + encodeURIComponent(t.node)).then(function (r) {
      stopT.list = r.status === 200 ? r.body.sessions || [] : [];
      stopT.at = Date.now(); stopT.loading = false;
      branchOpen();
    }, function () { stopT.list = []; stopT.at = Date.now(); stopT.loading = false; branchOpen(); });
    return;
  }
  if (!t || !t.s) { toast('This session was not started from this phone, so it cannot be branched'); return; }
  branchS.open = true; branchS.busy = false;
  branchS.peer = peer; branchS.node = t.node; branchS.id = t.s.id;
  branchEl.innerHTML = '<input class="field" id="branchtext" type="text" placeholder="First message for the branch" autocomplete="off">' +
    '<button class="bbtn go" type="button" data-branchgo="1">Branch</button>' +
    '<button class="bbtn" type="button" data-branchcancel="1">Cancel</button>';
  branchEl.hidden = false;
  var f = document.getElementById('branchtext');
  if (f && f.focus) f.focus();
}
function branchText() {
  var f = document.getElementById('branchtext');
  return String(f && f.value || '').trim();
}
function branchGo() {
  if (branchS.busy) return;
  if (!branchS.open || branchS.peer !== peer) { branchClose(); return; }
  var text = branchText();
  if (!text) { toast('Type a first message for the branch'); return; }
  branchS.busy = true;
  controlCall('POST', '/v1/agentd/fork', { node: branchS.node, id: branchS.id, text: text }).then(function (r) {
    branchS.busy = false;
    if (r.status === 200) {
      branchClose();
      toast('Branch started');
      tick();
      if (r.body && r.body.id) location.hash = '#/';      // the hub replies flat: { ok, id, dir, name, ... }
      return;
    }
    if (!r.hinted) toast(r.body && r.body.message ? r.body.message : 'Could not branch (' + r.status + ')');
  }, function () { branchS.busy = false; toast('Could not branch'); });
}
branchEl.addEventListener('click', function (ev) {
  var t = ev.target;
  if (t && t.closest && t.closest('[data-branchgo]')) { branchGo(); return; }
  if (t && t.closest && t.closest('[data-branchcancel]')) branchClose();
});
function branchOutside(ev) {
  if (!branchS.open) return;
  var t = ev.target;
  if (branchEl.contains && t && branchEl.contains(t)) return;
  if (t && t.closest && (t.closest('#branchsheet') || t.closest('[data-branch]'))) return;   // the tap that opened it bubbles here too
  branchClose();
}
function branchKey(ev) {
  if (!branchS.open) return;
  if (ev.key === 'Escape' || ev.key === 'Esc') { branchClose(); return; }
  if (ev.key !== 'Enter' || ev.shiftKey || ev.isComposing || ev.keyCode === 229) return;      // Enter in an IME confirms the candidate
  if (!(ev.target && ev.target.id === 'branchtext')) return;      // only the sheet's input submits
  branchGo();
}
if (typeof document !== 'undefined' && document.addEventListener) {
  document.addEventListener('click', branchOutside);
  document.addEventListener('keydown', branchKey);
} else if (typeof window !== 'undefined' && window.addEventListener) {
  window.addEventListener('click', branchOutside);
  window.addEventListener('keydown', branchKey);
}

// The waiting messages of the open peer's headless agentd session, directly above the composer.
function pendTarget() {
  if (!(isRemote() && peer && screen === 'feed')) return null;
  var t = stopTarget();
  return t && t.s && t.s.mode === 'headless' && t.s.status !== 'stopped' && t.s.status !== 'failed' ? t : null;
}
function pendHide() { pendT.items = []; pendEl.hidden = true; pendEl.innerHTML = ''; }
function pendClear() { pendHide(); pendT.peer = ''; pendT.node = ''; pendT.id = ''; }
function pendItem(index) {
  for (var i = 0; i < pendT.items.length; i++) if (Number(pendT.items[i].index) === Number(index)) return pendT.items[i];
  return null;
}
function pendRender() {
  if (!(isRemote() && peer && screen === 'feed' && pendT.peer === peer && pendT.items.length)) { pendEl.hidden = true; pendEl.innerHTML = ''; return; }
  var html = '<div class="ph">Waiting (' + pendT.items.length + ')</div>';
  pendT.items.forEach(function (it) {
    html += '<div class="it"><span class="tx">' + escapeHtml(short(it.text, 80)) + '</span>' +
      '<button type="button" data-pnow="' + escapeHtml(it.index) + '" aria-label="Send now">Send now</button>' +
      '<button type="button" data-pundo="' + escapeHtml(it.index) + '" aria-label="Undo">Undo</button></div>';
  });
  pendEl.innerHTML = html; pendEl.hidden = false;
}
function loadPend(force) {
  var t = pendTarget();
  if (!t) { pendClear(); return; }
  var p = peer, node = t.node, id = t.s.id;
  var changed = pendT.peer !== p || pendT.node !== node || pendT.id !== id;
  if (!force && !changed && (pendT.loading || Date.now() - pendT.at < PEND_MS)) return;
  pendT.peer = p; pendT.node = node; pendT.id = id; pendT.loading = true; pendT.at = Date.now();
  api('GET', '/v1/agentd/queue?node=' + encodeURIComponent(node) + '&id=' + encodeURIComponent(id)).then(function (r) {
    pendT.loading = false;
    if (peer !== p || screen !== 'feed') return;
    if (r.status === 200) {
      pendT.items = Array.isArray(r.body.items) ? r.body.items : [];
      pendT.running = !!r.body.running;
      pendT.limited = !!r.body.limited;
      pendRender();
      return;
    }
    if (force && r.body && r.body.message) toast(r.body.message);      // the 10 s poll stays silent
    pendHide();
  }, function () { pendT.loading = false; if (peer === p) pendHide(); });
}
function pendNow(index) {
  var t = pendTarget(), it = pendItem(index);
  if (!t || !it) return;
  var p = peer, node = t.node, id = t.s.id;
  controlCall('POST', '/v1/agentd/queue/now', { node: node, id: id, index: Number(it.index), text: String(it.text == null ? '' : it.text) }).then(function (r) {
    if (r.status !== 200 && !r.hinted) toast(r.body && r.body.message ? r.body.message : 'Could not send (' + r.status + ')');
    if (peer === p) loadPend(true);
  }, function () { toast('Could not send'); if (peer === p) loadPend(true); });
}
function pendUndo(index) {
  var t = pendTarget(), it = pendItem(index);
  if (!t || !it) return;
  var p = peer, node = t.node, id = t.s.id, fallback = String(it.text == null ? '' : it.text);
  api('POST', '/v1/agentd/queue/drop', { node: node, id: id, index: Number(it.index), text: fallback }).then(function (r) {
    if (r.status === 200) {
      var back = String(r.body && r.body.text != null ? r.body.text : fallback);
      if (peer !== p) {      // he went to another thread: the text waits as the draft of the one it was queued in
        var kept = draftGet(p);
        draftPut(p, kept.trim() ? back + '\n\n' + kept : back);
        return;
      }
      var cur = String(input.value || '');
      input.value = cur.trim() ? back + '\n\n' + cur : back;
      growInput();
      if (input.focus) input.focus();
      if (peer === p) loadPend(true);
      return;
    }
    if (r.body && r.body.error === 'queue_changed') { if (peer === p) loadPend(true); return; }
    if (!r.hinted) toast(r.body && r.body.message ? r.body.message : 'Could not undo (' + r.status + ')');
    if (peer === p) loadPend(true);
  }, function () { toast('Could not undo'); if (peer === p) loadPend(true); });
}

pendEl.addEventListener('click', function (ev) {
  var t = ev.target;
  var b = t && t.closest ? t.closest('[data-pnow]') : null;
  if (b) { pendNow(b.getAttribute('data-pnow')); return; }
  b = t && t.closest ? t.closest('[data-pundo]') : null;
  if (b) pendUndo(b.getAttribute('data-pundo'));
});
smodesEl.addEventListener('click', function (ev) {
  var t = ev.target, b = t && t.closest ? t.closest('[data-smode]') : null;
  if (!b) return;
  if (b.getAttribute('data-smode') === 'interrupt') smodeInterrupt(); else smodeQueue();
});

// Long press on Send: the sheet. A click that follows a long press must not run the normal send.
var sendBtn = $('send');
function smodeLpCancel() {
  if (smodes.timer !== null) { clearTimeout(smodes.timer); smodes.timer = null; }
}
function smodeLpStart(ev) {
  smodeLpCancel();
  smodes.fired = false;
  if (ev && ev.touches) {
    if (ev.touches.length !== 1) return;
    smodes.touchAt = Date.now();
    smodes.x = ev.touches[0].clientX; smodes.y = ev.touches[0].clientY;
  }
  if (!smodeTarget()) return;
  smodes.timer = setTimeout(function () {
    smodes.timer = null;
    if (!smodeTarget()) return;
    smodes.fired = true;
    smodeOpen();
  }, SEND_LONGPRESS_MS);
}
sendBtn.addEventListener('touchstart', smodeLpStart, { passive: true });
sendBtn.addEventListener('touchmove', function (ev) {
  if (!ev.touches || ev.touches.length !== 1) return;
  if (Math.abs(ev.touches[0].clientX - smodes.x) > 10 || Math.abs(ev.touches[0].clientY - smodes.y) > 10) smodeLpCancel();
}, { passive: true });
sendBtn.addEventListener('touchend', function () { smodes.touchAt = Date.now(); smodeLpCancel(); }, { passive: true });
sendBtn.addEventListener('touchcancel', function () { smodes.touchAt = Date.now(); smodeLpCancel(); }, { passive: true });
sendBtn.addEventListener('mousedown', function () { if (Date.now() - (smodes.touchAt || 0) < 700) return; smodeLpStart(); });
sendBtn.addEventListener('mouseup', smodeLpCancel);
sendBtn.addEventListener('mouseleave', smodeLpCancel);
sendBtn.addEventListener('contextmenu', function (ev) {
  if (!smodeTarget()) return;
  if (ev && ev.preventDefault) ev.preventDefault();
  smodeLpCancel();
  smodes.fired = true;
  smodeOpen();
});
sendBtn.addEventListener('click', function (ev) {
  if (!smodes.fired) return;
  smodes.fired = false;
  if (ev && ev.preventDefault) ev.preventDefault();
  if (ev && ev.stopPropagation) ev.stopPropagation();
}, true);
function smodeOutside(ev) {
  if (!smodes.open) return;
  var t = ev.target;
  if (smodesEl.contains && t && smodesEl.contains(t)) return;
  if (t && t.closest && t.closest('#smodes')) return;
  smodeClose();
}
function smodeKey(ev) { if (smodes.open && (ev.key === 'Escape' || ev.key === 'Esc')) smodeClose(); }
if (typeof document !== 'undefined' && document.addEventListener) {
  document.addEventListener('click', smodeOutside);
  document.addEventListener('keydown', smodeKey);
} else if (typeof window !== 'undefined' && window.addEventListener) {
  window.addEventListener('click', smodeOutside);
  window.addEventListener('keydown', smodeKey);
}

function stopTarget() {
  if (!peer) return null;
  var pr = peerRec(peer);
  if (!pr) return null;
  var s = null;
  (stopT.list || []).forEach(function (x) { if (!s && x && pr.session_id && x.claude_session === pr.session_id) s = x; });
  return { node: pr.node, s: s };
}
function stopPaint(label, cls, title, dis) {
  stopBtn.hidden = false;
  stopBtn.textContent = label;
  stopBtn.className = cls;
  stopBtn.title = title;
  if (stopBtn.setAttribute) stopBtn.setAttribute('aria-disabled', dis ? 'true' : 'false');
}
function stopSync() {
  if (!(isRemote() && peer && screen === 'feed' && turnBusy())) {
    stopBtn.hidden = true; stopT.armed = '';
    clearTimeout(stopT.armTimer); stopT.armTimer = null;
    return;
  }
  var t = stopTarget();
  if (t && stopT.node !== t.node) { stopT.node = t.node; stopT.list = null; stopT.at = 0; }
  if (t && (stopT.list === null || Date.now() - stopT.at > 15000) && !stopT.loading) {
    stopT.loading = true;
    var node = t.node;
    api('GET', '/v1/agentd/sessions?node=' + encodeURIComponent(node)).then(function (r) {
      stopT.list = r.status === 200 ? r.body.sessions || [] : [];
      stopT.at = Date.now();
      stopT.loading = false;
      stopSync();      // a fresh list: this second call does not load again
      var ts = stopTarget();
      loadPend(!!(ts && ts.s && ts.s.queued > 0));
    }, function () { stopT.loading = false; stopT.at = Date.now(); });
    if (stopT.list === null) { stopBtn.hidden = true; return; }      // the mapped session is not known yet; an older list keeps painting meanwhile
  }
  if (!t) { stopT.armed = ''; stopPaint('Stop', 'dis', 'Headless sessions only', true); return; }
  if (stopT.list === null) { stopBtn.hidden = true; return; }
  if (stopT.busy) { stopPaint('Stopping...', '', '', true); return; }
  var s = t.s;
  if (s && s.mode === 'headless') {
    if (s.status !== 'running') { stopBtn.hidden = true; stopT.armed = ''; return; }
    if (stopT.armed === peer) stopPaint('Tap again to stop', 'arm', '', false);
    else stopPaint('Stop', '', '', false);
    return;
  }
  stopT.armed = '';
  stopPaint('Stop', 'dis', 'Headless sessions only', true);      // no mapped session, or a window session
}
stopBtn.addEventListener('click', function () {
  if (stopBtn.hidden || !peer || stopT.busy) return;
  var t = stopTarget();
  if (!t || !t.s || t.s.mode !== 'headless' || t.s.status !== 'running') { toast('Stop works for headless sessions started from this app'); return; }
  var p = peer;
  if (stopT.armed !== p) {
    stopT.armed = p;
    clearTimeout(stopT.armTimer);
    stopT.armTimer = setTimeout(function () { stopT.armed = ''; stopT.armTimer = null; stopSync(); }, 5000);
    stopSync();
    return;
  }
  // the node, id and peer of this tap: no step-up here, a turn ends and nothing is started
  var node = t.node, id = t.s.id;
  clearTimeout(stopT.armTimer); stopT.armTimer = null; stopT.armed = '';
  stopT.busy = true;
  stopSync();
  api('POST', '/v1/agentd/interrupt', { node: node, id: id }).then(function (r) {
    stopT.busy = false;
    if (r.status === 200) {
      var dropped = Number(r.body && r.body.dropped) || 0;
      toast('Turn stopped' + (dropped > 0 ? ' (' + dropped + ' queued message' + (dropped === 1 ? '' : 's') + ' dropped)' : ''));
      intAt[p] = Date.now();
      if (peer === p) { actStatus = 'idle'; renderThread(true); }
      stopT.list = null;      // the next look reloads what runs now
    } else {
      var msg = r.body && r.body.message;
      if (r.body && r.body.error === 'not_running') msg = 'Nothing is running to stop';
      toast(msg || 'Could not stop the turn');
    }
    stopSync();
  }).catch(function () { stopT.busy = false; toast('Could not stop the turn'); stopSync(); });
});
scopeBtn.addEventListener('click', function () {
  var before = notifyScope, next = before === 'mine' ? 'all' : 'mine';
  notifyScope = next; showScope();
  authed('POST', '/v1/chat/push/prefs', { session: SESSION, scope: next }).then(function (r) {
    if (r.status !== 200) throw new Error(r.body && r.body.message ? r.body.message : 'refused (' + r.status + ')');
    toast('Notify for: ' + SCOPE_TEXT[next]);
  }).catch(function (e) { notifyScope = before; showScope(); toast('Notify setting: ' + (e && e.message ? e.message : 'failed')); });
});
function keyBytes(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  var raw = atob(s), a = new Uint8Array(raw.length);
  for (var i = 0; i < raw.length; i++) a[i] = raw.charCodeAt(i);
  return a;
}
var swReg = null;
// scope '/chat': the app page is /chat itself; with scope '/chat/' serviceWorker.ready never resolves there
function swReady() {
  return swReg || (swReg = nav.serviceWorker.register('/chat/sw.js', { scope: '/chat' }).then(function () {
    return new Promise(function (ok, fail) { nav.serviceWorker.ready.then(ok, fail); setTimeout(function () { fail(new Error('the service worker did not start')); }, 15000); });
  }));
}
function tellHub(sub) { return authed('POST', '/v1/chat/push/subscribe', { session: SESSION, subscription: sub.toJSON ? sub.toJSON() : sub }); }
function enablePush() {
  if (!pushSupported()) {
    toast(isIos() && !isStandalone() ? 'On iPhone, add this page to the Home Screen first, then open it from there.' : 'Notifications need the HTTPS address of the hub (see docs/DEPLOY.md).');
    return Promise.resolve();
  }
  if (Notification.permission === 'denied') {
    toast(isIos() ? 'Notifications are blocked: allow them in Settings > Notifications > this app.' : 'Notifications are blocked for this site in the browser settings.');
    return Promise.resolve();
  }
  // iOS honours requestPermission only inside the tap itself, so it runs first, before any await;
  // the service worker is registered at page load (swReady).
  var reg, asked = Promise.resolve(Notification.requestPermission());
  return asked.then(function (perm) {
    if (perm !== 'granted') throw new Error('permission was not granted');
    return swReady();
  }).then(function (r) {
    reg = r;
    return authed('GET', '/v1/chat/push/key?session=' + SESSION);
  }).then(function (k) {
    if (k.status !== 200) throw new Error(k.body && k.body.message ? k.body.message : 'the hub has no push key (' + k.status + ')');
    var opts = { userVisibleOnly: true, applicationServerKey: keyBytes(k.body.public_key) };
    return reg.pushManager.subscribe(opts).catch(function () {
      // an old subscription made with another key: replace it
      return reg.pushManager.getSubscription().then(function (old) { return old ? old.unsubscribe() : true; }).then(function () { return reg.pushManager.subscribe(opts); });
    });
  }).then(function (sub) { pushSub = sub; return tellHub(sub); }).then(function (r) {
    if (r.status !== 200) throw new Error(r.body && r.body.message ? r.body.message : 'the hub refused the subscription');
    toast('Notifications on');
    return loadScope();
  }).catch(function (e) { pushSub = null; toast('Notifications: ' + (e && e.message ? e.message : 'failed')); }).then(showBell);
}
function disablePush() {
  var sub = pushSub;
  pushSub = null;
  showBell();
  if (!sub) return Promise.resolve();
  return authed('POST', '/v1/chat/push/unsubscribe', { session: SESSION, endpoint: sub.endpoint }).then(function () { return sub.unsubscribe(); }).then(function () { toast('Notifications off'); }, function () {});
}
bell.addEventListener('click', function () { (pushSub ? disablePush() : enablePush()); });
// already allowed: pick up the existing subscription and re-announce it (the hub may have lost it)
function resumePush() {
  if (!pushSupported()) return;
  var ready = swReady();
  if (Notification.permission !== 'granted') { ready.catch(function () {}); return; }
  ready.then(function (reg) {
    return reg.pushManager.getSubscription();
  }).then(function (sub) { if (sub) { pushSub = sub; tellHub(sub); loadScope(); } showBell(); }).catch(function () {});
}
// ---- resume: the app comes back (visible, focus, pageshow) or a notification was tapped ----
// An iOS home screen app that was suspended keeps its page, but its fetches are dead: the event streams stay "connected" without ever
// delivering or failing, a list fetch that was in flight never answers (asks.loading / busy stay set), and the screen shows what it had.
// So a resume drops both streams and reopens the one the view needs, invalidates what was in flight (generation counters) and reads the
// data of the current view again. The Inbox says Loading (asks.stale), not "Nothing waiting", until its list answers.
var appStarted = false, resumeAt = 0, RESUME_GAP = 300;
function resumeApp(forced) {
  if (!appStarted) return;                       // the first route() of a cold start does the loading
  if (!forced && (document.hidden || Date.now() - resumeAt < RESUME_GAP)) return;      // a burst (visibilitychange + focus + pageshow) is one resume
  if (!document.hidden) resumeAt = Date.now();      // a forced run while hidden must not swallow the visibilitychange that follows
  outFlush(true);                                // unsent messages first: their fetches died with the suspension
  dropAsksStream();
  closeStream();
  tickGen++; busy = false; again = false; lastSig = '';
  viewStale = true;
  if (isRemote()) {
    asks.stale = true;
    if (asksView) renderAsksSoft();
    loadAsks(true);                              // also for the other views: the home badge
  }
  openAsksStream();                              // the stream stays open behind every view (it keeps the home badge current); guarded: remote and visible only
  if (ctlView) { ctl.at = 0; refreshCtl(); }
  else if (asksView) { if (inboxTab === 'reports') { loadReports(true); if (reports.focus) loadReportDetail(reports.focus); } else loadAway(); }
  else if (newScreen) { ctl.at = 0; if (!newNode) refreshCtl(); }
  else if (peer) { (creds.token ? Promise.resolve(true) : register()).then(function (ok) { if (ok && peer) openStream(); }); tick(); }
  else { ctl.at = 0; tick(); }
}

// A notification tap with the app already open (the service worker, CHAT_SW): the worker posts {type:'open', url}, but an iOS home screen
// app that was suspended may lose the message, a target equal to the current hash fires no hashchange, and a url without '#' used to be
// ignored. So the worker also leaves the target in the Cache API ('mesh-pending-open'). The page reads it BEFORE its first render (the
// initial route is then the target) and on every resume event (visible, focus, pageshow) with a short series of re-reads, because the
// worker's cache write can land after the page is already visible. The entry is deleted only after the target was applied; the page
// always renders the target (route() when the hash does not change).
var PENDING_CACHE = 'mesh-pending-open', PENDING_URL = '/chat/pending-open', PENDING_MAX_AGE = 2 * 60 * 1000, PENDING_FUTURE = 60 * 1000;
var TAP_LOG_URL = '/chat/taptrace-sw';
function safeOpenUrl(u) { return typeof u === 'string' && u.indexOf('/chat') === 0 && u.indexOf('//') < 0; }

// ---- tap diagnostics (docs/MOBILE.md "Version line and diagnostics") ----
// The page keeps a step trace of what happened around a notification tap (and of every resume), merges the worker's own trace log
// (CHAT_SW writes it into the same cache) and reports both to the hub, which logs them: the owner never has to debug on the phone.
var TRACE_KEY = 'agentMeshChat.taptrace', TRACE_STEPS = 60, TRACE_TOTAL = 100, TRACE_BYTES = 7000;
var AUTO_SEND_MS = 4000, SW_TAP_MAX_AGE = 3 * 60 * 1000, SERIES_AT = [0, 300, 1000, 2500, 5000];
var workerVer = 'unknown', verGen = 0;
var TR = null, trReported = '', autoTimer = null, autoAt = 0, sendBusy = null, seriesGen = 0, seriesTimer = null;
function clipStr(v, n) { return String(v == null ? '' : v).replace(/[\u0000-\u001f]+/g, ' ').slice(0, n); }
function noOrigin(u) { return clipStr(u, 300).replace(/^[a-z][a-z0-9+.-]*:\/\/[^\/]*/i, ''); }
function errMsg(e) { return clipStr(e && e.message ? e.message : e, 100); }
function visState() { return clipStr(document.visibilityState || (document.hidden ? 'hidden' : 'visible'), 12); }
function hrefNow() { return typeof location.href === 'string' && location.href ? noOrigin(location.href) : '/chat' + location.hash; }
function verText() { return 'app ' + APP_VERSION + ' · worker ' + workerVer; }
function updateVerLine() {
  var el = null;
  try { el = view.querySelector ? view.querySelector('[data-ver]') : null; } catch (e) {}
  if (el) el.textContent = verText();
}
function setWorkerVer(v) { workerVer = v; updateVerLine(); }
// Which worker runs? Asked over a MessageChannel; 'unknown' without a controlling worker, an old worker (no answer) or after 2 s.
function askWorkerVersion() {
  var gen = ++verGen, c = nav && nav.serviceWorker ? nav.serviceWorker.controller : null;
  if (!c || typeof MessageChannel === 'undefined') { setWorkerVer('unknown'); return Promise.resolve(workerVer); }
  return new Promise(function (res) {
    var done = false, mc = null;
    function fin(v) {
      if (done) return;
      done = true;
      try { if (mc) mc.port1.close(); } catch (e) {}
      if (gen === verGen) setWorkerVer(v);
      res(v);
    }
    try {
      mc = new MessageChannel();
      mc.port1.onmessage = function (ev) { fin(ev && ev.data && ev.data.type === 'version' && typeof ev.data.version === 'string' ? clipStr(ev.data.version, 40) : 'unknown'); };
      c.postMessage({ type: 'version' }, [mc.port2]);
    } catch (e) { fin('unknown'); return; }
    setTimeout(function () { fin('unknown'); }, 2000);
  });
}
function trNew() { return { t0: Date.now(), url: '', tap: 0, sent: false, steps: [] }; }
function trSave() { try { localStorage.setItem(TRACE_KEY, JSON.stringify({ cur: TR, reported: trReported })); } catch (e) {} }
// a tap that was never reported survives a restart of the page (10 min); anything else starts empty
function trLoad() {
  var p = null;
  try { p = JSON.parse(localStorage.getItem(TRACE_KEY) || 'null'); } catch (e) {}
  if (p && typeof p.reported === 'string') trReported = clipStr(p.reported, 40);
  var c = p && p.cur;
  TR = null;
  if (c && typeof c === 'object' && Array.isArray(c.steps) && typeof c.t0 === 'number' && c.tap && !c.sent && Date.now() - c.t0 < 10 * 60 * 1000) {
    c.steps = c.steps.filter(function (s) { return s && typeof s.t === 'number' && typeof s.k === 'string'; }).slice(0, TRACE_STEPS);
    c.url = clipStr(c.url, 200);
    TR = c;
  }
  if (!TR) TR = trNew();
}
function trStep(k, ok, d) {
  if (!TR) return;
  if (TR.steps.length >= TRACE_STEPS) TR.steps.splice(10, 1);       // keep the start and the newest steps
  TR.steps.push({ t: Date.now(), w: 'page', k: clipStr(k, 40), ok: ok === true || ok === false ? ok : null, d: clipStr(d, 160) });
  trSave();
}
// a trace per tap or per resume: the current one is kept while it holds an unreported tap, or is younger than 2 s (a burst of events)
function trResume(why) {
  if (!TR || (!(TR.tap && !TR.sent) && Date.now() - TR.t0 > 2000)) TR = trNew();
  trStep('resume:' + why, true, 'vis=' + visState() + ' hash=' + (location.hash || '(empty)'));
}
function trCopy(l) { return l.map(function (s) { return { t: s.t, w: s.w, k: s.k, ok: s.ok, d: s.d }; }); }
// what the worker left (CHAT_SW 'taptrace-sw'): rebuilt field by field, whatever the cache holds
function cleanSw(x) {
  var st = Array.isArray(x.steps) ? x.steps : [];
  return {
    id: clipStr(x.id, 24), app: clipStr(x.app, 40), t0: Number(x.t0) || 0, url: noOrigin(x.url).slice(0, 200), tag: clipStr(x.tag, 64),
    steps: st.filter(function (s) { return s && typeof s === 'object' && typeof s.k === 'string'; }).slice(0, 40).map(function (s) {
      return { t: Number(s.t) || 0, w: 'sw', k: clipStr(s.k, 40), ok: s.ok === true || s.ok === false ? s.ok : null, d: clipStr(s.d, 160) };
    }),
  };
}
function readSwLog() {
  var c;
  try { c = pendingCache(); } catch (e) { c = null; }
  if (!c) return Promise.resolve([]);
  return c.then(function (k) { return k.match(TAP_LOG_URL); }).then(function (r) { return r ? r.json() : null; }).then(function (d) {
    return d && Array.isArray(d.taps) ? d.taps.filter(function (x) { return x && typeof x === 'object'; }).map(cleanSw) : [];
  }).catch(function () { return []; });
}
function buildTrace(sw) {
  return { app: APP_VERSION, worker: workerVer, standalone: !!isStandalone(), vis: visState(), href: hrefNow(), url: noOrigin(TR.url).slice(0, 200), t0: TR.t0, steps: trCopy(TR.steps), sw: sw || null };
}
function jsonBytes(o) { return encodeURIComponent(JSON.stringify(o)).replace(/%[0-9A-F]{2}/g, 'x').length; }
// at most TRACE_TOTAL steps and TRACE_BYTES of JSON: shorten the texts first, then drop steps from the middle (the start and the end tell most)
function fitTrace(o) {
  function lists() { return o.sw ? [o.steps, o.sw.steps] : [o.steps]; }
  function count() { return lists().reduce(function (n, l) { return n + l.length; }, 0); }
  function dropMiddle() {
    var l = lists().sort(function (a, b) { return b.length - a.length; })[0];
    l.splice(Math.floor(l.length / 2), 1);
  }
  function shorten(n) { lists().forEach(function (l) { l.forEach(function (s) { s.d = s.d.slice(0, n); }); }); }
  while (count() > TRACE_TOTAL) dropMiddle();
  if (jsonBytes(o) > TRACE_BYTES) shorten(80);
  while (jsonBytes(o) > TRACE_BYTES && count() > 8) dropMiddle();
  if (jsonBytes(o) > TRACE_BYTES) { shorten(20); o.href = o.href.slice(0, 80); o.url = o.url.slice(0, 80); }
  if (jsonBytes(o) > TRACE_BYTES) { o.steps = []; if (o.sw) o.sw.steps = []; }
  return o;
}
function sendTrace(why) {
  if (sendBusy) return sendBusy;
  var tr = TR;
  trStep('send', null, why);
  sendBusy = readSwLog().then(function (taps) {
    var sw = taps.length ? taps[taps.length - 1] : null;
    return authed('POST', '/v1/chat/taptrace', { session: SESSION, trace: fitTrace(buildTrace(sw)) }).then(function (r) {
      if (r.status === 200) {
        tr.sent = true; if (sw) trReported = sw.id;       // reported only on a 200
        trStep('sent', true, why);
        return { ok: true };
      }
      var m = r.status === 404 ? 'this hub has no diagnostics route' : r.status === 0 ? 'cannot reach the hub' : r.status === -1 ? 'not signed in' : r.body && r.body.message ? clipStr(r.body.message, 80) : 'refused (' + r.status + ')';
      trStep('send-failed', false, m);
      return { ok: false, msg: m };
    });
  }).catch(function (e) { trStep('send-failed', false, errMsg(e)); return { ok: false, msg: errMsg(e) }; }).then(function (r) { sendBusy = null; return r; });
  return sendBusy;
}
// the version line was tapped: ask the worker again, then send the current trace
function sendDiagnostics() {
  if (!isRemote()) { toast('Diagnostics need the HTTPS address of the hub (the passkey origin).'); return Promise.resolve(false); }
  toast('Sending diagnostics...');
  return askWorkerVersion().then(function () { return sendTrace('manual'); }).then(function (r) {
    toast(r.ok ? 'Diagnostics sent (' + verText() + ')' : 'Diagnostics not sent: ' + r.msg);
    return r.ok;
  });
}
// a worker tap the hub has not been told about (newer than trReported, under 3 min old): report it, at most every 30 s
function checkSwTap(why) {
  if (!isRemote() || Date.now() - autoAt < 30000) return Promise.resolve(false);
  return readSwLog().then(function (taps) {
    var n = taps.length ? taps[taps.length - 1] : null;
    if (!n || n.id === trReported || Math.abs(Date.now() - n.t0) > SW_TAP_MAX_AGE) return false;
    autoAt = Date.now();
    if (!TR.tap) TR.tap = Date.now();
    trStep('sw-tap', true, why + ': worker tap ' + n.id + ' ' + n.url + ' (' + n.steps.length + ' steps) was not reported');
    return sendTrace('sw-tap').then(function (r) { return r.ok; });
  });
}
// a target was applied: the trace holds a tap now; send it ~4 s later (the worker's own steps are in the cache by then)
function tapMark(url) {
  seriesGen++;
  try { clearTimeout(seriesTimer); } catch (e) {}
  if (TR && TR.tap && TR.sent) TR = trNew();
  TR.tap = Date.now(); TR.url = clipStr(url, 200); TR.sent = false;
  trSave();
  if (!isRemote()) return;
  try { clearTimeout(autoTimer); } catch (e) {}
  autoTimer = setTimeout(function () { autoAt = Date.now(); sendTrace('auto'); }, AUTO_SEND_MS);
}

// which view is shown now (for the 'shown' trace steps)
function viewKind() { return ctlView ? 'ctl' : searchView ? 'search' : todoView ? 'todo' : newScreen ? 'new' : asksView ? 'asks' : olderView ? 'older' : peer ? 'peer' : 'list'; }
// what is DISPLAYED after a target was applied: one 'shown' step ~900 and ~2500 ms later. If the hash is no longer the target at the
// first check, something moved the page away: 'shown-wrong' and the target is applied once more (via 'reapply', which does not re-apply again).
var shownGen = 0, SHOWN_AT = [900, 2500];
function trShown(url, h, via, gen, n) {
  if (gen !== shownGen) return;      // a newer target was applied meanwhile
  var k = viewKind(), d = 'want ' + clipStr(h || '(empty)', 40) + ' hash ' + clipStr(location.hash || '(empty)', 40) + ' view ' + k;
  if (k === 'asks') d += ' focus ' + clipStr(asks.focus || '-', 26) + ' done ' + (asks.focusDone && asks.focusDone === asks.focus ? 'y' : 'n') + ' list ' + asks.list.length + ' loaded ' + (asks.loaded ? 'y' : 'n') + (asks.err ? ' err ' + clipStr(asks.err, 24) : '');
  else if (k === 'peer') d += ' peer ' + clipStr(peer, 30);
  d += ' len ' + String(view.innerHTML || '').length + ' vis ' + visState();
  var wrong = n === 0 && location.hash !== h && !(asks.tapRedir && asks.tapRedir === h);      // a stale ask tap moved on to the session thread by itself: not wrong
  trStep(wrong ? 'shown-wrong' : 'shown', !wrong, d);
  if (wrong && via !== 'reapply') applyOpenTarget(url, 'reapply');
}
function applyOpenTarget(url, via) {
  var i = url.indexOf('#'), h = i >= 0 ? url.slice(i) : '';
  if (h === '#') h = '';
  var before = location.hash;
  var tm = /^#\/asks\/([A-Za-z0-9_-]{1,64})$/.exec(h);
  asks.tapFocus = tm ? tm[1] : ''; asks.focusFinal = false; asks.tapRedir = '';      // a tap (not the user's own navigation) on an ask: judged when the list is read
  tapMark(url);
  trStep('apply', true, via + ': ' + url + ', hash ' + (before || '(empty)') + ' -> ' + (h || '(empty)') + (h !== before ? ' via hashchange' : ' via route()'));
  if (h !== before) location.hash = h; else route();
  resumeApp(true);      // a notification tap: the app may have been asleep, so read everything again (never debounced)
  var gen = ++shownGen;
  SHOWN_AT.forEach(function (ms, n) { setTimeout(function () { try { trShown(url, h, via, gen, n); } catch (e) {} }, ms); });
}
function pendingCache() { return typeof caches !== 'undefined' && caches && caches.open ? caches.open(PENDING_CACHE) : null; }
function clearPendingOpen() {
  try { var c = pendingCache(); return c ? c.then(function (k) { return k.delete(PENDING_URL); }).catch(function () {}) : Promise.resolve(); } catch (e) { return Promise.resolve(); }
}
function logRead(res, why, quiet) {
  if (res.state === 'none' && quiet) return;
  trStep('pending-read', res.state === 'found' ? true : res.state === 'none' || res.state === 'nocache' ? null : false, why + ': ' + res.state + (res.d ? ' ' + res.d : ''));
}
// Reads the entry the worker left. Resolves { state: 'none' | 'nocache' | 'bad' | 'expired' | 'future' | 'error' | 'applied', d }.
// Expired and malformed entries are deleted at once; a usable one is deleted only after it was applied. A ts up to 60 s in the future
// is accepted (clocks differ a little between the worker's write and this read). One read at a time.
var pendingBusy = null;
function consumePendingOpen(why, quiet) {
  if (pendingBusy) return pendingBusy;
  var c;
  try { c = pendingCache(); } catch (e) { c = null; }
  if (!c) { var nc = { state: 'nocache' }; logRead(nc, why, quiet); return Promise.resolve(nc); }
  pendingBusy = c.then(function (k) {
    return k.match(PENDING_URL).then(function (r) {
      if (!r) return { state: 'none' };
      return Promise.resolve().then(function () { return r.json(); }).then(function (d) {
        if (!d || !safeOpenUrl(d.url) || typeof d.ts !== 'number') return { state: 'bad', d: 'unusable entry' };
        var age = Date.now() - d.ts;
        if (age > PENDING_MAX_AGE) return { state: 'expired', d: 'age ' + age + ' ms' };
        if (age < -PENDING_FUTURE) return { state: 'future', d: 'ts is ' + (-age) + ' ms ahead' };
        return { state: 'found', url: d.url, d: d.url + ' age ' + age + ' ms' };
      }, function () { return { state: 'bad', d: 'not JSON' }; }).then(function (res) {
        logRead(res, why, quiet);
        if (res.state === 'found') {
          applyOpenTarget(res.url, 'cache(' + why + ')');
          return k.delete(PENDING_URL).catch(function () {}).then(function () { res.state = 'applied'; return res; });      // deleted after it was applied
        }
        return k.delete(PENDING_URL).catch(function () {}).then(function () { return res; });
      });
    });
  }).catch(function (e) { var er = { state: 'error', d: errMsg(e) }; logRead(er, why, quiet); return er; }).then(function (res) { pendingBusy = null; return res; });
  return pendingBusy;
}
// A resume event (the page was suspended or hidden): read the entry now, then again at ~300, 1000, 2500 and 5000 ms, because the
// worker's cache write can land after the page is visible. One series at a time (a new event restarts it); it stops when the page is
// hidden again or a target was applied (also by the worker's message). A series that found nothing looks for a worker tap that was
// never reported.
function startSeries(why) {
  var gen = ++seriesGen, i = 0, t0 = Date.now();
  try { clearTimeout(seriesTimer); } catch (e) {}
  function step() {
    if (gen !== seriesGen) return;
    if (document.hidden) { trStep('repoll-stop', null, why + ': hidden at +' + (Date.now() - t0) + ' ms'); return; }
    consumePendingOpen(why + '+' + (Date.now() - t0), i > 0).then(function (r) {
      if (gen !== seriesGen || (r && r.state === 'applied')) return;
      i++;
      if (i < SERIES_AT.length) { seriesTimer = setTimeout(step, SERIES_AT[i] - SERIES_AT[i - 1]); return; }
      trStep('repoll-end', null, why + ': no target in ' + SERIES_AT.length + ' reads over ' + (Date.now() - t0) + ' ms');
      checkSwTap(why);
    });
  }
  step();
}
function resumeEvent(why) {
  if (!appStarted) return;           // the start reads the entry before the first render
  trResume(why);
  resumeApp();
  askWorkerVersion();
  startSeries(why);
}
var swUpdateAt = 0;
function updateSw() {
  if (!nav || !nav.serviceWorker || !nav.serviceWorker.getRegistration || Date.now() - swUpdateAt < 60000) return;
  swUpdateAt = Date.now();
  try { nav.serviceWorker.getRegistration('/chat').then(function (r) { if (r && r.update) return r.update(); }).catch(function () {}); } catch (e) {}
}
if (nav && nav.serviceWorker && nav.serviceWorker.addEventListener) {
  nav.serviceWorker.addEventListener('message', function (ev) {
    var u = ev && ev.data && ev.data.type === 'open' ? ev.data.url : '';
    if (!safeOpenUrl(u)) return;
    trStep('message', true, u);
    applyOpenTarget(u, 'message');
    clearPendingOpen();
  });
  nav.serviceWorker.addEventListener('controllerchange', function () { askWorkerVersion(); });
}
if (document.addEventListener) document.addEventListener('visibilitychange', function () { if (!document.hidden) { resumeEvent('visible'); updateSw(); } });
if (typeof window !== 'undefined' && window.addEventListener) {
  window.addEventListener('focus', function () { resumeEvent('focus'); });
  window.addEventListener('pageshow', function () { resumeEvent('pageshow'); });
}
showBell();

// ---- pull to refresh (the home screen app has no browser reload) ----
var ptr = $('ptr'), ptrY = null, ptrD = 0, PTR_AT = 70;
function ptrShow(h, text) { ptr.style.height = h + 'px'; ptr.textContent = text; }
view.addEventListener('touchstart', function (e) { ptrY = view.scrollTop <= 0 && e.touches && e.touches.length === 1 ? e.touches[0].clientY : null; ptrD = 0; }, { passive: true });
view.addEventListener('touchmove', function (e) {
  if (ptrY === null) return;
  ptrD = Math.max(0, e.touches[0].clientY - ptrY);
  if (view.scrollTop > 0) { ptrY = null; ptrD = 0; }
  ptr.className = 'pull';
  ptrShow(Math.min(ptrD / 2, 50), ptrD >= PTR_AT ? 'Release to refresh' : ptrD > 10 ? 'Pull to refresh' : '');
}, { passive: true });
view.addEventListener('touchend', function () {
  if (ptrY === null) return;
  ptrY = null; ptr.className = '';
  if (ptrD < PTR_AT) { ptrShow(0, ''); return; }
  ptrShow(40, 'Refreshing...');
  lastSig = '';
  Promise.resolve(newScreen ? null : tick()).catch(function () {}).then(function () { ptrShow(0, ''); });
}, { passive: true });

// With the event stream up the fallback poll only runs now and then.
// The pending target (a notification tap) is read BEFORE the first render: the initial route is the target (set the hash, or route()
// when it is the same), so a cold start from a tap lands on the ask at once. A hanging cache read waits at most 1.6 s (not 1500: the copy-button test counts timers of that length).
trLoad();
trStep('start', true, 'app ' + APP_VERSION + ' standalone=' + (isStandalone() ? 'yes' : 'no') + ' vis=' + visState() + ' href=' + hrefNow());
// the last list this phone saw: the first paint has something to show before (and without) the network
var cc = cacheRead();
if (cc) {
  if (Array.isArray(cc.list.threads)) threads = cc.list.threads;
  if (Array.isArray(cc.list.peers)) peers = cc.list.peers;
  if (cc.list.sess && typeof cc.list.sess === 'object') sess = cc.list.sess;
  if (typeof cc.list.me === 'string') me = cc.list.me;
  offlineAt = Number(cc.at) || 0;
  offlineShown = false;      // first paint stays clean; the live tick sets it if the hub is unreachable
  if (!location.hash) renderList();
  // register() has no timeout: say that the list is old when the hub does not answer
  setTimeout(function () { if (!appStarted && !location.hash) { offlineShown = true; renderList(); } }, 4000);
}
register().then(function () {
  return Promise.race([consumePendingOpen('start'), new Promise(function (ok) { setTimeout(function () { ok({ state: 'timeout' }); }, 1600); })]);
}).then(function (r) {
  var applied = !!r && r.state === 'applied';
  if (r && r.state === 'timeout') trStep('pending-read', false, 'start: the cache did not answer in 1.6 s');
  if (!applied) { offlineShown = false; route(); }
  appStarted = true; outFlush(); resumePush(); askWorkerVersion();
  if (!applied) { checkSwTap('start'); startSeries('start'); }      // a cold start can open the page before the worker wrote the entry, and fires no resume event: read again (the series stops when the page is hidden or a target is applied)
  setInterval(function () { if (document.hidden) return; if (peer && streamOk && screen === 'feed' && ++skipN % 5) return; tick(); }, POLL_MS);
});
</script>
</body>
</html>
`

export function chatPage() {
  // A replacer function so "$" sequences in the helper's source are never interpreted.
  return PAGE.replace('__ESCAPE_HTML__', () => escapeHtml.toString()).replace('__MD_HTML__', () => mdHtml.toString()).replace('__STRIP_OPTION__', () => stripOptionPrefix.toString())
}

// The same page for the public (Cloudflare) origin: no inline script or style, so the CSP can forbid them.
// The script is served as /chat/app.js with REMOTE set, the styles as /chat/app.css.
export function chatPageRemote() {
  return PAGE.replace(/<style>[\s\S]*?<\/style>/, () => '<link rel="stylesheet" href="' + chatAppCssHref() + '">').replace(/<script>[\s\S]*<\/script>/, () => '<script src="' + chatAppJsHref() + '"></script>')
}
export function chatAppJs() {
  const body = PAGE.slice(PAGE.indexOf('<script>') + 8, PAGE.indexOf('</script>')).replace('__ESCAPE_HTML__', () => escapeHtml.toString()).replace('__MD_HTML__', () => mdHtml.toString()).replace('__STRIP_OPTION__', () => stripOptionPrefix.toString())
  return 'var REMOTE = true;\n' + body
}
const LOGIN_CSS = '\nmain.center{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;min-height:60vh;padding:24px;text-align:center}\nmain.center button{border:0;border-radius:14px;background:var(--accent-bg);color:var(--accent-text);font-weight:600;font-size:17px;padding:14px 28px;min-height:48px}\nmain.center button:disabled{opacity:.5}\n#msg{color:var(--muted);font-size:15px;min-height:1.4em}\n'
export function chatAppCss() { return PAGE.slice(PAGE.indexOf('<style>') + 7, PAGE.indexOf('</style>')) + LOGIN_CSS }
// versioned so a deploy never pairs the new script with a stylesheet a browser or the CDN still holds
let cssHref = '', jsHref = ''
export function chatAppCssHref() { return cssHref || (cssHref = '/chat/app.css?v=' + crypto.createHash('sha256').update(chatAppCss()).digest('hex').slice(0, 12)) }
export function chatAppJsHref() { return jsHref || (jsHref = '/chat/app.js?v=' + crypto.createHash('sha256').update(chatAppJs()).digest('hex').slice(0, 12)) }

const AUTH_PAGE = (title, script, body) => '<!doctype html>\n<html lang="en"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><meta name="color-scheme" content="light dark">' +
  '<meta name="apple-mobile-web-app-capable" content="yes"><meta name="theme-color" content="#0a6cff">' +
  '<link rel="manifest" href="/chat/manifest.webmanifest"><link rel="apple-touch-icon" href="/chat/icon-192.png"><link rel="stylesheet" href="' + chatAppCssHref() + '">' +
  '<title>' + title + '</title></head><body><header><h1>' + title + '</h1></header><main class="center">' + body + '<div id="msg" role="status"></div></main>' +
  '<script src="' + script + '"></script></body></html>\n'
export const ENROLL_PAGE = AUTH_PAGE('Add a passkey', '/chat/enroll.js', '<p>Add a passkey for this device. The link is valid once and for a few minutes.</p><button id="go" type="button">Create passkey</button>')

// WebAuthn glue (no inline script on the public origin). Shared helpers, then one flow per page.
const WEBAUTHN_JS = String.raw`'use strict';
function toBuf(s) { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; var r = atob(s), a = new Uint8Array(r.length); for (var i = 0; i < r.length; i++) a[i] = r.charCodeAt(i); return a.buffer; }
function toB64(buf) { var a = new Uint8Array(buf), s = ''; for (var i = 0; i < a.length; i++) s += String.fromCharCode(a[i]); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
function post(path, body) {
  return fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store', credentials: 'same-origin' })
    .then(function (r) { return r.json().catch(function () { return {}; }).then(function (b) { return { status: r.status, body: b }; }); });
}
var msg = document.getElementById('msg'), go = document.getElementById('go');
function say(t) { msg.textContent = t; }
function supported() { return !!(window.PublicKeyCredential && navigator.credentials); }
`;
// where to go after sign-in (n = ?next=): only what the hub itself sends there, /chat/config with its query; one source for both jumps
const NEXT_PATH = String.raw`(n && /^\/chat\/config(\?[A-Za-z0-9._\/?=&%-]*)?$/.test(n) && n.indexOf('//') < 0) ? n : '/chat'`
export const LOGIN_JS = WEBAUTHN_JS + String.raw`
// SameSite=Strict: a navigation from outside (iOS coming back from a file preview, a link elsewhere) arrives without the cookie
// although the session is good, while a fetch from this page sends it. One probe; a jump that comes straight back stops here.
function resume() {
  var key = 'mesh-login-jump';
  try { if (Date.now() - Number(sessionStorage.getItem(key)) < 15000) return; } catch (e) { return; }      // no memory, no loop guard
  fetch('/v1/agentd/machines', { credentials: 'same-origin', cache: 'no-store' }).then(function (r) {
    if (r.status !== 200 || go.disabled) return;      // disabled: the owner is signing in already
    sessionStorage.setItem(key, String(Date.now()));
    var n = new URLSearchParams(location.search).get('next');
    location.replace(n ? ` + NEXT_PATH + String.raw` : '/chat' + location.hash);
  }).catch(function () {});
}
function login() {
  if (!supported()) { say('This browser has no passkey support.'); return; }
  go.disabled = true; say('');
  post('/chat/login/options', {}).then(function (o) {
    if (o.status !== 200) throw new Error(o.status === 429 ? 'Too many attempts. Wait a moment.' : 'Sign-in is not available.');
    var p = o.body.options;
    return navigator.credentials.get({ publicKey: { challenge: toBuf(p.challenge), rpId: p.rpId, timeout: p.timeout, userVerification: 'required', allowCredentials: [] } }).then(function (c) {
      var r = c.response;
      return post('/chat/login/verify', { challenge_id: o.body.challenge_id, response: { id: c.id, clientDataJSON: toB64(r.clientDataJSON), authenticatorData: toB64(r.authenticatorData), signature: toB64(r.signature) } });
    });
  }).then(function (v) {
    if (v.status === 200 && location.hash && !new URLSearchParams(location.search).get('next')) { location.href = '/chat' + location.hash; return; }
    if (v.status === 200) { var n = new URLSearchParams(location.search).get('next'); location.href = ` + NEXT_PATH + String.raw`; return; }
    throw new Error(v.status === 429 ? 'Too many attempts. Wait a moment.' : 'Sign-in failed.');
  }).catch(function (e) { say(e && e.name === 'NotAllowedError' ? 'Cancelled.' : (e && e.message) || 'Sign-in failed.'); }).then(function () { go.disabled = false; });
}
go.addEventListener('click', login);
resume();
`;
// the script is cached for an hour: its hash in the URL keeps an old one from running with a new page
export const LOGIN_PAGE = AUTH_PAGE('Mesh chat', '/chat/login.js?v=' + crypto.createHash('sha256').update(LOGIN_JS).digest('hex').slice(0, 12), '<p>Sign in with your passkey.</p><button id="go" type="button">Sign in</button>')
export const ENROLL_JS = WEBAUTHN_JS + String.raw`
var code = location.hash.replace(/^#/, '');
function enroll() {
  if (!supported()) { say('This browser has no passkey support.'); return; }
  if (!code) { say('Open the link from the hub (it carries a one-time code).'); return; }
  go.disabled = true; say('');
  post('/chat/enroll/options', { code: code }).then(function (o) {
    if (o.status !== 200) throw new Error(o.status === 429 ? 'Too many attempts. Wait a moment.' : 'This link is no longer valid. Create a new one on the hub.');
    var p = o.body.options;
    var pk = { rp: p.rp, user: { id: toBuf(p.user.id), name: p.user.name, displayName: p.user.displayName }, challenge: toBuf(p.challenge), pubKeyCredParams: p.pubKeyCredParams, timeout: p.timeout, attestation: 'none', authenticatorSelection: p.authenticatorSelection, excludeCredentials: p.excludeCredentials.map(function (x) { return { type: 'public-key', id: toBuf(x.id) }; }) };
    return navigator.credentials.create({ publicKey: pk }).then(function (c) {
      return post('/chat/enroll/verify', { code: code, challenge_id: o.body.challenge_id, name: (navigator.platform || 'device').slice(0, 30), response: { clientDataJSON: toB64(c.response.clientDataJSON), attestationObject: toB64(c.response.attestationObject) } });
    });
  }).then(function (v) {
    if (v.status !== 200) throw new Error('The passkey was not accepted.');
    history.replaceState(null, '', '/chat/enroll');
    say('Passkey added. You can sign in now.');
    go.hidden = true;
    setTimeout(function () { location.href = '/chat/login'; }, 1500);
  }).catch(function (e) { say(e && e.name === 'NotAllowedError' ? 'Cancelled.' : (e && e.message) || 'Failed.'); go.disabled = false; });
}
go.addEventListener('click', enroll);
`;

// Management page on the tailnet listener: one-time enrollment link, passkeys, sessions, revoke.
export const REMOTE_ADMIN_PAGE = String.raw`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark">
<title>Remote access</title>
<style>body{font:16px/1.4 system-ui,sans-serif;margin:0;padding:16px;max-width:640px}button{font:inherit;padding:8px 14px;margin:4px 4px 4px 0}li{margin:6px 0;overflow-wrap:anywhere}code{font-size:13px}#link{overflow-wrap:anywhere}</style></head>
<body><h1>Remote access</h1><div id="state">Loading...</div>
<p><button id="mint" type="button">Create enrollment link</button> <button id="revoke" type="button">Sign out everywhere</button></p>
<p id="link"></p><h2>Passkeys</h2><ul id="creds"></ul><h2>Sessions</h2><ul id="sess"></ul>
<script>
'use strict';
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
function call(m, p, b) { return fetch(p, { method: m, headers: b === undefined ? {} : { 'content-type': 'application/json' }, body: b === undefined ? undefined : JSON.stringify(b), cache: 'no-store' }).then(function (r) { return r.json().then(function (j) { return { status: r.status, body: j }; }); }); }
function when(t) { return t ? new Date(t).toLocaleString() : 'never'; }
function load() {
  call('GET', '/v1/remote/status').then(function (r) {
    if (r.status !== 200) { document.getElementById('state').textContent = r.body.message || 'Not allowed.'; return; }
    var b = r.body;
    document.getElementById('state').textContent = b.enabled ? 'Public address: https://' + b.host + '/chat  (phone identity: ' + b.node + ')' : 'Remote access is not configured (remote_host in hub.json).';
    document.getElementById('creds').innerHTML = b.credentials.map(function (c) { return '<li>' + esc(c.name) + ' - added ' + esc(when(c.created)) + ', last used ' + esc(when(c.last_used)) + ' <button data-cred="' + esc(c.id) + '">Remove</button></li>'; }).join('') || '<li>none yet</li>';
    document.getElementById('sess').innerHTML = b.sessions.map(function (s) { return '<li>' + esc(s.ua || 'session') + ' - since ' + esc(when(s.created)) + ', last ' + esc(when(s.last)) + ' <button data-sess="' + esc(s.id) + '">Sign out</button></li>'; }).join('') || '<li>none</li>';
  });
}
document.getElementById('mint').addEventListener('click', function () {
  call('POST', '/v1/remote/enroll-code', {}).then(function (r) {
    var el = document.getElementById('link');
    if (r.status !== 200) { el.textContent = r.body.message || 'Failed.'; return; }
    var url = 'https://' + r.body.host + '/chat/enroll#' + r.body.code;
    el.innerHTML = 'Open this on the phone within 10 minutes (single use):<br><a href="' + esc(url) + '">' + esc(url) + '</a>';
  });
});
document.getElementById('revoke').addEventListener('click', function () { call('POST', '/v1/remote/revoke', { all: true }).then(load); });
document.body.addEventListener('click', function (ev) {
  var t = ev.target;
  if (t.getAttribute && t.getAttribute('data-cred')) call('POST', '/v1/remote/credentials/delete', { id: t.getAttribute('data-cred') }).then(load);
  if (t.getAttribute && t.getAttribute('data-sess')) call('POST', '/v1/remote/revoke', { session: t.getAttribute('data-sess') }).then(load);
});
load();
</script></body></html>
`;

// Headers for the public origin (no inline script or style anywhere).
export const REMOTE_PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'strict-transport-security': 'max-age=31536000',
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'self'; img-src 'self' blob: data:; frame-src about:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
}

export const CHAT_PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; manifest-src 'self'; worker-src 'self'; img-src 'self' blob: data:; frame-src about:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
}

// ---- home screen app: manifest, icons and the push service worker ----

// The service worker handles push, the notification tap and the app shell. The shell (the page /chat, app.js, the versioned css/js,
// the manifest and the icons) is stored in a per-version cache (mesh-shell-<SW_VERSION>): content-hashed (?v=) app.js/app.css are
// cache-first; everything else in the shell is network-first (HTML /chat falls back after ~2.5 s while the fetch refreshes the cache).
// A redirect (the login page) or an error is returned as is and never cached. Everything
// else (/v1/*, /chat/login*, /chat/enroll*, /chat/logout, /chat/taptrace-sw, any POST) bypasses the worker, so no authenticated
// response can enter the cache.
// The payload is JSON { title, body, tag, url, ts } and is shown as is, clipped; a click opens the session
// view: an open window is focused and told where to go, else a new one is opened. The url must stay under /chat.
// A click first leaves the target in the Cache API ('mesh-pending-open', read once by the page when it comes back to the front: a
// suspended iOS home screen app can lose the message), then posts it to every /chat window, focuses one and, when its url differs,
// navigates it. Bump SW_VERSION when this text changes so the change is visible (the worker is revalidated on every load).
export const CHAT_SW = String.raw`'use strict';
var SW_VERSION = '2026-12-24-1';
var TAP_CACHE = 'mesh-pending-open', TAP_LOG = '/chat/taptrace-sw', TAP_KEEP = 5;
var SHELL_PREFIX = 'mesh-shell-', SHELL_CACHE = SHELL_PREFIX + SW_VERSION, NET_TIMEOUT_MS = 2500;
var SHELL_PATHS = ['/chat', '/chat/', '/chat/app.js', '/chat/app.css', '/chat/manifest.webmanifest', '/chat/icon-192.png', '/chat/icon-512.png', '/chat/icon.svg'];
self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (ev) {
  ev.waitUntil(self.clients.claim());
  ev.waitUntil(clearShell(true));      // old worker versions leave their shell caches behind
});
// the page asks which worker runs (docs/MOBILE.md "Version line"): the answer goes back over the MessageChannel it sent
self.addEventListener('message', function (ev) {
  var d = ev && ev.data;
  if (!d) return;
  if (d.type === 'clear-shell') {
    var done = clearShell(false).then(function () {
      var r = { type: 'clear-shell', done: true };
      try { if (ev.ports && ev.ports[0]) ev.ports[0].postMessage(r); else if (ev.source && ev.source.postMessage) ev.source.postMessage(r); } catch (e) {}
    });
    try { if (ev.waitUntil) ev.waitUntil(done); } catch (e) {}
    return done;
  }
  if (d.type !== 'version') return;
  var m = { type: 'version', version: SW_VERSION };
  try { if (ev.ports && ev.ports[0]) ev.ports[0].postMessage(m); else if (ev.source && ev.source.postMessage) ev.source.postMessage(m); } catch (e) {}
});
// delete the shell caches (all of them, or every other version on activate); TAP_CACHE and the tap cache have other names
function clearShell(keepCurrent) {
  if (typeof caches === 'undefined' || !caches || !caches.keys) return Promise.resolve();
  return caches.keys().then(function (names) {
    return Promise.all(names.filter(function (n) {
      return n.indexOf(SHELL_PREFIX) === 0 && (!keepCurrent || n !== SHELL_CACHE);
    }).map(function (n) { return caches.delete(n); }));
  }).catch(function () {});
}
// the cache key of a shell request, or null when the worker must not touch it: same origin, GET, a known path and, outside
// app.css and app.js (content-hashed ?v=), no query string. /chat/ and /chat share the key /chat, and a hash is ignored by the browser anyway.
function shellKey(req) {
  try {
    var u = req && req.url ? String(req.url) : String(req || '');
    var m = req && req.method ? String(req.method).toUpperCase() : 'GET';
    if (m !== 'GET') return null;
    if (/^[a-z][a-z0-9+.-]*:/i.test(u)) {
      var o = (self.location && self.location.origin) || '';
      if (!o || u.indexOf(o + '/') !== 0) return null;
      u = u.slice(o.length);
    } else if (u.charAt(0) !== '/') return null;
    var h = u.indexOf('#'); if (h >= 0) u = u.slice(0, h);
    var q = u.indexOf('?'), path = q < 0 ? u : u.slice(0, q), query = q < 0 ? '' : u.slice(q);
    if (path === '/chat/') path = '/chat';
    if (SHELL_PATHS.indexOf(path) < 0) return null;
    var versioned = path === '/chat/app.css' || path === '/chat/app.js';
    if (query && !(versioned && /^\?v=[^&]+$/.test(query))) return null;
    return path + (versioned ? query : '');
  } catch (e) { return null; }
}
function isShell(req) { return shellKey(req) !== null; }
// a login/error page served under an asset name is not the asset (the page /chat itself may be html)
function shellType(key, res) {
  try {
    var ct = '';
    if (res.headers && typeof res.headers.get === 'function') ct = String(res.headers.get('content-type') || '').toLowerCase();
    return !ct || key === '/chat' || ct.indexOf('text/html') !== 0;
  } catch (e) { return false; }
}
function cacheableShell(key, res) {
  var ok = !!(res && (res.ok !== undefined ? res.ok : res.status >= 200 && res.status < 300));
  var t = res && res.type;
  if (!ok || res.redirected || !(t === undefined || t === 'basic' || t === 'default') || !shellType(key, res)) return false;
  if (key.indexOf('?v=') >= 0) {
    try {
      var cc = res.headers && typeof res.headers.get === 'function' ? String(res.headers.get('cache-control') || '') : '';
      if (!/immutable/i.test(cc)) return false;
    } catch (e) { return false; }
  }
  return true;
}
function cachedShell(key) {
  if (typeof caches === 'undefined' || !caches || !caches.open) return Promise.resolve(null);
  return caches.open(SHELL_CACHE).then(function (c) { return c.match(key); }).catch(function () { return null; });
}
function shellCopy(key, res, ev) {
  try {
    var copy = res.clone();    // before respondWith reads the body: a clone taken later throws "body already used"
    var put = caches.open(SHELL_CACHE).then(function (c) {
      if (key !== '/chat') return c.put(key, copy);
      var h0 = null;           // the page's own asset urls: stored before the page, so a cached page always has its script
      return copy.clone().text().then(function (h) {
        var urls = h.match(/\/chat\/app\.(?:css|js)\?v=[0-9a-z]+/g) || [];
        h0 = urls;
        return Promise.all(urls.map(function (u) {
          return c.match(u).then(function (hit) {
            if (hit) return;
            return fetch(u).then(function (r) { if (!cacheableShell(u, r)) throw new Error('asset'); return c.put(u, r); });
          });
        }));
      }).then(function () { return c.put(key, copy); }).then(function () { return h0 && dropOldAssets(c, h0); });
    });
    put = put.catch(function () {});
    try { if (ev && ev.waitUntil) ev.waitUntil(put); } catch (e) {}
    return put;
  } catch (e) { return Promise.resolve(); }
}
// after a new page is stored: delete the ?v= assets it does not name (each deploy has a new hash)
function dropOldAssets(c, urls) {
  if (!urls.length || typeof c.keys !== 'function' || typeof c.delete !== 'function') return null;
  return c.keys().then(function (reqs) {
    return Promise.all(reqs.map(function (r) {
      var k = shellKey(r);
      return k && k.indexOf('?v=') >= 0 && urls.indexOf(k) < 0 ? c.delete(r) : null;
    }));
  });
}
// cache first for content-hashed (?v=) assets: serve the cached copy, else fetch and store
function cacheFirst(req, key, ev) {
  return cachedShell(key).then(function (hit) {
    if (hit) return hit;
    return fetch(req).then(function (res) {
      if (cacheableShell(key, res)) shellCopy(key, res, ev);
      return res;
    });
  });
}
// network first: a plain 200 is returned and copied, a redirect (sign-in) or an error is returned untouched; a rejected
// fetch (offline) falls back to the copy, and /chat also falls back after NET_TIMEOUT_MS while the fetch refreshes the cache
function netFirst(req, key, ev) {
  var copyDone = null;
  var net = fetch(req).then(function (res) {
    if (cacheableShell(key, res)) copyDone = shellCopy(key, res, ev);
    return res;
  });
  if (key !== '/chat' || typeof setTimeout !== 'function') {
    return net.catch(function (err) {
      return cachedShell(key).then(function (r) { if (r) return r; throw err; });
    });
  }
  try { if (ev && ev.waitUntil) ev.waitUntil(net.then(function () { return copyDone; }, function () {})); } catch (e) {}
  return new Promise(function (resolve, reject) {
    var done = false, t = null;
    function finish(fn, val) {
      if (done) return;
      done = true;
      if (t !== null && typeof clearTimeout === 'function') clearTimeout(t);
      fn(val);
    }
    t = setTimeout(function () {
      t = null;
      cachedShell(key).then(function (r) {
        if (r) finish(resolve, r);
      });
    }, NET_TIMEOUT_MS);
    net.then(function (res) {
      finish(resolve, res);
    }, function (err) {
      cachedShell(key).then(function (r) {
        if (r) finish(resolve, r);
        else finish(reject, err);
      });
    });
  });
}
self.addEventListener('fetch', function (ev) {
  var key = shellKey(ev.request);
  if (!key) return;    // no respondWith: API, login, enroll, logout, taptrace and every POST stay untouched
  ev.respondWith(key.indexOf('?v=') >= 0 ? cacheFirst(ev.request, key, ev) : netFirst(ev.request, key, ev));
});
function safeUrl(u) { u = String(u || ''); return u.indexOf('/chat') === 0 && u.indexOf('//') < 0 ? u : '/chat'; }
function savePending(url) {
  if (typeof caches === 'undefined' || !caches || !caches.open) return Promise.reject(new Error('no Cache API'));
  return caches.open('mesh-pending-open').then(function (c) {
    return c.put('/chat/pending-open', new Response(JSON.stringify({ url: url, ts: Date.now() }), { headers: { 'content-type': 'application/json' } }));
  });
}
// ---- tap trace: the steps of a notification click, kept (last TAP_KEEP taps) in the Cache API for the page to merge and report;
// the worker has no credentials, so it cannot report itself. Every step is recorded and none can stop the next one.
function clipText(v, n) { return String(v == null ? '' : v).replace(/[\u0000-\u001f]+/g, ' ').slice(0, n); }
function noOrigin(u) { return clipText(u, 200).replace(/^[a-z][a-z0-9+.-]*:\/\/[^\/]*/i, ''); }
function tapStep(tr, k, ok, d) { try { tr.steps.push({ t: Date.now(), w: 'sw', k: k, ok: ok, d: clipText(d, 160) }); } catch (e) {} }
function errText(e) { return clipText(e && e.message ? e.message : e, 120); }
// run fn (it may throw or return a promise), record the outcome as a step, never reject
function tapRun(tr, k, fn, show) {
  return new Promise(function (res) { res(fn()); }).then(function (r) {
    tapStep(tr, k, true, show ? show(r) : '');
    return { ok: true, value: r };
  }, function (e) { tapStep(tr, k, false, errText(e)); return { ok: false }; });
}
function saveTrace(tr) {
  try {
    if (typeof caches === 'undefined' || !caches || !caches.open) return Promise.resolve();
    return caches.open(TAP_CACHE).then(function (c) {
      var read = c.match ? Promise.resolve(c.match(TAP_LOG)).then(function (r) { return r ? r.json() : null; }) : Promise.resolve(null);
      return read.catch(function () { return null; }).then(function (old) {
        var taps = old && Array.isArray(old.taps) ? old.taps.filter(function (x) { return x && x.id !== tr.id; }) : [];
        taps.push(tr);
        return c.put(TAP_LOG, new Response(JSON.stringify({ v: 1, taps: taps.slice(-TAP_KEEP) }), { headers: { 'content-type': 'application/json' } }));
      });
    }).catch(function () {});
  } catch (e) { return Promise.resolve(); }
}
function winInfo(c) {
  var s = noOrigin(c.url);
  if (c.visibilityState !== undefined) s += ' vis=' + clipText(c.visibilityState, 12);
  if (c.focused !== undefined) s += ' focused=' + (c.focused ? 'yes' : 'no');
  return s;
}
// The home-screen icon badge travels with the push (counts.badge in hub/notify.js). A browser without the API, or one that refuses
// it, still gets the notification: this is its own waitUntil, kept out of the push handler so nothing there can skip the notification.
function pushBadge(d) {
  try {
    var nb = self.navigator;
    if (typeof d.badge !== 'number' || !isFinite(d.badge) || d.badge < 0 || !nb || typeof nb.setAppBadge !== 'function') return Promise.resolve();
    var pr = d.badge > 0 ? nb.setAppBadge(Math.floor(d.badge)) : (typeof nb.clearAppBadge === 'function' ? nb.clearAppBadge() : nb.setAppBadge(0));
    return pr && typeof pr.then === 'function' ? pr.then(function () {}, function () {}) : Promise.resolve();
  } catch (e) { return Promise.resolve(); }
}
self.addEventListener('push', function (ev) {
  var d = {};
  try { d = ev.data ? ev.data.json() : {}; } catch (e) {}
  var title = String(d.title || 'Mesh chat').slice(0, 60);
  var opts = { body: String(d.body || '').slice(0, 140), icon: '/chat/icon-192.png', data: { url: safeUrl(d.url) } };
  if (d.tag) { opts.tag = String(d.tag).slice(0, 64); opts.renotify = true; }
  ev.waitUntil(self.registration.showNotification(title, opts));
  ev.waitUntil(pushBadge(d));
});
self.addEventListener('notificationclick', function (ev) {
  try { ev.notification.close(); } catch (e) {}
  var n = ev.notification || {}, raw = n.data && n.data.url, url = safeUrl(raw);
  var tr = { id: Date.now().toString(36), app: SW_VERSION, t0: Date.now(), url: url, tag: clipText(n.tag, 64), steps: [] };
  tapStep(tr, 'click', true, 'tag=' + clipText(n.tag, 64) + ' data.url=' + clipText(raw, 120));
  tapStep(tr, 'safeUrl', true, url + (url === raw ? '' : ' (replaced)'));
  ev.waitUntil(tapRun(tr, 'pending', function () { return savePending(url); }, function () { return 'saved'; }).then(function () {
    return saveTrace(tr);      // the early copy: a worker that is stopped later still left the steps so far
  }).then(function () {
    return tapRun(tr, 'matchAll', function () { return self.clients.matchAll({ type: 'window', includeUncontrolled: true }); }, function (l) { return 'n=' + l.length + (l.length ? ' ' + l.map(winInfo).join(' | ') : ''); });
  }).then(function (m) {
    var wins = (m.ok ? m.value : []).filter(function (c) { return String(c.url || '').indexOf('/chat') >= 0; });
    if (!wins.length) return tapRun(tr, 'openWindow', function () { return self.clients.openWindow(url); }, function (w) { return w ? 'opened' : 'no window returned'; });
    var posts = wins.map(function (c) { return tapRun(tr, 'post', function () { return c.postMessage({ type: 'open', url: url }); }, function () { return noOrigin(c.url); }); });
    var c = wins.filter(function (w) { return 'focus' in w; })[0] || wins[0];
    return Promise.all(posts).then(function () {
      if (typeof c.focus !== 'function') { tapStep(tr, 'focus', false, 'unsupported'); return null; }
      return tapRun(tr, 'focus', function () { return c.focus(); }, function () { return noOrigin(c.url); });
    }).then(function () {
      // navigate only when the window shows another target (url without its origin). A target without '#' would be a full load
      // (reload, drafts lost), so both sides get an empty '#' first: '/chat' and '/chat#' are the same place, a hash-only change.
      var t = url.indexOf('#') < 0 ? url + '#' : url, cur = noOrigin(c.url);
      if (cur.indexOf('#') < 0) cur += '#';
      if (typeof c.navigate !== 'function') { tapStep(tr, 'navigate', false, 'unsupported'); return null; }
      if (cur === t) { tapStep(tr, 'navigate', true, 'skipped: the window shows ' + t); return null; }
      return tapRun(tr, 'navigate', function () { return c.navigate(t); }, function () { return 'to ' + t + ' from ' + cur; });
    });
  }).then(function () { tapStep(tr, 'done', true, ''); return saveTrace(tr); }));
});
`;


export const CHAT_MANIFEST = JSON.stringify({
  name: 'Mesh chat', short_name: 'Mesh chat', description: 'Chat with Claude Code sessions over the agent-mesh hub',
  start_url: '/chat', scope: '/chat', display: 'standalone', background_color: '#000000', theme_color: '#0a6cff',
  icons: [
    { src: '/chat/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: '/chat/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    { src: '/chat/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
  ],
})

export const CHAT_ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="96" fill="#0a6cff"/>' +
  '<path d="M128 140h256a32 32 0 0 1 32 32v128a32 32 0 0 1-32 32H252l-72 64v-64h-52a32 32 0 0 1-32-32V172a32 32 0 0 1 32-32z" fill="#fff"/>' +
  '<circle cx="196" cy="236" r="22" fill="#0a6cff"/><circle cx="256" cy="236" r="22" fill="#0a6cff"/><circle cx="316" cy="236" r="22" fill="#0a6cff"/></svg>'

const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0 })
const crc32 = buf => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
function pngChunk(type, data) {
  const head = Buffer.alloc(8); head.writeUInt32BE(data.length); head.write(type, 4, 'latin1')
  const tail = Buffer.alloc(4); tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])))
  return Buffer.concat([head, data, tail])
}

// A size x size PNG of the same icon (blue square, white speech bubble, three dots). Drawn per pixel.
const pngCache = new Map()
export function chatIconPng(size) {
  if (pngCache.has(size)) return pngCache.get(size)
  const u = size / 512
  const inRound = (x, y, x0, y0, x1, y1, r) => {
    if (x < x0 || x > x1 || y < y0 || y > y1) return false
    const cx = Math.min(Math.max(x, x0 + r), x1 - r), cy = Math.min(Math.max(y, y0 + r), y1 - r)
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r
  }
  const raw = Buffer.alloc((size * 4 + 1) * size)
  for (let py = 0; py < size; py++) {
    raw[py * (size * 4 + 1)] = 0
    for (let px = 0; px < size; px++) {
      const x = (px + 0.5) / u, y = (py + 0.5) / u
      let col = null
      if (inRound(x, y, 0, 0, 512, 512, 96)) {
        col = [10, 108, 255]
        const bubble = inRound(x, y, 96, 140, 416, 332, 32) || (x >= 180 && x <= 252 && y >= 320 && y <= 396 && x + (y - 320) * 0.9 <= 252 + 8)
        if (bubble) col = [255, 255, 255]
        for (const cx of [196, 256, 316]) if ((x - cx) ** 2 + (y - 236) ** 2 <= 22 * 22) col = [10, 108, 255]
      }
      const o = py * (size * 4 + 1) + 1 + px * 4
      if (col) { raw[o] = col[0]; raw[o + 1] = col[1]; raw[o + 2] = col[2]; raw[o + 3] = 255 }
    }
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))])
  pngCache.set(size, png)
  return png
}

// Static assets under /chat/, by path -> [content-type, body]
export function chatAsset(pathname) {
  switch (pathname) {
    case '/chat/manifest.webmanifest': return ['application/manifest+json', CHAT_MANIFEST]
    // revalidated on every load so a new worker is picked up; allowed scope /chat so the app page (/chat) is inside it
    case '/chat/sw.js': return ['text/javascript; charset=utf-8', CHAT_SW, 'no-cache', { 'service-worker-allowed': '/chat' }]
    case '/chat/icon.svg': return ['image/svg+xml', CHAT_ICON_SVG]
    case '/chat/icon-192.png': return ['image/png', chatIconPng(192)]
    case '/chat/icon-512.png': return ['image/png', chatIconPng(512)]
    default: return null
  }
}
