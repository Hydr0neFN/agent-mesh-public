// Phone page for passkey-signed config approval: GET /chat/config (shell), /chat/config.css, /chat/config.js.
// Public origin => CSP script-src 'self' / style-src 'self': no inline script, no style attribute. The page script
// renders hub data with textContent only, recomputes the signed digest in the browser and refuses to sign when the
// hub's challenge differs. Canonical encoding: see DESIGN (canonical_meta + MESH-CONFIG-APPROVAL-V1 digest).
import { chatAppCssHref } from './chat.js'

export const CONFIG_PAGE = '<!doctype html>\n<html lang="en"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><meta name="color-scheme" content="light dark">' +
  '<meta name="apple-mobile-web-app-capable" content="yes"><meta name="theme-color" content="#0a6cff">' +
  '<link rel="manifest" href="/chat/manifest.webmanifest"><link rel="apple-touch-icon" href="/chat/icon-192.png">' +
  '<link rel="stylesheet" href="' + chatAppCssHref() + '"><link rel="stylesheet" href="/chat/config.css">' +
  '<title>Config approval</title></head><body><header><h1>Config approval</h1></header><p id="cfgnav"><a href="/chat">Back to chat</a></p><main id="cfg"></main>' +
  '<script src="/chat/config.js"></script></body></html>\n'

export const CONFIG_CSS = `#cfgnav{margin:0;padding:10px 16px 0}
#cfg{padding:12px 16px 24px;max-width:720px;margin:0 auto;width:100%;box-sizing:border-box}
#cfg h2{font-size:15px;margin:16px 0 6px}
#cfg p{margin:6px 0;overflow-wrap:anywhere}
#cfg pre{margin:6px 0;padding:8px 10px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;line-height:1.45;white-space:pre-wrap;word-break:break-all;max-height:320px;overflow:auto;background:var(--panel);color:var(--text);border:1px solid var(--line);border-radius:8px}
#cfg details{margin:8px 0}
#cfg summary{cursor:pointer;padding:6px 0;overflow-wrap:anywhere}
#cfg .card{margin:10px 0;padding:10px 12px;border-radius:10px;border:1px solid var(--line);background:var(--panel);font-size:14px}
#cfg .tier1{border-color:var(--line);color:var(--text)}
#cfg .tier2{border-color:var(--bad);background:var(--bad);color:#fff;font-weight:600}
#cfg .item{display:block;padding:12px;margin:8px 0;border:1px solid var(--line);border-radius:10px;background:var(--panel);color:var(--text);text-decoration:none;overflow-wrap:anywhere}
#cfg .badge{display:inline-block;margin-right:8px;padding:1px 8px;border-radius:10px;font-size:12px;border:1px solid var(--line)}
#cfg .badge.t2{background:var(--bad);border-color:var(--bad);color:#fff}
#cfg .muted{color:var(--muted);font-size:13px}
#cfg .err{color:var(--bad);font-weight:600}
#cfg .ok{color:var(--ok);font-weight:600}
#cfg .actions{display:flex;gap:12px;margin-top:16px}
#cfg button{flex:1;min-height:48px;padding:10px 14px;border-radius:10px;border:1px solid var(--line);background:var(--panel);color:var(--text);font-size:16px}
#cfg button.approve{background:var(--accent);border-color:var(--accent);color:var(--accent-text)}
#cfg button.reject{border-color:var(--bad);color:var(--bad)}
#cfg button:disabled{opacity:.45}
`

export const CONFIG_JS = String.raw`'use strict';
var root = document.getElementById('cfg');
var ID_RE = /^cfg_[a-z0-9]{8,32}$/;
var ti = null;

function toBuf(s) { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; var r = atob(s), a = new Uint8Array(r.length); for (var i = 0; i < r.length; i++) a[i] = r.charCodeAt(i); return a.buffer; }
function toB64(buf) { var a = new Uint8Array(buf), s = ''; for (var i = 0; i < a.length; i++) s += String.fromCharCode(a[i]); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }

// ---- canonical encoding (must match DESIGN / config-broker.py) ----
function cpCmp(a, b) {
  var i = 0, j = 0;
  while (i < a.length && j < b.length) {
    var x = a.codePointAt(i), y = b.codePointAt(j);
    if (x !== y) return x < y ? -1 : 1;
    i += x > 0xffff ? 2 : 1; j += y > 0xffff ? 2 : 1;
  }
  var d = (a.length - i) - (b.length - j);
  return d < 0 ? -1 : (d > 0 ? 1 : 0);
}
function ser(v) {
  if (Array.isArray(v)) return '[' + v.map(ser).join(',') + ']';
  if (v !== null && typeof v === 'object') {
    return '{' + Object.keys(v).sort(cpCmp).map(function (k) { return JSON.stringify(k) + ':' + ser(v[k]); }).join(',') + '}';
  }
  return JSON.stringify(v);
}
function canonicalMeta(meta) {
  return ser(meta).replace(/[^\x20-\x7e]/g, function (c) { return '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'); });
}
function u64be(n) {
  var b = new Uint8Array(8), dv = new DataView(b.buffer);
  dv.setUint32(0, Math.floor(n / 4294967296)); dv.setUint32(4, n % 4294967296);
  return b;
}
function concat(parts) {
  var n = 0, i, o, p;
  for (i = 0; i < parts.length; i++) n += parts[i].length;
  o = new Uint8Array(n); p = 0;
  for (i = 0; i < parts.length; i++) { o.set(parts[i], p); p += parts[i].length; }
  return o;
}
function digestFor(patch, meta) {
  var enc = new TextEncoder(), pb = enc.encode(patch), mb = enc.encode(canonicalMeta(meta));
  var magic = concat([enc.encode('MESH-CONFIG-APPROVAL-V1'), new Uint8Array([0])]);
  return crypto.subtle.digest('SHA-256', concat([magic, u64be(pb.length), pb, u64be(mb.length), mb]));
}
function challengeFor(patch, meta) { return digestFor(patch, meta).then(toB64); }
window.meshConfig = { canonicalMeta: canonicalMeta, challengeFor: challengeFor };

// ---- DOM helpers (textContent / createElement only; hub data is never parsed as HTML) ----
function el(tag, cls, text) {
  var e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined && text !== null) e.textContent = String(text);
  return e;
}
function add(parent, child) { parent.appendChild(child); return child; }
function clear() { if (ti) { clearInterval(ti); ti = null; } while (root.firstChild) root.removeChild(root.firstChild); }
function api(method, path, body) {
  var init = { method: method, credentials: 'same-origin', cache: 'no-store' };
  if (body !== undefined) { init.headers = { 'content-type': 'application/json' }; init.body = JSON.stringify(body); }
  return fetch(path, init).then(function (r) {
    return r.json().catch(function () { return {}; }).then(function (b) { return { status: r.status, body: b || {} }; });
  });
}
function errText(r) {
  var b = r.body || {};
  return String(b.message || b.error || ('HTTP ' + r.status));
}
function fmt(sec) {
  if (sec <= 0) return 'expired';
  var m = Math.floor(sec / 60), s = Math.floor(sec % 60);
  return m + 'm ' + (s < 10 ? '0' : '') + s + 's';
}
function nowSec() { return Date.now() / 1000; }
function fail(text) { clear(); add(root, el('p', 'err', text)); add(root, el('p', 'muted')).appendChild(link('/chat/config', 'Back to the list')); }
function link(href, text) { var a = el('a', '', text); a.setAttribute('href', href); return a; }

// ---- patch parsing: hunk-aware so a "+++ x" line inside a hunk is still shown as an added line ----
function parsePatch(patch) {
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

// ---- list view ----
function renderList() {
  clear();
  add(root, el('p', 'muted', 'Loading...'));
  api('GET', '/v1/config/pending').then(function (r) {
    if (r.status === 401) { location.href = '/chat/login?next=' + encodeURIComponent('/chat/config'); return; }
    if (r.status !== 200) { fail(errText(r)); return; }
    clear();
    var items = r.body.items || [];
    if (!items.length) { add(root, el('p', 'muted', 'Nothing waiting for approval')); return; }
    var rows = [];
    items.forEach(function (it) {
      var a = el('a', 'item'), b = el('span', it.tier === 2 ? 'badge t2' : 'badge', 'Tier ' + it.tier), cd = el('div', 'muted');
      a.setAttribute('href', '/chat/config?id=' + encodeURIComponent(String(it.id)));
      add(a, b); add(a, el('span', '', String(it.summary || '').slice(0, 120))); add(a, cd);
      add(root, a);
      rows.push({ it: it, cd: cd });
    });
    function tick() { rows.forEach(function (x) { x.cd.textContent = x.it.status === 'pending' ? fmt(x.it.expires_at - nowSec()) : String(x.it.status); }); }
    tick(); ti = setInterval(tick, 1000);
  }).catch(function (e) { fail('Could not load: ' + ((e && e.message) || e)); });
}

// ---- detail view ----
function renderDetail(id) {
  clear();
  add(root, el('p', 'muted', 'Loading...'));
  api('GET', '/v1/config/get?id=' + encodeURIComponent(id)).then(function (r) {
    if (r.status === 401) { location.href = '/chat/login?next=' + encodeURIComponent('/chat/config?id=' + id); return; }
    if (r.status !== 200) { fail(errText(r)); return; }
    showItem(id, r.body);
  }).catch(function (e) { fail('Could not load: ' + ((e && e.message) || e)); });
}

function showItem(id, d) {
  clear();
  var meta = d.meta || {}, patch = typeof d.patch === 'string' ? d.patch : '', tier = meta.tier === 2 ? 2 : 1;
  var status = String(d.status || ''), expires = Number(d.expires_at) || 0, busy = false, done = false;
  var digest = null, ready = false, mismatch = false;
  var statusLine = add(root, el('p', ''));
  var msg = add(root, el('p', '')); msg.setAttribute('role', 'status');    // right under the status line: the iPhone fold hides anything below the buttons
  var card = add(root, el('div', 'card ' + (tier === 2 ? 'tier2' : 'tier1'),
    tier === 2 ? 'TIER 2: this changes what runs or is allowed on your machine (settings, hooks, executable files)' : 'TIER 1: prose (CLAUDE.md / REFERENCE.md)'));
  add(root, el('h2', '', 'Summary written by the session (it may be wrong - check the lines below)'));
  add(root, el('p', '', meta.summary));
  var files = parsePatch(patch);

  add(root, el('h2', '', 'Lines this patch adds'));
  var addedBox = el('details'); if (tier === 2) addedBox.setAttribute('open', '');
  if (tier === 2) addedBox.open = true;
  var nAdd = 0, nDel = 0;
  files.forEach(function (f) { nAdd += f.added.length; nDel += f.removed; });
  add(addedBox, el('summary', '', nAdd + ' added line(s), ' + nDel + ' removed line(s)'));
  files.forEach(function (f) {
    add(addedBox, el('p', 'muted', f.path + ': +' + f.added.length + ' / -' + f.removed));
    add(addedBox, el('pre', 'added', f.added.join('\n')));
  });
  add(root, addedBox);

  add(root, el('h2', '', 'Full diff per file'));
  files.forEach(function (f) {
    var dt = el('details');
    add(dt, el('summary', '', f.path));
    add(dt, el('pre', '', f.lines.join('\n')));
    add(root, dt);
  });

  add(root, el('h2', '', 'Signing key'));
  var fps = d.key_fingerprints || [];
  if (!fps.length) add(root, el('p', 'muted', 'No signing key reported by the hub'));
  fps.forEach(function (fp) { add(root, el('pre', 'fp', fp)); });
  add(root, el('p', 'muted', 'Compare with the fingerprint the local broker prints for its pinned key.'));

  var actions = add(root, el('div', 'actions'));
  var approve = add(actions, el('button', 'approve', 'Approve with passkey')); approve.setAttribute('type', 'button');
  var reject = add(actions, el('button', 'reject', 'Reject')); reject.setAttribute('type', 'button');

  function remaining() { return expires - nowSec(); }
  function refresh() {
    var live = status === 'pending' && remaining() > 0 && !done;
    if (status === 'pending' && remaining() <= 0) statusLine.textContent = 'Status: expired';
    else statusLine.textContent = 'Status: ' + status + (status === 'pending' ? ' - expires in ' + fmt(remaining()) : '');
    approve.disabled = !live || busy || !ready || mismatch;
    reject.disabled = !live || busy;
  }
  // client-side steps go to the hub audit log (config.trace) so a phone that shows nothing can still be diagnosed from the server
  function trace(step, detail) { try { api('POST', '/v1/config/trace', { id: id, step: step, detail: String(detail === undefined ? '' : detail).slice(0, 300) }).catch(function () {}); } catch (e) {} }
  function say(t, cls) { msg.className = cls || ''; msg.textContent = t; }
  refresh(); ti = setInterval(refresh, 1000);
  trace('open', 'pkc=' + !!window.PublicKeyCredential + ' creds=' + !!navigator.credentials + ' subtle=' + !!(window.crypto && crypto.subtle) + ' status=' + status + ' ua=' + String(navigator.userAgent || '').slice(0, 150));

  reject.addEventListener('click', function () {
    if (approve.disabled) return;
    busy = true; refresh(); say('');
    api('POST', '/v1/config/reject', { id: id }).then(function (r) {
      busy = false;
      if (r.status === 200) { status = 'rejected'; say('Rejected.', 'ok'); } else say(errText(r), 'err');
      refresh();
    }).catch(function (e) { busy = false; say('Reject failed: ' + ((e && e.message) || e), 'err'); refresh(); });
  });

  // The signed digest is computed up front (not in the click): WebKit/iOS only lets navigator.credentials.get run inside the
  // user gesture, and crypto.subtle.digest resolves in a later task, which can cost the click its activation (silent failure).
  digestFor(patch, meta).then(function (dg) {
    digest = dg; ready = true; trace('digest', toB64(dg) === d.challenge ? 'match' : 'MISMATCH');
    if (toB64(dg) !== d.challenge) { mismatch = true; say("The hub's challenge does not match what is shown. Not signing.", 'err'); }
    refresh();
  }).catch(function (e) { trace('digest_error', (e && e.name) + ': ' + (e && e.message)); say('Could not compute the digest: ' + ((e && e.message) || e), 'err'); });

  approve.addEventListener('click', function () {
    trace('approve_tap', 'disabled=' + approve.disabled + ' ready=' + ready + ' status=' + status);
    if (approve.disabled) return;
    if (!(window.PublicKeyCredential && navigator.credentials)) { say('This browser has no passkey support.', 'err'); return; }
    busy = true; refresh(); say('Waiting for your passkey...');
    var p;
    try {      // synchronous call inside the click: keeps the user activation
      p = navigator.credentials.get({ publicKey: { challenge: digest, rpId: d.rp_id, timeout: 120000, userVerification: 'required', allowCredentials: [] } });
    } catch (e) { p = Promise.reject(e); }
    p.then(function (c) {
      var rs = c.response;
      trace('got_assertion', '');
      say('Sending the signature...');
      return api('POST', '/v1/config/approve', { id: id, response: { id: c.id, clientDataJSON: toB64(rs.clientDataJSON), authenticatorData: toB64(rs.authenticatorData), signature: toB64(rs.signature) } });
    }).then(function (r) {
      busy = false;
      if (r.status === 200) { done = true; status = 'approved'; say('Approved. Go back to the session: the local broker applies it.', 'ok'); }
      else say(errText(r), 'err');
      refresh();
    }).catch(function (e) {
      busy = false;
      trace('error', (e && e.name) + ': ' + (e && e.message));
      say(e && e.name === 'NotAllowedError' ? 'Cancelled or not allowed by the browser (' + (e.message || 'NotAllowedError') + ').' : ((e && e.name ? e.name + ': ' : '') + ((e && e.message) || 'Approval failed.')), 'err');
      refresh();
    });
  });
}

// ---- entry ----
(function () {
  var m = /[?&]id=([^&]*)/.exec(location.search || ''), id = null;
  if (m) { try { id = decodeURIComponent(m[1]); } catch (e) { id = ''; } }
  if (id === null) renderList();
  else if (!ID_RE.test(id)) fail('Invalid config id.');
  else renderDetail(id);
})();
`
