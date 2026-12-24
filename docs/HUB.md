**English** · [繁體中文](HUB.zh-TW.md)

# Run the hub, mesh pages and the mobile chat

The hub is the always-on mailbox every session talks to. This file covers its config, mesh pages
and the phone chat. Clients are in [`SETUP.md`](SETUP.md); delivery is in
[`ARCHITECTURE.md`](ARCHITECTURE.md).

## Run the hub

1. Create the hub config `~/.agent-mesh/hub.json` (or point `MESH_HUB_CONFIG` at another file).
   Only nodes listed here can use the hub; everyone else gets `403`. Find node names with
   `tailscale status`.

   ```json
   {
     "nodes": {
       "my-desktop":  { "trust": "ask-human" },
       "my-macbook":  { "trust": "ask-human", "users": ["me@example.com"] },
       "home-laptop": { "trust": "read-only" }
     }
   }
   ```

   - `trust` is the level stamped on messages **sent by** that node: `read-only`, `ask-human`
     (default) or `auto`. It is shown to the receiving agent in the pointer and in `mesh_read`.
   - `users` (optional) pins the Tailscale login that may speak for the node.
   - `hidden: true` (optional) makes the node debug-only: its sessions, asks, reports, tasks and
     pushes never appear on the owner's phone (peers on the passkey origin, threads, session list,
     search, asks, reports, push); terminal sessions still see and reach it (`mesh peers`,
     `mesh_send`). Read at the next config reload, no restart.
   - `decision_reader: true` (optional, default `false`; only literal `true` counts) allows the node
     to read the append-only decision log via `GET /v1/decisions`.
   - Optional top-level keys: `listen`, `pages_listen`, `pages_base_url`, `tailscale_cli`,
     `ttl_seconds` (default 604800 = 7 days), `session_ttl_hours` (default 24: a session silent for
     that long leaves the session list; env `MESH_SESSION_TTL_HOURS`), `max_attachment_mib` (25),
     `blob_quota_mib` (2048).
   - The file is re-read when it changes: delete a node to revoke it immediately.

2. Start it:

   ```sh
   node bin/mesh.js hub        # or: npm run hub, or: node hub/meshd.js
   ```

   The hub listens on **the machine's tailnet IP** (`tailscale ip -4`) port 7710. Wildcard
   addresses (`0.0.0.0`, `::`) are refused. The pages server listens on `127.0.0.1:7711` and
   refuses any non-loopback address. Settings (environment variables):

   | Variable | Meaning | Default |
   | --- | --- | --- |
   | `MESH_HUB_LISTEN` | `host:port` to bind | `<tailscale ip -4>:7710` |
   | `MESH_PAGES_LISTEN` | public pages server, loopback only | `127.0.0.1:7711` |
   | `MESH_HUB_CONFIG` | hub config file | `~/.agent-mesh/hub.json` |
   | `MESH_DATA_DIR` | queue, sessions and pages | `~/.agent-mesh/hub` |
   | `MESH_TAILSCALE_CLI` | path to the tailscale CLI | autodetected |
   | `MESH_HOME` | root of all state | `~/.agent-mesh` |

   On macOS with the GUI app the CLI is not on `PATH`; it is autodetected at
   `/Applications/Tailscale.app/Contents/MacOS/Tailscale` (override with `MESH_TAILSCALE_CLI`).
   On Windows `C:\Program Files\Tailscale\tailscale.exe` is autodetected.

   Binding `127.0.0.1` is possible (the tests do it with a stub identity) but `tailscale whois`
   cannot identify loopback callers, so a real hub on loopback answers `403` to everything. A
   client on the hub machine itself must connect through the tailnet IP.

The Pi deployment (systemd unit, Cloudflare tunnel, standby cold standby, `mesh failover`, the one
rollback command) is in [`DEPLOY.md`](DEPLOY.md).

## mesh pages

A self-hosted replacement for claude.ai Artifacts, served by your own hub.
`mesh_publish {html, title, files?}` from any allowlisted node creates a page with a random
128-bit id and returns `https://<pages_host>/p/<page_id>/`; passing `page_id` adds a new version
(any allowlisted node or session may update any page). `/p/<page_id>/v/<n>/` serves version n,
assets (`files: [{name, b64}]`) are served next to the page. 10 MB per version, the last 20
versions are kept. `mesh_pages` lists pages, `mesh_unpublish {page_id}` deletes a page and all its
versions.

Viewing is public for anyone holding the link (no listing anywhere, unknown ids are `404`).
Publishing only works through the hub on the tailnet. The public server is read-only (anything but
GET/HEAD is `405`), matches only fixed URL shapes on the raw path (no traversal), and sends a
Content-Security-Policy that lets a page load scripts, styles, fonts and images only from itself
and `cdnjs.cloudflare.com`, `cdn.jsdelivr.net`, `unpkg.com` (fonts also Google Fonts), and connect
only to itself (`connect-src 'self'`, `form-action 'none'`), plus `X-Content-Type-Options: nosniff`,
`Referrer-Policy: no-referrer` and `X-Robots-Tag: noindex`.

## Mobile chat

A phone chat with your sessions. The
phone uses the public passkey address of the hub (`https://<remote_host>`, set up once with
[`DEPLOY.md`](DEPLOY.md); the tailnet listener serves no phone UI). You get the online sessions,
tap one, and chat. Sessions answer with `mesh_reply`; the reply lands in the thread. The phone is
the pseudo-session `<phone-node>/mobile`, so everything it sends is stamped with the phone node's
trust level.

```json
{ "nodes": { "my-phone": { "trust": "auto" } } }
```

It is served on the loopback listener behind the Cloudflare tunnel (never on the public pages
server). Peer text is untrusted and always HTML-escaped. It can be added to the home screen
(manifest and icons are served by the hub). Push notifications, the service worker, remote session
start and the known limits are described in [`MOBILE.md`](MOBILE.md).

## Decision log

The hub keeps an append-only decision log in `<MESH_DATA_DIR>/decisions.jsonl` (mode `0600`,
never compacted, never replayed on start; set `MESH_DECISION_LOG=0` to disable writing). Every
decision transition on an ask (`kind === 'ask'`; info notes are not logged) appends one JSON line:

- `answered`: first answer (`answer()`)
- `reanswered`: replaced answer (`reanswer()`)
- `withdrawn`: real transition to `withdrawn` (`withdraw()`, not idempotent repeats)
- `expired`: expiration only when the prior status was `open` (`expire()`; an answered ask that
  times out is not a decision)

### Row schema (v1)

Every row has `v: 1` and all of the following fields (missing values are `null`; `signed` is a
boolean):

`v`, `seq`, `ts`, `event`, `ask_id`, `from_node`, `from_session`, `from_agent`, `project`, `about`,
`dedupe_key`, `question`, `options`, `recommended`, `why`, `risk`, `blocking`, `auto_after_s`,
`signed`, `created_at`, `answer`, `answer_index`, `answer_picked`, `answered_by`, `deferred`,
`auto`, `history`, `withdraw_reason`, `withdraw_answer`, `withdraw_why`, `withdraw_index`,
`expired_reason`, `kind`, `answer_latency_s`, `followed_recommended`.

- `seq`: strictly increasing integer starting from `max(non-empty lines, highest parsed seq)` in
  `decisions.jsonl` at store creation (`0` when absent, so the first row has `seq: 1`).
- Redaction: free-text string fields (`question`, each entry of `options`, `answer`, each `history`
  entry's `answer`, `withdraw_answer`, `withdraw_why`, `about`) are passed through `redact()` before
  writing; non-string values are left as-is.
- `kind`: optional category from `ask_post` (`deploy`, `merge`, `config`, `design`, `scope`,
  `cleanup`, `model`, `data`, or `other`), else `null`.
- `answer_latency_s`: `Math.round((ts - created_at) / 1000)` on the first `answered` event or a
  terminal `withdrawn` (`withdraw_reason === 'answered_in_terminal'`), else `null`.

### `followed_recommended` rule

- `null` when `recommended` is not an integer.
- For `answered` / `reanswered`: `null` if `auto` or `deferred` (delegation is not agreement;
  `deferred` stays its own field); `answer_index === recommended` if `answer_index` is an integer;
  `false` for free text.
- For `withdrawn` with `withdraw_reason === 'answered_in_terminal'`: `withdraw_index === recommended`
  if `withdraw_index` is an integer, else `null`.
- For `withdrawn` (`no_longer_needed`) and `expired`: `null`.

### Read route and `hub.json` flag

- `hub.json` node flag: set `"decision_reader": true` under `nodes.<node>` (only literal `true`
  counts; default `false`). Callers without it record a `decisions.denied` (`result:
  'not_decision_reader'`) entry in `audit.jsonl` and receive `403 not_decision_reader`.
- `GET /v1/decisions?after=<seq>&limit=<1..1000>` (`after` defaults to `0`, must match `/^\d+$/`
  and be a safe integer or `400 bad_after` is returned; `limit` defaults to `500`): reads only the
  needed byte range from `decisions.jsonl` through an in-memory `{ seq, off, len }` byte index
  (no whole-file parse per call), skips unreadable lines, and returns rows with `seq > after` in
  ascending `seq` order up to `limit`: `{ ok: true, rows, next_after, more }` (`next_after` is the
  last returned row's `seq`, or `after` when empty). A missing file (or `MESH_DECISION_LOG=0`)
  returns `rows: []`. Each call records one `decisions.read` entry in `audit.jsonl` with `result`
  equal to the returned row count.
