// The mermaid renderer frame of the phone page (docs/MOBILE.md "Diagrams"). Diagram text is untrusted and the page holds the owner's
// passkey session, so mermaid runs only here: a page the phone frames with sandbox="allow-scripts" (opaque origin), under its own CSP
// with no network. It answers with SVG text that the phone shows as an <img>, never as markup.
import fs from 'node:fs'
import zlib from 'node:zlib'

export const MERMAID_FILE = 'mermaid-13.0.0.min.js'     // hub/vendor/, sha256 beside it
const MERMAID_PATH = '/chat/vendor/' + MERMAID_FILE

export const DIAGRAM_JS = String.raw`'use strict';
(function () {
  var ORIGIN = location.origin, n = 0;      // the origin of this frame's URL = the page that framed it
  var FONT = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang TC", "Noto Sans TC", "Noto Sans CJK TC", "Microsoft JhengHei", sans-serif';
  function send(m) { parent.postMessage(m, ORIGIN); }
  // secure: keys a %%{init}%% directive or front matter in the diagram cannot change
  function config(theme) {
    return { startOnLoad: false, securityLevel: 'strict', htmlLabels: false, flowchart: { htmlLabels: false }, gantt: { useWidth: 480, rightPadding: 20, axisFormat: '%m-%d' }, theme: theme === 'dark' ? 'dark' : 'default', fontFamily: FONT,
      maxTextSize: 20000, maxEdges: 500, suppressErrorRendering: true,
      secure: ['secure', 'securityLevel', 'startOnLoad', 'maxTextSize', 'maxEdges', 'suppressErrorRendering', 'htmlLabels', 'themeCSS', 'dompurifyConfig'] };
  }
  // Painting, not drawing, can stop the page: dashes far below a pixel on a very wide stroke took 14 s and more (review 12-23).
  // Read as computed values, so attributes, style attributes, <style> rules and var() are all covered. The frame is never shown.
  function calm(el) {
    function dashOk(t) { return t === '' || t === 'none' || (/^[\d.]+(e[+-]?\d+)?(px)?$/.test(t) && (parseFloat(t) === 0 || parseFloat(t) >= 1)); }
    var all = [el].concat(Array.prototype.slice.call(el.querySelectorAll('*'))), far = /url\((?!\s*["']?(#|data:))|@import/gi;
    // attached below, it would ask for outside files (CSP blocks them; an <img> of the picture cannot load them either): take them out first
    all.forEach(function (n) {
      Array.prototype.slice.call(n.attributes).forEach(function (a) {
        if (/^(xlink:href|href|src|srcset)$/i.test(a.name)) { if (!/^\s*(#|data:)/i.test(a.value)) n.removeAttributeNode(a); }
        else if (a.value.search(far) >= 0) a.value = a.value.replace(far, 'none(');
      });
      if (n.localName === 'style') n.textContent = n.textContent.replace(far, 'none(');
    });
    document.body.appendChild(document.adoptNode(el));
    all.forEach(function (n) {
      if (!n.style) return;
      var cs = getComputedStyle(n);
      function set(k, v) { n.style.setProperty(k, v, 'important'); }
      if (!(parseFloat(cs.strokeWidth) <= 20)) set('stroke-width', '20px');
      if (!String(cs.strokeDasharray).split(/[\s,]+/).every(dashOk)) set('stroke-dasharray', 'none');
      if (cs.filter !== 'none') set('filter', 'none');
      if (cs.textShadow !== 'none') set('text-shadow', 'none');
    });
    document.body.removeChild(el);
  }
  // mermaid's SVG says width="100%": as an <img> it needs its own size. Parsed in an inert document, written back as XML.
  function sized(svg) {
    var el = new DOMParser().parseFromString(svg, 'text/html').querySelector('svg');
    var box = String(el.getAttribute('viewBox') || '').split(/[\s,]+/).map(Number), w = Math.ceil(box[2]), h = Math.ceil(box[3]);
    if (!(w > 0 && h > 0)) throw new Error('no size');
    el.setAttribute('width', w); el.setAttribute('height', h); el.style.maxWidth = '';
    calm(el);
    return { svg: new XMLSerializer().serializeToString(el), w: w, h: h };
  }
  window.addEventListener('message', function (e) {
    var d = e.data;
    if (e.source !== parent || e.origin !== ORIGIN || !d || typeof d.id !== 'number' || typeof d.text !== 'string') return;
    function fail() { send({ id: d.id, error: true }); }
    // The page read the type from the source; here mermaid's own reading of it decides (they can differ on odd front matter).
    function allowed() {
      var type = window.mermaid.detectType(d.text);
      if (/^block/.test(type)) return false;      // never: a huge column span stops the page for minutes
      return !d.auto || /^(flowchart(-v2)?|sequence|stateDiagram|er|classDiagram|gantt|pie|xychart)$/.test(type);
    }
    try {
      window.mermaid.initialize(config(d.theme));
      if (!allowed()) return fail();
      window.mermaid.render('m' + (++n), d.text).then(function (r) {
        var out;
        try { out = sized(r.svg); } catch (x) { return fail(); }
        send({ id: d.id, svg: out.svg, w: out.w, h: out.h });
      }, fail);
    } catch (x) { fail(); }
  });
  send({ ready: true, bad: !window.mermaid });      // bad: this browser cannot run the library
})();
`

export const DIAGRAM_PAGE = '<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><title>Diagram</title></head><body>' +
  '<script src="' + MERMAID_PATH + '"></script><script src="/chat/diagram.js"></script></body></html>\n'

// Exact script URLs, not 'self': the frame's origin is opaque, and browsers differ on what 'self' then means. "sandbox" keeps
// it opaque even when the URL is opened directly.
export const diagramCsp = origin => `default-src 'none'; script-src ${origin}${MERMAID_PATH} ${origin}/chat/diagram.js; style-src 'unsafe-inline'; ` +
  "connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts"

let vendor = null      // { raw, gz }, read at the first request

// The chat page may frame one path of its origin, the frame. `origin` is the hub's configured one, never a request header.
export const withDiagramFrame = (headers, origin) => ({ ...headers, 'content-security-policy': headers['content-security-policy'].replace('frame-src about:', `frame-src about: ${origin}/chat/diagram`) })

// -> [headers, body] for a GET of the frame's three files, else null. Public like the other static files: an opaque origin sends no cookie.
export function diagramAsset(pathname, origin, acceptEncoding) {
  const js = 'text/javascript; charset=utf-8'
  const head = (type, cache, body, more) => [{ 'content-type': type, 'cache-control': cache, 'content-length': Buffer.byteLength(body), ...more }, body]
  if (pathname === '/chat/diagram') return head('text/html; charset=utf-8', 'no-store', DIAGRAM_PAGE, { 'content-security-policy': diagramCsp(origin), 'x-frame-options': 'SAMEORIGIN' })
  if (pathname === '/chat/diagram.js') return head(js, 'no-cache', DIAGRAM_JS)
  if (pathname !== MERMAID_PATH) return null
  if (!vendor) {
    const raw = fs.readFileSync(new URL('./vendor/' + MERMAID_FILE, import.meta.url))
    vendor = { raw, gz: zlib.gzipSync(raw, { level: 9 }) }
  }
  const gz = /\bgzip\b/.test(String(acceptEncoding ?? ''))
  return head(js, 'public, max-age=31536000, immutable', gz ? vendor.gz : vendor.raw, { vary: 'accept-encoding', ...(gz ? { 'content-encoding': 'gzip' } : {}) })
}
