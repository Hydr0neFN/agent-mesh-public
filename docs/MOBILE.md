# Mobile remote (phases 1 and 2)

A "Claude Code Remote Control"-like phone UI. The phone talks to the agent-mesh hub, which shows the sessions of
every machine in one list.

**Where the phone UI lives.** The phone uses only the public passkey origin
(`https://<remote_host>`, "Remote access" below). The tailnet listener (`:7710`) serves the sessions' APIs (the
MCP servers, the CLI, `mesh-agentd`) and, to the owner nodes, the passkey management page `/chat/enroll` (mint a
one-time enrollment code, list and remove passkeys, sign out everywhere) and nothing else of the phone: no
chat page, threads, activity, stream, uploads for the phone, push, session control. Parts of this document
written for the tailnet page (phase 1) describe the same page and the same routes, now served on the passkey
origin only. The earlier PermissionRequest-hook prototype (approving permission prompts from the phone) was
dropped.

Status: **phases 1 and 2 are done** (this document; in `master`). Phase 2 = subagents view,
push notifications, and the phone UI at the owner's Cloudflare hostname behind a passkey login (remote
access). Phase 3 (phone-to-session control) is planned, see the end.

## What phase 1 gives you

1. **Home**: every session known to the hub across all nodes, with node, name, online dot, a
   `busy` / `idle` chip (when known), the last activity (terminal activity or chat, whichever is
   newer), a preview line and the unread count. Most recently active first.
2. **Session view = activity feed**: what the session said and did (your prompts typed in the
   terminal, its replies, which tools it ran with a short argument, tool errors), interleaved by
   time with the mesh messages you exchange with it. Live over Server-Sent Events (about a second
   behind the terminal); a "working..." indicator while the session is busy.
3. **Send**: text plus up to 10 attachments, 25 MiB in total per message: photos (camera or library,
   each shrunk on the phone) and any other files, picked together with the paperclip. Each shows as a
   removable chip before sending (see "Composer: several files" below).
   Thumbnails for images in the thread (a tap shows the picture large), buttons for everything else. In the installed
   app a file never leaves the page: text, markdown, JSON, code and logs up to 1 MiB open in a full screen viewer
   (Close, Copy, Share or Save; markdown rendered, everything else shown as text); other files go to the share sheet
   (an Open button when the fetch outlived the tap), or download when the browser cannot share files. A markdown
   table over 20,000 cells shows the file as text. In a browser
   tab they download. A thread export that falls back from sharing takes the same path.

## Design

```
 Claude Code session ── mesh MCP server ──(1) transcript tailer ──POST /v1/activity──┐
   (direct pipe, mesh_read / mesh_reply) └─(2) messages, uploads ──────────────────┐ │
                                                                                  v v
 phone browser ──HTTP (tailnet)──> meshd :7710  GET /chat                      the hub
   <phone-node>/mobile                          /v1/register, /v1/send ...     (messages, activity rings,
                                                /v1/chat/*  /v1/upload /v1/blob  chat log, blobs on disk)
```

- **The phone is a mesh session.** The page registers the pseudo-session `<phone-node>/mobile`
  (`<phone-node>` is the phone's Tailscale node name, resolved by the hub through `tailscale whois`
  like for every other caller) with `POST /v1/register` and `chat: true`, and sends with
  `POST /v1/send` (`from_session: "mobile"`). Sessions see a normal message from the phone and answer
  with `mesh_reply`.
- **Trust.** The hub stamps the message with the trust level of the phone node in `hub.json`.
  With `auto` routine requests are pre-approved, with `ask-human` (the default) the session asks you
  in its own terminal before acting. Activity is read-only: nothing on the phone can make a session
  run anything beyond the normal "a peer sent you a message" path.
- **Chat history.** For sessions named `mobile`, `mobile-2`, ... that registered with `chat: true` the
  hub keeps a text copy of every message to or from them in `<data dir>/chat.jsonl` (1000 entries per
  phone, expires with the message TTL). Attachments are listed in the entries (`atts`) and fetched
  from the blob store.
- **Activity feed.** `mcp/mesh-mcp.js` already runs inside every Claude Code session and knows its
  session id and cwd. `lib/transcript.js` tails
  `<config dir>/projects/<cwd, non-alphanumerics as '-'>/<sessionId>.jsonl` (`CLAUDE_CONFIG_DIR`
  respected; if the directory name does not match, any `projects/*/<sessionId>.jsonl` is used),
  converts new lines into compact events and pushes batches of at most 100 to `POST /v1/activity`
  (session token). It reacts to `fs.watch` (events leave within ~100 ms of the line being written) and
  polls every second as a fallback; a failed push keeps the events (bounded) and backs off. The first
  run starts 256 KiB before the end of the transcript (recent history, not the whole file); the hub
  drops events whose `id` it already has, so a restarted MCP server does not duplicate. The session
  status (`busy` / `idle`) comes from Claude Code's own registry `<config dir>/sessions/<pid>.json`
  (`status`), is pushed with every batch and on change, and is shown only while it is fresh (3 minutes;
  the MCP server refreshes it every minute).
- **Usage limit.** When the session's account is out of usage (the transcript's "You've hit your session
  limit · resets 1pm (Europe/Berlin)" entry is newer than the last answer, `lib/limit.js`), the pushed status
  is `limited` and the payload carries `limit_resets_at` (epoch ms). The hub passes both on:
  `GET /v1/chat/sessions` -> `sessions["<node>/<session>"] = { status: 'limited', limit_resets_at, ... }`, the
  SSE `status` event and `GET /v1/chat/activity` -> `{ status: 'limited', limit_resets_at }`. Messages the phone
  sends to such a session are not lost and do not wake it: they stay queued and are announced once, about a
  minute after the reset; in `GET /v1/chat/thread` an outgoing entry that waits for that has
  `held: { reason: 'usage_limit', resumes_at }`. Status returns to `idle`/`busy` with the next answer or after
  `limit_resets_at` + 60 s.
- **Hub storage of activity** (`hub/activity.js`): a ring of the last 500 events per session in
  memory, mirrored to `<data dir>/activity.jsonl` (append-only, rewritten when it passes 4 MiB or twice
  what the rings need; events older than the message TTL are dropped; rings of sessions that left the
  registry are dropped). Sequence numbers (`seq`) survive a restart.
- **Live updates.** `GET /v1/chat/stream?session=mobile&peer=<node>/<session>` is a Server-Sent
  Events stream: `activity` (id = seq), `status`, and `msg` (the thread changed, fetch it), plus a
  `: hb` comment every 15 s. A new connection replays what came after `Last-Event-ID` (or `?since=`;
  without either the last 100 events). Browsers' `EventSource` cannot send the session token header,
  so the page reads the stream with `fetch` and reconnects itself with `Last-Event-ID`. If streaming
  is not available (or the stream is down) the page falls back to polling every 3 s; while the stream
  is up the poll only runs every 15 s. A first load also gives older `user` / `assistant` text, up to 60
  texts in all, because a busy session's newest events are nearly all tool calls: the stream sends one `older` event
  (`{ peer, events, full_from }`, no id, so it never moves `Last-Event-ID`) after the `activity` events, and
  `GET /v1/chat/activity` without `since`, `before`, `agent` and `limit` has `older` and `full_from` beside `events`.
  `full_from` is the lowest `seq` of those newest events; "Load older" pages with `before=full_from`. A position the
  hub no longer knows gets a `reset` event before that load.
- **Attachments.** All attachment bytes live on disk in `<data dir>/blobs/<32 hex>`; messages only
  hold references (`{ name, size, type?, blob }`), never base64 in the JSON state. Per message: text
  1 MiB, attachments 25 MiB (`max_attachment_mib`). Total disk quota 2 GiB (`blob_quota_mib`): when a
  new upload does not fit, expired messages' files go first, then those of already read messages,
  oldest first; files of unread messages are never evicted (the upload then fails with 507). A file
  is deleted when its message expires (message TTL, 7 days by default), unclaimed uploads after an
  hour. Files stay downloadable after the message was read until then. Older clients still send small
  files inline as base64 (counted in the 1 MiB with the text; the hub writes them to disk too); an
  existing `messages.jsonl` with inline files is migrated at startup.
  - Several files per message: one `POST /v1/upload` per file, then `files: [{ name, blob }, ...]` in
    `/v1/send` (at most 10 files; the blobs together must fit `max_attachment_mib`, else `413 too_large`
    naming the total and the limit, and nothing is claimed, so the uploads can be sent again). The stored
    record keeps the same `files` shape (`[{ name, size, type?, blob }]`) as a single-file message, so
    old messages read as before. Names are made unique inside the message (`image.jpg`, `image-1.jpg`),
    on the hub and again when `mesh_read` saves them under `~/.agent-mesh/inbox/<msg_id>/`.
  - `POST /v1/upload?session=<s>&name=<file name>`: the raw file as the body
    (`Content-Type: application/octet-stream`, `Content-Length` required, streamed to disk, never held
    in memory) with the session token; answers `{ blob, size, type? }`. The blob belongs to that
    session until one of its messages claims it: `files: [{ name, blob }]` in `/v1/send` or
    `/v1/reply`.
  - `GET /v1/blob?session=<s>&msg_id=<id>&n=<index>`: one attachment of a message the session sent or
    received. Images are served inline with the type found from their bytes (png, jpeg, gif, webp);
    everything else as `application/octet-stream` with `Content-Disposition: attachment`. Always
    `X-Content-Type-Options: nosniff` and `Content-Security-Policy: default-src 'none'; sandbox`.
  - `POST /v1/read` with `stream: true` returns files as references; without it (older clients, the
    legacy channel) files up to 1 MiB in total come inline as base64 and the rest as
    `{ name, size, omitted: true }`.
  - The MCP tools stream: `mesh_send` / `mesh_reply` upload each file from disk (`fs.openAsBlob`) and
    `mesh_read` downloads straight into `~/.agent-mesh/inbox/<msg_id>/`; a failed download is reported
    in `attachment_errors` and retried by calling `mesh_read` again. Against a hub without
    `/v1/upload` the MCP server falls back to inline base64 (1 MiB).
- **Stale sessions.** A session whose heartbeat (long-poll) and token calls have both been absent for
  `session_ttl_hours` (default 24, `hub.json` or `MESH_SESSION_TTL_HOURS`) is removed from the
  registry, so from `/v1/peers` and the home list. Its queued messages stay until they expire; a live
  long-poll or a recent token call keeps a session. Nobody can send to a forgotten session (404) until
  it registers again.

### Endpoints added in phase 1

| Endpoint | Auth | Purpose |
| --- | --- | --- |
| `POST /v1/activity` | session token | MCP server pushes `{ session, events[], status?, waiting_for?, limit_resets_at?, housekeeping?, background? }` (max 200 per batch) |
| `GET /v1/chat/activity?session=&peer=&since=&limit=` | phone (chat session) token | events after `since`, `status` |
| `GET /v1/chat/sessions?session=` | phone token | status / last activity / last text per session; `status: 'limited'` + `limit_resets_at` while out of usage |
| `GET /v1/chat/stream?session=&peer=[&since=]` | phone token | Server-Sent Events |
| `POST /v1/upload?session=&name=` | session token | raw attachment upload |
| `GET /v1/blob?session=&msg_id=&n=` | session token (sender or recipient) | attachment download |

Everything is behind the tailnet identity check and the node allowlist as before. The page itself and
its assets are unchanged apart from the new controls.

### Events and privacy

An event is `{ id, t, k, text?, name?, arg? }` with `k` one of `user`, `assistant`, `tool`, `error`.

**Forwarded**: your prompts (text), the assistant's text (truncated to 16000 characters), the name of a
tool call with a one-line summary of one whitelisted argument (`file_path`, `notebook_path`, `command`,
`pattern`, `path`, `url`, `query`, `description`, `skill`; first 120 characters, whitespace collapsed),
and for a failed tool the tool name plus the first line of the error (160 characters).

**Never forwarded**: tool results (any successful tool output), file contents or edits (`content`,
`old_string`, `new_string`, `prompt`, ... are never read), thinking blocks, images, a subagent's
prompt and (in the main feed) its sidechain entries (phase 2 below adds the separate agents view), meta and system entries, `<system-reminder>` blocks inside prompts, local command
output, and the raw transcript lines.

**Redaction** (`redact()` in `lib/transcript.js`) is applied to every string on the MCP side and again
on the hub (`sanitizeEvent`), which also rebuilds each event from the known fields only, so a client
that skips it cannot get a secret or an extra field into the feed. It replaces: PEM private keys,
`sk-...` (OpenAI / Anthropic), GitHub (`ghp_`, `github_pat_`, ...), GitLab, Slack, AWS key ids, Google
API keys and OAuth tokens, Stripe, npm, Tailscale auth keys, Telegram bot tokens, JWTs, `Bearer ...`,
`user:password@` in URLs, `name=value` / `"name": "value"` where the name contains token, secret,
password, api key, access key, private key, credential, authorization or cookie, and `--password x` /
`--token x` flags. It is a best-effort pattern list, not a guarantee: a secret of an unusual shape in a
prompt or a command line can still show up. **Opt out** with `MESH_ACTIVITY=0` in the MCP server's
environment (nothing is tailed or sent); `MESH_ACTIVITY=0` on the hub makes it ignore pushes.

Who can read a feed: only a chat session (the phone) of an allowlisted node, with its token. Who can
write one: only the session itself (its token, key `<caller node>/<session>`).

The photo is re-encoded on the phone (long edge 2048 px, JPEG quality 0.85), which also removes EXIF
data such as the GPS position.

## Setup

1. Hub: add the phone to `hub.json`. The phone's Tailscale node name is **`my-phone`** (shown in the
   Tailscale admin console and in the app under "This device"). The hub reloads the file without a
   restart.

   ```json
   {
     "nodes": { "my-phone": { "trust": "auto" } },
     "session_ttl_hours": 24,
     "max_attachment_mib": 25,
     "blob_quota_mib": 2048
   }
   ```

   `trust` is the level stamped on what the phone sends (`ask-human` makes the session ask you in its
   terminal first). `users: ["you@example.com"]` pins the Tailscale login that may speak for the node.
   The last three keys are optional (defaults shown).
2. Phone: install the Tailscale app, sign in to the same tailnet, keep it connected.
3. Open the public passkey address (`https://<remote_host>/chat/login`, see "Remote access" and
   docs/DEPLOY.md; the passkey is enrolled once from an owner node). Add it to the home screen. The tailnet
   listener no longer serves the page.
4. Sessions appear while their mesh MCP server runs. The activity feed needs the new MCP server
   (restart the Claude Code session after updating); older sessions still show up and chat, just
   without a feed.

## UI and tests

One self-contained HTML file (inline CSS and JS, no CDN, dark/light by `prefers-color-scheme`); the
session id and token live in `localStorage` (try/catch, memory fallback). Enter sends, Shift+Enter
inserts a newline (not while an IME is composing). All text, names and addresses go through
`escapeHtml`; thumbnails are `blob:` URLs created from token-authenticated fetches (CSP
`img-src 'self' blob:`).

### Composer: several files

The paperclip opens a `<input type=file multiple>`, so one pick can hold several photos or files (on iOS:
Photo Library, Take Photo or Choose Files); the camera button keeps taking one photo. Every file becomes
a chip above the text box with its name, size and a remove button (x), and is prepared and uploaded one
at a time: "Preparing..." (a photo is shrunk here to a 2048 px long edge, JPEG q0.85; EXIF is dropped; other
files go up raw), "Uploading...", then ready. Same names get `-2`, `-3`. Send is disabled while any chip is
preparing or uploading (Enter during that time sends as soon as they are done). A failed upload shows its
error on its chip with Retry and remove; the other chips stay, and Send asks to retry or remove the failed one
first. Limits are checked on the phone before the hub is bothered: at most 10 files and 25 MiB in total
(a photo counts at its shrunk size); the toast names the file that does not fit and it is not added. The
hub checks the same on send (`413` when the total is over). Switching to another thread clears the chips.
In the thread, a message with several images shows all thumbnails and downloads for the rest.

- `test/transcript.test.js`: fixture transcript -> events, redaction, tailer, the push loop.
- `test/activity.test.js`: push auth, the ring, `GET` filtering, SSE delivery / resume / heartbeat,
  persistence, status, stale sessions (fake clock).
- `test/attachments.test.js`: upload / download, cap boundaries, quota and eviction, expiry, ownership,
  CSRF, migration.
- `test/mobile-remote-ui.test.js`: the page's script against a DOM shim and a real hub (home list,
  feed with live SSE and resume, polling fallback, photo shrink + upload + thumbnail, file download).
- `test/phone-upload.test.js`: several files per message, the 25 MiB total and 10-file caps, old
  single-file shape, same-name files in the inbox, and the composer's chips (multi-pick, per-file
  state, retry / remove of a failed one, Send disabled while uploading, client-side total cap).
  The earlier `test/mobile-chat*.test.js` still pass unchanged.
- Not covered: real layout and touch behaviour, camera and photo library handling, Safari's stream
  handling on a flaky mobile connection; check those on the phone.

## Security notes

- Only tailnet callers on the hub allowlist can load the page or call any endpoint; the page is not on
  the public pages listener.
- Cross-site requests: every state-changing request must send `Content-Type: application/json`
  (otherwise 415), must not carry a foreign `Origin` (403) and must have `Sec-Fetch-Site` absent,
  `same-origin` or `none` (403). The one exception is `POST /v1/upload`, whose body is the raw file
  (`application/octet-stream`); that content type needs a CORS preflight the hub never answers, the
  Origin / Sec-Fetch-Site rules still apply, and the endpoint needs the session token header, so it is
  no easier to forge cross-site than the JSON endpoints.
- The page is sent with a CSP (`default-src 'none'`, inline script/style only, `connect-src 'self'`,
  `img-src 'self' blob:`), `X-Frame-Options: DENY`, `no-store`, `nosniff`. Attachment downloads carry
  `nosniff` and a sandboxing CSP, and non-images are `attachment`.
- Peer content (message text, activity text, names, file names) is untrusted and always escaped.
- A token is only valid for the phone node it was issued to.

## Error log (hub/errlog.js)

- Every answer with status 400 or more writes one line, `http <status> <code> <METHOD> <route> <ms>ms`, and adds one to
  `<data dir>/errors/<UTC day>.json` (`{"<METHOD> <route> <status> <code>": n}`, kept in memory and written at most every
  30 s and when the hub stops; files older than 30 days are deleted). A route is logged only when the
  hub names it itself; every other path is `other` (the public pages listener: `pages`). No query, body, name or address.
- The passkey page reports its own JS errors to `POST /v1/chat/pageerror` (passkey session and CSRF rules; body
  `{message, at, version}`, 4 KB): at most 5 per page load, 20 per 10 minutes on the hub (429 `rate_limited`). The log
  line is `page error: <file:line:col> v<version> <message>`. A plain `Error` sends only the word `Error` (its text can
  come from the app or the server). From the rest the hub cuts quoted text, IP addresses, anything with `/`, `@` or `#`,
  runs of 16 or more mixed letters and digits, the session names it knows and every non-ASCII run.

## Outbox: a message is never lost when the app goes to the home screen (phone-fixes-5)

An iOS home screen app that is suspended mid-send loses its fetches: the upload, the `POST /v1/send`, or only the answer. Before this change nothing was stored and
nothing retried; a killed app lost the text. Now Send only writes to the **outbox** and clears the composer; delivery is separate.

- **Draft**: the composer's unsent text belongs to one thread and is kept on the phone (localStorage `meshchat.drafts.v1`: 20 threads, 7 days). Another thread starts
  empty; sending and signing out remove it; it follows a thread whose key flips between `node/name` and `node/@conversation`, and a conversation that takes a freed name does not get the draft left there. Until the hub's session list has arrived (the list stored on the phone does not count), a draft of a named session is not shown; it appears once the list confirms the session, unless something was typed meanwhile. Tabs of one browser share the drafts. Picked files are not kept.

- **Entry**: `{ id, to, text, from_session, created, attempts, state, files }`, written BEFORE any network call. `id` is the idempotency key sent with the message.
  Stored in IndexedDB (`agentMeshOutbox`, Blobs fit), else localStorage (`agentMeshOutbox.v1`, only entries without raw files), else memory only (a toast says so).
- **Files**: chips are uploaded before Send (a chip still preparing or uploading makes Send wait, as before), so an entry holds their blob ids. An entry that holds
  bytes instead (`data` Blob, no id) is uploaded from them by the flush; the bytes stay until the hub has the message, so an id the hub lost (restart, the 1 h upload
  TTL) is uploaded again. Without kept bytes the entry fails with "attach it again".
- **States**: `sending` (shown as "sending..." bubble from me), `failed` ("failed - tap to retry", plus discard; discard puts the text back into an empty composer).
  A 200 (also the duplicate answer) removes the entry. A final 4xx (400/403/404/413 ...) marks it `failed` at once with the hub message. 0 / 5xx / 429 / 401 keep it,
  stop the pass and count an attempt; the 5th failed attempt makes it `failed` (a tap resets the attempts). Failed entries are skipped by the flush, later ones go on.
- **Flush**: single flight, oldest first. Triggers: Send, app start, `resumeApp()` (visibilitychange visible / pageshow / focus / notification tap, forced: the
  requests of a suspended page never answer, so a resume starts a new pass and drops the old one), `online`, and a 15 s timer while entries wait and the page is
  visible. Text POSTs up to 60 KiB use `keepalive: true` (extra; iOS support is partial).
- **No duplicate bubble**: the hub's thread entries of the phone's own messages carry `idem`; a pending bubble disappears when the thread lists its key (an entry
  whose answer was lost is then dropped without a retry). After a 200 a "sent" bubble stands in until the thread lists the message.
- Not covered: the digest / session-control sends still post directly. Entries live as long as the browser keeps the site data.

## Known limits

- Push needs the HTTPS address and, on iPhone, the Home Screen app (phase 2); over plain `http://` the page only updates while it is open.
- Only a headless session started from this phone can have its turn stopped (the thread header, or Interrupt on its
  session screen). Starting and stopping sessions works only through `mesh-agentd` on the
  machine (see "Start and stop sessions from the phone"). Otherwise you can only talk
  to sessions that already run with the mesh MCP server. A message to an idle session is written
  straight to its local pipe by its own MCP server, with no model run (the Haiku postman is only an
  opt-in fallback, `MESH_HAIKU_FALLBACK=1`). A session that was already running before the new MCP
  server was installed needs a `/mcp` reconnect to pick it up.
- Subagents are listed with their own compact feed (phase 2); the full detail stays in the terminal.
- The feed starts when the MCP server starts; what the session did before is only visible up to the
  256 KiB backfill.
- One conversation list per phone browser profile. The name `mobile` is held by one browser at a time:
  if `localStorage` is cleared the new browser gets "name in use" until the old registration is offline
  (about 30 s).
- PWA with an offline shell: the service worker serves `/chat` and its static assets (app.js, the versioned css, the manifest,
  the icons) and keeps a per-version cache (`mesh-shell-<SW_VERSION>`). `?v=` assets are cache-first (stored only with
  `immutable`). The rest is network-first; `/chat` also uses the cached page after 2.5 s, and is stored only after its assets. A
  redirect (signed out) or an error is never cached, and `/v1/*`, login/enroll, logout, the tap trace and every POST never
  reach the cache. Chrome may offer a shortcut instead of an install over plain `http://`.
- Offline data cache (page side): the last home list and the last 40 messages of the 5 most recently opened threads sit in `localStorage` `meshchat.cache.v1`
  (cap 300 KB, oldest thread dropped first; no token or session_id). A cold start without a network paints them with an `offline · last updated <time>` banner;
  the next live tick hides it. A message sent while offline stays in the outbox, marked `queued · will send when online` (failed ones keep their retry / discard
  buttons); it goes out with the same id when the phone is back online. Sign-out and a `login_required` answer clear the cache key, the `mesh-shell-*` caches and tell the worker (`clear-shell`).
- Photo capture uses the file input with `capture`; behaviour differs between iOS and Android (iOS
  offers the library as well). HEIC photos are converted by the browser when it decodes them for the
  canvas; a browser that cannot decode the image refuses it with a message.

## Phase 2 (done): subagents view, push notifications, remote access with a passkey

Built on the phase 1 design; same privacy rules, same trust model. Now in `master` (see
docs/DEPLOY.md for the deployment steps the owner approves).

### Subagents view

The session view shows the session's subagents and background tasks, and the home list a small
"N agents running" chip per session.

- **Where it comes from.** (1) The main transcript: an `Agent` / `Task` tool call (or any tool call with
  `run_in_background`, e.g. a background Bash) becomes an agent row (`start`); its tool result links the
  subagent's own transcript (`agentId` of the structured result) and, for a foreground call, ends it; a
  `<task-notification>` entry (status completed / failed / killed + one-line summary) ends a background
  one. (2) The subagent transcripts Claude Code writes next to the session,
  `projects/<project>/<sessionId>/subagents/agent-<id>.jsonl` with `agent-<id>.meta.json`
  (`agentType`, `name`, `description`, `toolUseId`): `createSubagentWatcher` in `lib/transcript.js` tails the
  24 newest (touched in the last 24 h) and emits their events tagged `sub`, plus running / done state
  from the last entry (an assistant turn that ended = done, anything else = running).
  A `<task-notification>` that says the agent "is waiting on its own background work" (status `completed`, but
  the agent may resume on its own) is not an end: it becomes a `state` event with `status: running`, `wait: true`
  and the task id as `sub` (event id `<uuid>:w<n>`), the agent stays in the running tree and is not judged stale
  after 30 minutes (still `unknown` after 6 hours); a resumed call has a new tool-use id, `sub` folds it into the
  one agent. At every (re)start the MCP scans the last 4 MB of the main transcript (`scanWaitingAgents`) for
  such agents not notified again since (younger than 24 h), because the tail only reads the last 256 KB.
- **Events.** `{ k: 'agent', aid, ph: start|link|state|end, status?, name?, atype?, text?, sub?, parent?, bg? }`.
  `text` is the description (120 chars). Subagent feed events are ordinary events (`tool`, `assistant`,
  `error`) carrying `sub`; their text is cut to 300 characters.
- **Privacy** (extends phase 1): the prompt of an Agent call and the first (prompt) message of a subagent
  transcript are never read or forwarded; only `subagent_type`, `name` and `description` of the call, the
  `status` / `agentId` of a structured result and the `status` / `summary` of a notification are; result
  bodies, thinking, tool results (except the first line of a failed one) stay out. Everything is
  redacted on the MCP side and again by `sanitizeEvent` on the hub, which rebuilds the event from known
  fields (labels restricted to `[A-Za-z0-9 _.:-]`, unknown statuses refused, a `user` event with `sub`
  dropped). A `task-notification` is no longer shown as something you typed.
- **Hub.** Three kinds of ring per session in `hub/activity.js`: the session's (`<key>`, 500), the agent
  lifecycle (`<key>#a`, 300) and one per subagent (`<key>#s:<id>`, 100). `hub/agents.js` folds the lifecycle
  events into the list (events fold by `aid`; a `state` event under a subagent's sub id folds into the agent announced with that `sub`): status running / done / failed / stopped, start time, duration, last activity
  line (newest event of the subagent's feed). A "running" agent with no sign of life for 30 minutes is
  shown as stopped, after 6 hours as `unknown`; all agents of a session that is offline (gone, or neither polling
  nor reporting a status) are `unknown` too, so neither the home chip nor the list counts them as running.
  Everything is persisted in `activity.jsonl` with the rest. An agent or background task stopped with `TaskStop`
  (legacy `KillShell` / `KillBash`) ends without any `<task-notification>`: `lib/transcript.js` remembers which
  launch an `agentId` / `backgroundTaskId` / teammate `name` belongs to and emits `end` + `stopped` when the stop's
  tool result is a success (an id from before the tail started is ignored).
- **Endpoints.** `GET /v1/chat/agents?session=&peer=` -> `{ agents, running }`;
  `GET /v1/chat/activity?...&agent=<aid or subagent id>` -> that agent's compact feed (empty when only
  its status is known); the SSE stream sends an `agents` event (initial + on change);
  `GET /v1/chat/sessions` has `agents_running` per session.
- **UI.** An "N agents running" bar under the header of the session view opens the list (running first,
  then recent; card = one label (the type, else the name, else "agent"; never the description), status chip, start time, duration, last line); a card opens
  that agent's feed (working indicator while running, a note when no transcript is available). Back goes
  agent -> list -> session -> home; the composer is only on the session screen. The home list starts at the top when it is entered by navigation (back, hash change); its periodic refresh keeps the scroll position.
- **Agent tree.** A subagent's `meta.toolUseId` is the id of the `Agent` / `Task` tool call that launched it
  (verified on 325 of 325 real meta files that have one; about half of the older ones have none). That tool call
  sits in the main transcript (-> top level) or in another subagent's transcript (-> that subagent is the parent).
  `createSubagentWatcher` reads the main transcript and the newest 64 subagent transcripts incrementally (each byte
  once, at most 4 MiB per poll, only while some `toolUseId` is unresolved; a file is read from its last 16 MiB) and keeps
  a tool call id -> owner map. The parent is named by the owner's aid (`agentKey(its toolUseId)`, else its sub id). The
  `start` event carries `parent` when the owner is known at announce time; otherwise it goes out without, and the poll
  that finds the owner later sends one `{ ph: 'link', sub, parent }` event (id `sub:<id>:parent`). Nothing is guessed
  by timing; no `toolUseId` or an owner that is not found = top level. `sanitizeEvent` keeps `parent` (label
  characters only, never equal to `aid`). `foldAgents` keeps the first `parent` seen (a parent named by sub id maps
  to its aid) and drops one that is the agent itself, not in the list, or would close a cycle; the agents API shows
  `parent` only where there is one, so old events and old clients are unaffected.
- **Tree UI.** The agents list is an indented tree (14 px per level, the guide line is a left border; no
  deeper than 6 levels, no horizontal scroll). One line per agent: type, status chip, start time and elapsed; running
  agents only get a grey line with their last action. Finished agents (done / failed / stopped / unknown) are folded
  into a `done (N)` row per level (N counts the agents below it too); a tap opens it (the rows are in the page
  hidden while it is closed). A finished agent with a running descendant stays visible as the path to it. Agents
  whose parent is not in the list (cut by the 30 shown, or unknown) render at top level. `Running (N)` and the bar
  "N agents running" count over all levels.
- **Limits.** The subagent transcript layout was inspected on real files (read-only) but it is not a public
  format; if Claude Code changes it the rows still come from the main transcript, just without a feed.
  A teammate agent that keeps running between messages is "done" while idle and "running" again when it
  works. Only the newest 24 subagent files are followed.

### Push notifications (Web Push)

- **When.** A push means a session needs you or has finished; mid-work chatter stays quiet. Policy and
  coalescer live in `hub/notify.js` (pure, clock-injected; `hub/meshd.js` feeds it). (1) **Needs you**: the
  session's status becomes `waiting` (Claude Code's registry shows `status: "waiting"` and `waitingFor`, e.g.
  "input needed", for a permission or question prompt), at most once a minute per session, and only for a
  session that has work to wait on: one that has run a turn since the hub saw it, has a conversation in its
  feed, was messaged by the phone (last 12 h) or holds an open ask. A brand-new session idling at its prompt
  or at a startup dialog is silent, also with `push_waiting_any_session`. A session that is `waiting` with `waitingFor` "dialog open" (the owner's own local dialog: `/mcp`, `/model`, `/resume` ...) is never reported, whether it has worked or not, whether the phone messaged it or not (the hub log says `push-needs-skipped reason=dialog-open`). (2) **Finished**:
  busy -> idle after at least `push_min_busy_s` (default 60) of busy time, or always when the phone messaged
  that session in the last 12 h; at most one per session per `push_finished_gap_s` (default 120); not within
  90 s after a `notify: true` push of the same session (it already told you). Housekeeping turns (`housekeeping: true`,
  e.g. `[idle-checkpoint]`, `[keep-warm]`, `/compact`, `compact-now`) never push "finished" (while `[compact-continue]` still does).
  A turn that ends while the session's own background work still runs (subagents, background shells, monitors, detached
  Code Mode scripts) is not finished: the MCP server counts that work from the transcript (`lib/background.js`) and sends it as
  `background` with every status post, and the hub holds "finished" until a turn ends with nothing left running, or until the
  session has been idle with nothing running for `push_background_grace_s` (default 10). The same wait applies to every turn end after
  background work ran in the stretch: Claude Code shows `idle` for about a second between the end of a subagent and the turn that takes
  its result. Any new turn or new background work starts the wait again; the wait is not counted as busy time; a hub stop ends it
  ("finished" is sent at once). Work that never ends gives one "still running" notice per request from the phone. A hold of
  `push_background_notice_s` (default 1800, 0 = never) earns one "Still running in background" push. For an older client that sends
  no `background` the hub counts the running entries of its agents list. (3) A session -> phone
  message (`mesh_send` / `mesh_reply`) is **silent** (chat and badge only) unless the sender passed
  `notify: true`. Blocking asks (Asks v1) still push at once and are not coalesced, so there is nothing to drop for
  them; a queued event that names an ask (the "used your default" note after an auto answer) is dropped when the ask is
  withdrawn (`notifier.drop(askId)` from the withdraw route, which also clears the timer of a queue that becomes empty).
- **Scope.** A per-phone preference: `all` (default; "finished" and "needs you" for every session, subject
  to the rules above) or `mine` (only sessions this phone messaged in the last 12 h). Stored in
  `<data dir>/push-prefs.json` (0600, same save pattern as `push-subs.json`), read and written with
  `GET /v1/chat/push/prefs?session=mobile` -> `{ scope }` and `POST /v1/chat/push/prefs { session, scope }`
  (same auth as the other push routes, also on the remote origin). The phone UI shows a button next to the
  bell, "All" / "Mine", while notifications are on; a tap switches it. `push_waiting_any_session: true` in
  `hub.json` is a legacy alias (treat "needs you" as scope `all` for every phone).
- **Presence, mute, badge.** While the owner is typing in a terminal (a `user` transcript event in the last
  120 s that is not a `[agent-mesh]`, `<teammate-message` or `<cross-session-message` injection), the
  coalescer drops the queued non-blocking pushes instead of sending them (`push_presence_s`, default 120,
  0 = off); blocking asks always push. A phone can mute sessions: `muted` is kept in `push-prefs.json` and
  returned by `GET /v1/chat/push/prefs` -> `{ scope, scopes, muted }`, set with
  `POST /v1/chat/push/mute { session, peer, on }` (at most 50 per phone; the peer string is stored exactly as
  the phone sends it). The payload carries `badge` (capped at 999) when known: blocking and open asks, orphan answers waiting
  for a session pick, and unread reports of a session posted or updated in the last 7 days (a job report does not count; the
  Reports tab still shows every unread one).
  The home-screen icon badge uses that same number: the page calls `navigator.setAppBadge(n)` (`clearAppBadge` at 0) on
  every count change and when it becomes visible, and the service worker does it from each push payload before the
  notification is shown; both are best effort, and a browser without the API is unaffected.
- **Coalescing.** Events are queued per phone and leave after a 10 s window as ONE notification: a single
  event is its own short push (title format below); several give title "3 sessions: 2 finished, 1 needs you"
  and a body listing the session names, clipped like every body (tag `mesh-digest`, click opens `/chat`).
  The same session + kind in a window collapses.
  At most 5 notifications per phone per minute leave the coalescer (over budget, events wait for the next
  window, none is dropped); `hub/push.js` still caps each subscription at 6 a minute and 60 an hour.
  Hub config: `push_min_busy_s`, `push_finished_gap_s` (seconds, `hub.json`).
- **Payload.** JSON `{ title, body, tag, url, ts }`, encrypted (RFC 8291 aes128gcm), under 1 KiB. The text is
  made for a lock screen: **title <= 40 characters, body <= 90**, one line each (`TITLE_MAX` / `BODY_MAX` in
  `hub/notify.js`). Title = `<Action>: <session>`, action first and capitalized so long names never hide it: `Needs you`,
  `Finished`, `New report`, `Message unread`, `New message`; a blocking ask says `Answer needed` and its
  re-notify `Still needs answer`. The session name has whitespace collapsed and the hub's `-` + 8 lowercase
  hex disambiguation suffix dropped (`Proj-deb60dae` -> `Proj`), clipped only when needed to keep the whole title <= 40 (`shortName`, `pushTitle`).
  Body = the full session display name (`shortName(name, BODY_MAX)`), except a report uses `"<name> - <report title>"` clipped to `BODY_MAX` (`clipText` / `pushBody`).
  `tag` = the session (one notification per session),
  `url` = `/chat#/peer/<node>%2F<session>`; the click focuses an open window and navigates it, or opens
  one. The worker refuses any url outside `/chat`.
- **Notification tap with the app already open** (iOS home screen app): a `postMessage` alone is lost when the app is
  suspended, an equal hash fires no `hashchange`, and a url without `#` used to be ignored. So a click (1) first writes the
  target `{ url, ts }` to the Cache API (cache `mesh-pending-open`, request `/chat/pending-open`) inside `waitUntil`,
  (2) posts `{ type: 'open', url }` to every `/chat` window, (3) focuses one and (4) calls `client.navigate(url)` only
  when it exists and the window shows another target (`/chat` and `/chat#` are the same place; a target without `#` is
  navigated as `#`, so it is a hash change, never a reload) (a rejection, e.g. an uncontrolled client, is swallowed); with no window it
  opens one. The page reads the entry (`consumePendingOpen`, see "Tap timing and the trace" below) before its first render and
  after every resume event, and the message handler applies the target too and then clears the entry. `applyOpenTarget(url)` takes the part after `#` (none = home); if it
  differs from `location.hash` it sets it (`hashchange` routes), else it calls `route()` so the view is rendered anyway.
  Every use of `caches` / `serviceWorker` is feature-checked. The page also calls `registration.update()` when it becomes
  visible (at most once a minute) so iOS picks up a new worker; the worker text carries `SW_VERSION` (bump it when the
  worker changes). The app shell is cached network-first and served from that cache only when offline; API calls never are.
- **Tap timing and the trace (F5)**: a real iPhone test showed the app opening without going to the ask, so the page now
  reads the target earlier and later, and records what happened.
  - *Startup*: the pending entry is read after the hub registration and **before the first render**. A usable entry is the
    initial route (hash empty, different or equal all end on `#/asks/<id>` with that ask focused); the home list is not rendered
    first. A cache that does not answer within about 1.6 s does not block the start.
  - *Resume*: `visibilitychange` (visible), `focus` and `pageshow` (while the app is started) read the entry at once and then
    again at about 300, 1000, 2500 and 5000 ms, because the worker's cache write can land after the page is visible. One series at
    a time (a new event restarts it); it stops when the page is hidden or a target was applied (also by the worker's message).
    The entry is deleted **after** it was applied; an expired (> 2 min), malformed or unsafe entry is ignored and deleted at once; a
    `ts` up to 60 s in the future is accepted (clock difference), further ahead it is rejected.
  - *Late repoll at start* (2026-10-23-4): iOS can open the page before the worker's click handler has written the entry, and a cold
    start fires no `visibilitychange`/`focus`/`pageshow`. So when the start read applied nothing, the start also runs the same
    re-read series (`startSeries('start')`: now, 300, 1000, 2500, 5000 ms; it stops when the page is hidden or a target is applied).
    A normal start without a tap only re-reads; it marks no tap and sends nothing.
  - *What is shown* (`shown` steps): after a target is applied the trace records, about 900 and 2500 ms later, `shown` with the
    hash, the active view (asks/peer/ctl/new/older/list), for the Inbox `asks.focus`, `focusDone`, list length, `loaded`, `err`, for a
    conversation its name, the `innerHTML` length of the view and the visibility. If the hash is no longer the target at the first
    check the step is `shown-wrong` (ok:false) and the target is applied once more (`apply reapply: ...`; it never loops). A newer
    target cancels the pending checks of the older one.
  - *Version line*: the bottom of the home list shows `app <APP_VERSION> · worker <version>` in small grey text. The app version
    is the page's `APP_VERSION`, the worker version comes from the controlling worker over a MessageChannel (`{type:'version'}`);
    it reads `unknown` without a controller, with an old worker that does not answer, or after 2 s. If app and worker differ, the
    old worker is still running: close the app and open it again. A test keeps `APP_VERSION` equal to `SW_VERSION`.
  - *Send diagnostics*: **tap the version line** (passkey origin only). The page asks the worker for its version again, merges its
    own trace with the worker's, POSTs it (`POST /v1/chat/taptrace`, authed like every phone route) and shows a toast
    (`Diagnostics sent (app ... · worker ...)` or why not). Without a tap the page sends by itself about 4 s after a tap target
    was applied, and also when a resume series found nothing but the worker's log holds a tap (younger than 3 min) that was
    never reported (`sw-tap`; at most every 30 s). The trace counts as reported only after a 200 answer.
  - *What the owner taps to produce a trace*: (1) background the app, let a blocking-ask push arrive, tap the notification;
    wait about 5 s (the trace is sent by itself); (2) open the app and tap the version line at the bottom of the home list.
    The second step also works without a notification (a trace of the start and the resumes).
  - *Trace format* (page steps `{t, w:'page', k, ok, d}`, worker steps `w:'sw'`; `ok` is true, false or null = neutral;
    at most 100 steps and 7000 bytes in total, the texts are shortened first, then middle steps dropped; origins are stripped from
    every url): `{ app, worker, standalone, vis, href, url, t0, steps, sw }`, `sw` = the newest worker tap from the Cache API
    log (cache `mesh-pending-open`, request `/chat/taptrace-sw`, the last 5 taps) or null. The page copy of the trace is also in
    localStorage `agentMeshChat.taptrace`; an unreported tap survives a restart of the page (10 min).
  - *Steps, worker (`sw`)*: `click` (the notification data), `safeUrl` (the target; "replaced" when it was outside /chat),
    `pending` (the cache write; ok:false = the page will only get the message), `matchAll` (windows: `n=`, url, `vis=`, `focused=`),
    `post` (one per window; ok:false = the message could not be sent), `focus`, `navigate` (`skipped` = the window already showed
    the target; ok:false = unsupported or rejected), `openWindow` (no window existed), `done`. The trace is written once after
    `pending` and again at the end, so a worker that was stopped early still left its first steps.
  - *Steps, page*: `start` (cold start: version, standalone, visibility, href), `pending-read` (`found` / `none` / `expired` /
    `future` / `bad` / `error` / `nocache`, with the age), `apply` (the hash before and after, and whether `hashchange` or
    `route()` rendered it), `message` (the worker's postMessage arrived), `resume:<visible|focus|pageshow>`, `repoll-stop`
    (the page was hidden again) and `repoll-end` (nothing found in five reads), `sw-tap`, `send` / `sent` / `send-failed`.
  - *Reading it*: a tap that worked shows sw `click` .. `done` and in the page `pending-read found` + `apply` (or `message` +
    `apply`). Worker steps but no page `pending-read found` and no `message`: the page never saw the target (look at `vis`, the
    `resume` and `repoll-end` steps and the worker's `post` / `pending`). A worker `pending` ok:false and `post` ok:false: nothing
    reached the page. No `sw` part at all: the worker never ran the click (old worker; compare the version line).
- **Tap on a stale ask (phone-ux-1b)**: only a **blocking** ask sends a push (`pushBlockingAsk`, url `/chat#/asks/<ask_id>`, tag
  `ask:<id>`); a non-blocking ask or a note sends none. A report ("tapped an ask notification, the app did not
  jump") traced to a push for an ask its agent had withdrawn 6 s after posting: `GET /v1/chat/asks` lists open and answered asks only, so
  the Inbox never found the card and re-read the list three times to no effect. Now `?ask=<id>` also returns that one ask when it is
  withdrawn / expired / consumed (the named id only; the counts and the plain list do not change), and the page, when the Inbox was
  entered by a tap (`applyOpenTarget` with `#/asks/<id>`, never by the user's own navigation), judges it once on the first good read: open
  keeps today's focus and scroll (scrolled to again after ~300 ms in case the layout was not settled); answered / withdrawn / expired
  does `location.replace('#/peer/<node>%2F<session>')` (Back does not return to the dead card) with a toast ("That question was
  withdrawn" / "expired" / "already answered"); unknown to the hub after the three retries (1, 2, 5 s) shows "That question is gone" and stays
  on the Inbox (no session is known). Trace steps: `ask-open`, `ask-redirect`, `ask-gone`; the `shown` check does not call the redirect
  "wrong". Tests: `test/mobile-tap-ask-ui.test.js`, `test/phone-asks-want.test.js`. Also note: the "needs you" push (`/chat#/peer/...`) is
  skipped while a dialog is open.
- **Resume after suspension (F3)**: a suspended iOS home screen app keeps its page, but its streams stay "connected" without
  ever delivering or failing, and a list fetch that was in flight never answers (`asks.loading` / `busy` stay set), so a
  tapped push opened an empty Inbox until pull-to-refresh. `resumeApp()` now runs on `visibilitychange` (visible), `pageshow`,
  window `focus` (a burst within 300 ms is one run; a hidden page and the first load do nothing) and after every
  notification-driven `applyOpenTarget` (never debounced). It aborts and drops both event streams (asks and peer, backoff
  reset) and reopens the one the view needs, invalidates what was in flight with generation counters (`asksGen`, `tickGen`: a
  hung or old answer is ignored; a load or tick running over 20 s / 30 s no longer blocks the next one anyway), and reads the
  current view again: the asks list (always, the home badge needs it), home, thread + activity + agents, ctl. Until the first
  answer the Inbox shows `Loading...` instead of `Nothing waiting` (`asks.stale`; cards in memory stay visible), and the
  thread, agents, agent feed and home lists show `Loading...` instead of their empty text (`viewStale`). The push url is now
  `/chat#/asks/<ask_id>`: `route()` accepts `#/asks` and `#/asks/<id>` (`[A-Za-z0-9_-]{1,64}`), highlights the card
  (`.askc.focus`, scrolled to once, an answered target is opened under its fold) and clears the focus when the Inbox is left.
  If the tapped ask is not in the list yet it is read again after 1 s, 3 s and 8 s (three tries, stopping when found or when
  the Inbox is left), and the list call carries `&ask=<ask_id>`: `GET /v1/chat/asks?session=..&ask=<id>` also lists that ask
  when it is beyond the 200-entry cap (same filter and owner scope; a malformed id is ignored). The page is
  `no-store` and the css and `app.js` urls are content-hashed, so no asset version needed a bump; the worker text did not change.
- **Service worker** `GET /chat/sw.js` (scope `/chat/` via `Service-Worker-Allowed`, `no-cache`). It handles `push`,
  `notificationclick` and the app-shell `fetch`: network-first, with a plain 200 copied to the per-version cache
  `mesh-shell-<SW_VERSION>` and served only when offline. A redirect or an error is never cached, and `/v1/*`,
  login/enroll, logout and every POST bypass the worker. The page CSP gained `worker-src 'self'`.
- **Endpoints** (phone chat session token, JSON + same-origin rules as everywhere):
  `GET /v1/chat/push/key` (VAPID public key, number of subscriptions),
  `POST /v1/chat/push/subscribe` `{ session, subscription }`,
  `POST /v1/chat/push/unsubscribe` `{ session, endpoint }`, `POST /v1/chat/push/test`,
  `GET` / `POST /v1/chat/push/prefs` (notify scope, see Scope).
- **Keys and state.** VAPID P-256 keys are generated on first start into `<data dir>/vapid.json` (0600);
  subscriptions in `push-subs.json` (0600, at most 5 per phone, the oldest goes). A subscription endpoint
  must be https on a known push service (Apple, FCM, Mozilla, Windows; extend with `push_hosts`), with
  well-formed keys (the P-256 point is checked), so the hub cannot be told to POST anywhere else.
  A 404 / 410 removes the subscription, five failures in a row too.
- **Rate limit** per subscription: 6 a minute, 60 an hour (further pushes are skipped, never queued); the
  coalescer stays below it with at most 5 notifications per phone per minute.
- **No `web-push` dependency.** The hub has no npm dependencies and runs on a Pi; web push is ~80 lines
  on `node:crypto` (ES256 JWT of RFC 8292, ECDH + HKDF + AES-128-GCM of RFC 8291) in `hub/push.js`. It is
  tested against the RFC 8291 appendix A vector (byte-exact) and decrypted as a push client would. If you
  prefer a maintained library, pin an exact `web-push` version and replace `deliver()` / `encryptPayload()`;
  nothing else depends on how the payload is made.
- **Browsers.** iOS 16.4+ only as a Home Screen app over HTTPS; the bell in the header explains this when it
  does not apply. Android / desktop Chrome work from a normal tab over HTTPS. `MESH_PUSH=0` on the hub
  disables the feature (endpoints answer 404).

### Remote access: the phone over Cloudflare, with a passkey

The owner often turns Tailscale off on the iPhone, and web push needs HTTPS, so the phone UI is also
served at a public hostname (for example `remote.example.net`) through the same Cloudflare tunnel
that serves the pages. This replaces the `tailscale serve` idea. The public ingress is a **separate
loopback listener** (`hub.listenRemote`, default `127.0.0.1:7712`, started when `remote_host` is set in
`hub.json`; the tunnel connects to it, like `hub/pages.js` on 7711). The tailnet listener serves sessions and
the owner's passkey management page only.

- **Identity is a passkey session, never an address.** No `tailscale whois` there. A request is the phone
  only if it carries the session cookie from a successful WebAuthn assertion; it then acts as node
  `remote_phone_node` (default `my-phone`) with that node's `hub.json` trust, so a message sent through
  it is `my-phone/mobile` with my-phone's trust, exactly as over the tailnet.
- **Back without a second sign-in.** The cookie is `SameSite=Strict`, so a navigation from outside (iOS returning
  from a file preview, a link on another site) can reach `/chat` without it while the session is good. The login page
  sends one `GET /v1/agentd/machines`; `200` goes on to `next` (only `/chat/config`) or `/chat` with the same thread
  hash, `401` leaves the page as it is. A jump that comes back within 15 s stays on the login page (a `/chat` that
  loads clears that mark). `login.js` is requested with its hash (`?v=`).
- **Routes.** Public (no cookie): `GET /chat/login` (+ `login.js`, `app.css`), `GET /chat/enroll`
  (+ `enroll.js`; useless without a code), manifest and icons (browsers fetch them without cookies),
  `POST /chat/login/options|verify`, `POST /chat/enroll/options|verify`. With a session: `GET /chat`,
  `/chat/app.js`, `/chat/sw.js`, `POST /chat/logout`, and what the phone needs: `POST /v1/register` (chat
  session `mobile*` only, `chat: true`), `GET /v1/peers`, `POST /v1/send`, `POST /v1/upload`,
  `GET /v1/blob`, `GET /v1/chat/{threads,thread,activity,sessions,stream,agents,push/key,push/prefs}`,
  `POST /v1/chat/push/{subscribe,unsubscribe,test,prefs}`. Everything else is 404 there: `/v1/activity` (the
  sessions' push), `/v1/reply`, `/v1/read`, `/v1/merge`, `/v1/unregister`, pages, inbox, pointers, status,
  `/v1/remote/*`. The session token of the chat session is still needed on the session endpoints (the
  cookie says who the device is, the token which chat session).
- **Only the public hostname.** The `Host` header must equal `remote_host`, the peer must be loopback;
  anything else gets a bare 404. cloudflared forwards the original Host unless the ingress rule sets
  `httpHostHeader` (then it must be the same name).
- **WebAuthn** (`hub/webauthn.js`, own implementation on `node:crypto`, no dependency: the hub has none and
  the needed subset is small and fixed - attestation `none`, ES256 / RS256, user verification required,
  sign counter; `@simplewebauthn/server` would add a dependency tree for features we reject on purpose).
  `rpId` = `remote_host`, origin `https://<remote_host>`; discoverable credentials (no `allowCredentials`,
  so registered credential ids are not handed out); challenges are random, single use, 5 minutes;
  `signCount` must increase when either side is non-zero (synced passkeys that stay at 0 are fine);
  RS256 keys under 2048 bits and points off the curve are refused. Tested against a software authenticator
  that also produces every bad variant (`test/webauthn.test.js`).
- **Enrollment starts on the tailnet.** A WebAuthn credential is bound to the origin of the page that
  creates it, so the ceremony has to run on the public hostname, but nobody can start it from there
  without a **one-time code minted on the tailnet listener**: open `http://<hub>:7710/chat/enroll` from
  an owner node (`remote_phone_node` or any node in `remote_enroll_nodes`; this management page is the only
  phone-related page the tailnet listener still serves), tap "Create enrollment link", open
  the link (`https://<remote_host>/chat/enroll#<code>`) on the phone and create the passkey. The code is
  256 bits, valid 10 minutes, single use, burnt after 5 failed tries; at most 5 passkeys exist; every
  passkey is bound to `remote_phone_node`. Recovery is the same path. (The earlier plan had the
  registration ceremony unreachable from the public listener altogether; that cannot work with WebAuthn,
  hence the code.)
- **Session cookie** `__Host-mesh_remote`: random 256 bits, only its SHA-256 is stored (`remote.json`,
  0600); `HttpOnly; Secure; SameSite=Strict; Path=/`, no `Domain`; **no absolute lifetime**: the
  session lives until logout / revoke / passkey removal. The cookie's Max-Age is 400 days (the browser maximum)
  and is sent again while the session is in use (at most once a day), so it never lapses for a phone that is used;
  a session unused for 400 days is dropped. Passkeys themselves never expire. At most 20 sessions; ended by `POST /chat/logout` ("Sign out" in the header), by "Sign out everywhere" /
  per-session sign-out / removing a passkey on `/chat/enroll` (tailnet, `POST /v1/remote/revoke`,
  `/v1/remote/credentials/delete`), which also closes that session's open event streams. A new login
  creates a new session (no fixation).
- **Rate limiting** for everything before login: 30 requests a minute per address and 120 overall; 5 failed
  logins / enrollments from an address lock it out for 1, 2, 4 ... minutes (max 1 h) with `Retry-After`; a
  success resets it. The address is `CF-Connecting-IP`, believed only because the listener is loopback
  (a value that is not an address counts as one shared bucket). Bodies before login are limited to 16 KiB;
  every login refusal gives the same answer.
- **CSRF**: state-changing requests need `Content-Type: application/json` (`application/octet-stream` for
  the upload), an `Origin` header that is exactly `https://<remote_host>` (missing is refused too) and
  `Sec-Fetch-Site` `same-origin` / `none`.
- **Headers**: no inline script or style on this origin (the page is served as HTML + `/chat/app.js` +
  `/chat/app.css`): CSP `default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self';
  manifest-src 'self'; worker-src 'self'; img-src 'self' blob: data:; base-uri 'none'; form-action 'none';
  frame-ancestors 'none'`, `Strict-Transport-Security`, `X-Frame-Options: DENY`, `nosniff`,
  `Referrer-Policy: no-referrer`, `no-store` (except `app.css` / `app.js` with the current `?v=` hash: `immutable`; `app.js` is `private`).
- **Auth gate for new routes** (`hub/auth.js`, stable interface for phase 3 features):
  `requirePhone(req, { fresh })` -> `{ node, session: 'mobile' }` or throws `HttpError` 401 `login_required` /
  403 `fresh_assertion_required` (fresh = a WebAuthn assertion within 5 minutes: the login itself counts, or a
  step-up: `POST /chat/stepup/options` then `/chat/stepup/verify`, same response shape as the login, only the
  passkey that signed the session in, rate limited like the login; `POST /chat/reauth` does both steps in one
  endpoint: `{}` -> options, `{ challenge_id, response }` -> stamps the session). A step-up challenge is its own
  kind: a login challenge cannot complete a step-up and the other way round. `registerPublicRoute(method, path, handler,
  { fresh })` adds a route to the public listener; the listener does the cookie check, the CSRF rules and the
  freshness check before calling `handler({ req, res, url, phone, readJson })`. Built-in routes win, unknown
  paths stay 404.
- **Rate limits** (`gate()` in `hub/remote.js`): the address is checked first (lockout after repeated failures,
  30 requests a minute); only a request that passes counts against the global ceiling (120 a minute), so one
  address cannot use up the budget and lock the owner out; a request that already carries a valid session
  cookie (`/chat/reauth`, `/chat/stepup/*`) does not count against the global ceiling at all.
- **What this exposes.** Anyone holding a passkey session can read every session's feed and send messages
  and files to any session as the phone. That is the phase 1 power, now reachable from the internet behind
  the passkey; it is not session control (no permission prompts, no starting sessions: phase 3).

### Tests

`test/agents.test.js` (transcript -> agent events and their privacy, the subagent watcher on a synthetic
layout, folding, hub endpoints, persistence, SSE `agents`, the feed with subagents and `waiting_for`),
`test/notify.test.js` (policy and coalescer, clock-injected), `test/notify-hub.test.js` (scope pref route, coalescing end to end), `test/push.test.js` (RFC vector, VAPID, subscription validation, endpoints and CSRF, the triggers
against a mocked push service that decrypts as the phone, rate limit, 410 / 500 handling, the service worker
run in a fake worker scope), `test/webauthn.test.js` (software authenticator: ES256 / RS256, every refusal,
counter), `test/remote.test.js` (enrollment only with a tailnet code, replayed / tampered / regressed
assertions, lockout, 401 without a cookie on every route, forged Origin / Host / content type, the 404
surface, register restrictions, the phone flow, lifetimes and revocation, state on disk),
`test/mobile-agents-ui.test.js` (chip, bar, list, agent feed, bell, the remote variant of the script); the
`hub/auth.js` interface (401 without a session, fresh / step-up, registered routes) is in `test/remote.test.js`.
Not covered: a real iOS / Safari passkey and push delivery, the real push services, Cloudflare in front (header
passing, the `Host` the tunnel sends), Claude Code changing the subagent transcript format; check these
after the deploy steps.

## Start and stop sessions from the phone (`mesh-agentd`)

Status: built on `proto/remote-agentd`, now in `master`. Needs the passkey ingress (phone over
Cloudflare). It uses the real `hub/auth.js` and `hub/audit.js`
(see "Integration" below).

### What the phone does

- **Home -> "+ New session"** -> pick a machine (only those whose agentd is online) -> pick a directory: **its**
  presets first, then a folder browser that starts at the machine's home directory (tap a folder to enter it,
  "Up", "Use this folder", or type an absolute path, e.g. on another drive) -> optional prompt and name, and the
  mode (headless or terminal window, the machine's default is preselected; the permission mode is shown, it is
  set on the machine) -> Start. **Take photo** / **Attach files** add up to 10 files (25 MB in total): the agentd saves them
  under `~/.agent-mesh/inbox/start-<id>/` before the session runs, and the prompt ends with their paths. When a file cannot be
  fetched, nothing starts and the form keeps the attachments. By default any directory on the machine can be picked (`roots`, below).
- **"Started from here"** on the home list shows the sessions an agentd started that are running, starting or
  idle (headless sessions wait between messages), each with a **Stop** button (tap once to arm, again to stop).
  Tapping a row opens the session: its title, status, the last answer (the `result` of the last `claude -p` run,
  redacted, at most 2000 characters), and a box to **send a message** to it.
- **Interrupt** (session screen, headless sessions): kills only the run in progress (`claude -p`, by pid and its
  process tree) and drops what was queued for it, but leaves the session `idle` and resumable: the conversation
  stays and the next Send runs `claude -p --resume` as usual. Nothing is written to mark the session stopped.
- Unlike Stop, Interrupt needs the passkey session but **no fresh assertion** (`POST /v1/agentd/interrupt
  { node, id }`, audited as `agentd.interrupt`): it ends a turn, it never starts anything, and the session stays
  resumable. A window session answers `interrupt_unavailable`; a session with no turn running `not_running`.
- **Stop this turn** (thread header): while a headless session started from this app is busy, its thread header shows a
  **Stop** button next to Mute (tap once to arm, again to stop). It interrupts only that session's current turn, the
  toast says how many queued messages were dropped, and the session stays resumable. Not offered for window sessions
  or sessions this phone did not start.
- **Resume**: `POST /v1/agentd/resume { node, id }`, a passkey session with a **fresh assertion** like Start/Send/Stop,
  audited as `agentd.resume`. It never starts a process: it lifts the stop mark (the session is resumable again), and
  the next Send continues the conversation with `claude -p --resume`. The Resume button shows on a stopped session's
  screen and in its thread ("Resume and send" when a message is typed). An idle session whose machine is offline takes
  a send through `POST /v1/agentd/send`, which runs `claude -p --resume`.
- The hub keeps a killed turn `busy` for up to 3 minutes (the run's hooks never report idle), so after a successful
  stop the phone hides the button for that time; sending a new message from the thread shows it again.
- Listing machines, presets, folders and sessions needs the passkey session. **Start, Send and Stop need a fresh
  passkey assertion** (`registerPublicRoute(..., { fresh: true })`: a passkey login or step-up within the last
  5 minutes). When it is older the hub answers 403 `fresh_assertion_required`; the page then runs the passkey
  prompt itself (`stepUp()`: `POST /chat/reauth`, `navigator.credentials.get`, `POST /chat/reauth`) and repeats
  the call.
- **Rename** (session screen, headless sessions): sets a new name that Claude Code shows in `/resume` and the terminal
  title. The official mechanism is the documented `claude --name <title>` flag ("shown in the prompt box,
  /resume picker, and terminal title"); verified with the real CLI that `claude -p --resume <id> --name X`
  appends a new `custom-title` entry to the same transcript. So the agentd applies the new title with the
  **next** `-p` run of the session (the page says "applies with the next message"), and the mesh name follows
  through the existing title handling of `lib/claude-session.js`. A session titled by the ~/.claude `session-title`
  hook (`nameSource`/`by` = `hook`) uses that title as its mesh name; an owner rename (phone or `/rename`) replaces it.
  There is **no official way to rename a
  conversation that an interactive `claude` holds** (a model cannot run `/rename`) or a terminal-window session,
  so those are refused (`rename_unavailable`, rename them at the machine). Claude Code's own title files are
  never written by the agentd. Needs the passkey session, not a fresh assertion; audited as `agentd.rename`.
- **Finding them at the machine.** Every phone-started session is named `📱 <name or the start of the prompt>`
  (`claude --name`, which Claude Code stores as the session's `custom-title`, the same thing `/rename` does), so
  they stand out in the interactive `/resume` picker. The session id is chosen by the agentd (`--session-id`),
  so the conversation is the same one whether the phone or the terminal continues it.

### Todo list

The home tile **Todo** badges the number of open items (`GET /v1/chat/todos`; a failed read shows an empty list
and no toast). `#/todo` lists the open items and a collapsed "Closed (N)" part, `#/todo/new` is the add form and
`#/todo/<id>` the edit form (passkey origin only, the same gate as `#/new`). For a todo with questions, `#/todo/<id>`
from a push opens its card in the list instead; **Edit** opens the form. The top line counts the unanswered
questions of the open items and the sessions that asked them ("8 questions, 4 sessions"). Order: items whose asking
session is live (`origin_live`) first, then the oldest first.

Every card is collapsed until its head is tapped; several can be open at once, and each keeps its own drafts, target,
send state and errors. The head shows the title, the asking session and its machine ("Added by you" for the owner's
own items), a live / ended dot, the state ("3 questions", "1 left", "Sent to <target>, 1 left", "Sending...",
"Delivery not confirmed", "Not sent", "Not confirmed" after a lost reply) and the age. An open card shows the summary, the result a session reported, the
latest run (status dot, status and the first line of its `last_result`; tapping it opens `#/ctl/<node>/<id>`),
**Details** (the handoff) and a quiet row: Edit, Done, Drop (closed items: Edit, Reopen). A card without questions
also shows the target chip (`node · directory basename · model/effort`), the origin badge ("from <node>/<name>") and
**Start**. Done and Drop are the owner's; a todo without questions never closes itself.

**Questions.** Each question has its text, a short why, option buttons (the recommended one is marked and never
preselected; a second tap clears the choice) and a text field that grows. The bar under them is a **Send to** list and
**Send N of M** (disabled at 0 answers). The default target is the asking session while it is live, else **New
session** in the todo's directory with its model, effort and mode ("Start with N answers"); the other live sessions are
in the list. The default is fixed when the card is opened: if that target goes away, the bar says so and the owner picks,
no other target is chosen. Every session target is sent with its conversation (`target.conv`), so a later session with the
same name never gets the answers: a name that another conversation took since the pick counts as gone, and a session
without a conversation id is not offered. `POST /v1/chat/todos/answer { id, rev, send_id, answers, target }` sends (the agentd
paths need a fresh passkey); the hub writes the message. The same answers to the same target after a lost reply reuse the
`send_id`; while such a send is open the card has **Retry**, which posts it again unchanged. An edit after a lost reply
removes **Retry** (it must not send what the card no longer shows): **Send** posts the current answers under a new
`send_id`, and if the first send had arrived the card says so. While a send is on its way
its fields are read-only. After a send the card collapses, sent answers are read-only and open questions stay answerable.
`409 stale_todo` keeps the drafts, loads the new card and says "The questions changed, check again"; `409 target_gone`
keeps the drafts and asks for a target again. An unconfirmed delivery shows "Delivery not confirmed" with **Check** (opens
that session) and **Release** (`POST /v1/chat/todos/answer/release`, the questions become unanswered again and the drafts
come back; `409 already_read` says the session has the answers). A send the hub takes back because the session ended
before reading it shows "Not read, send again", with the answers filled in; if the session had been handed the message
it shows "Read not confirmed" and the hub's words ("it may have seen the answers"): sending again can be a duplicate. A sent card whose session is offline offers
**Take back** (the same route): the page cannot tell whether the session read the answers, so the hub refuses when it did
(`409 not_unknown`) and the box goes away until that session is next seen offline.

Typed text is never thrown away while the todo is open. Drafts are kept in `localStorage` under the question's text: they
follow the same text to a new question id (a pick only if the options are the same). When a question is replaced or
answered elsewhere, its unsent text stays on the card as "Your text for the old question" with **Copy**; clearing the
field removes it. Drafts of sent answers are hidden, and all drafts go when the todo closes. A redraw or a poll patches
the list in place, so it never takes the focus, the keyboard, the caret or an open card away.

**Todo reminder.** The edit form has a *Notify me at* date and time field (the phone's local time; the hub stores UTC milliseconds as
`notify_at`) and a *Clear notify time* button; the card shows it as a `Notify <time>` chip, `Notified <time>` once sent. The hub
(`notifyDueTodos`, every 10 s and once at start) sends one web push (title `Todo reminder`, body the title, tap opens `#/todo/<id>`) to every
subscribed phone for each open todo whose time has come, then stores `notified_at`, so a restart does not send it twice and a time that
came due while the hub was down goes out at start. A changed time clears `notified_at` (re-armed); the same time does not. A
done or dropped todo is not reminded. With no subscribed phone nothing is marked sent; the next tick retries.

**Start** opens "+ New session" prefilled: the target machine and directory (on another machine a banner says
"Todo directory: <dir> (other machine): pick a directory"), the model, the effort, the mode, the name (the title,
at most 60 characters) and the start message: the title, the handoff when set, and a final line
`[todo <id>] When this work is finished, call the mesh tool todo_result with id "<id>" and a one-line result.`
The form says "From todo: <title>" (and, for a session-written item, "Written by session <origin>: read the prompt
before Start"). `POST /v1/agentd/start` carries the todo id, so the hub links the run after a successful start; the
prefill expires after 10 minutes or when `#/new*` is left.

**Send to** (the select beside the button; the todo card and the detail screen) picks where the work goes. Its first
option, **New session**, is the **Start** flow above (the directory is picked there). Below it, one group per machine
lists the live sessions of that machine: agentd sessions (running, starting or idle; labeled by title or name) and
online mesh peers (their session name); a session in both lists is shown once, as the agentd entry. With a session
chosen the button reads **Send** and opens a confirm sheet: a textarea prefilled with the start message (editable, at
most 8000 characters), **Send** and **Cancel**. An agentd session gets `POST /v1/agentd/send { node, id, text, todo }`
(fresh passkey assertion like Send in a chat); a mesh peer gets `POST /v1/send { to, text, from_session, todo }`. The
hub records the run, so it shows on the card right away: a peer run as "-> <node>/<session>" with that peer's
online/offline state (tap opens the chat thread), an agentd run as before from the session list. A failure keeps the
sheet open with the hub's error; an empty message is not sent. Sessions and terminals use `mesh todo add|list|result`
instead of the phone screen.

**-> Todo** on a report or an ask card opens the add form prefilled: title = the first line of the report title or
the question (at most 160), handoff = the full text (at most 8000) plus a "Source:" line, target = the sending
session's machine (and directory when it sent one), source = `{ kind, ref, peer }`. Sessions park work with the
`todo_add` MCP tool and report a one-line result with `todo_result`; a session-written todo cannot set its mode.

#### Todos with questions

A session or the CLI can ask the owner several things in one todo: `todo_add` with `summary` (1..300) and
`questions: [{ q, options?, recommended?, why? }]` (`q` 1..500, up to 6 options of 1..80, `recommended` an option
index, `why` 1..160), or `mesh todo add --questions-file <json>` (an array of questions, or `{ summary, questions }`).
At most 10 questions per todo, answered ones included; texts are redacted like ask texts. The record gets `rev`,
`summary`, `questions` and `sends` (schema stays 1; an older hub loads and keeps them).

- One card per asking session: the `key` counts per conversation (CLI: per node and `--from` name), so many are open
  side by side and never share state. The same key while the todo is open updates it (no 10 minute limit): a question
  with the same text and options keeps its id and answer, a new one is appended, a missing unanswered one is
  `withdrawn`, an answered one never changes. The limit of 30 open per node holds back new adds only.
- One push when the todo is created ("Questions from <session>"), none on an update, none while the owner-mode night
  switch is on at the asking machine (`quiet: true`).
- `GET /v1/chat/todos` adds `origin_peer` (the asking conversation's current "node/session", or null) and
  `origin_live` to session and CLI todos.
- The owner answers any of the questions once (`POST /v1/chat/todos/answer`) and picks where the answers go: a live
  session, an agentd session or a new one (the agentd targets need the same fresh passkey as send and start). The hub
  writes the message; question and option text are one line each. Unanswered questions are named as parked, not
  approved. A target that is gone gets nothing, and no other target is picked.
- A session target is a conversation, not a name: send `target.conv` (or `target.to` as `node/@conv`), else 400
  `bad_target`. It must be the conversation that would get the message, else 409 `target_gone`. A session without a
  conversation id (an old client) cannot be a target (409 `target_gone`). `origin_peer` is null once the asking
  conversation has no session record.
- Only the conversation the answers were sent to reads them. If it ends (or the message expires) before reading,
  the message is withdrawn and the answers go back to unanswered (`send.released`, error `target_gone`).
- Node routes never return answers (`answered: true` only). Only the asking conversation, a conversation the answers
  went to, or the run started for them closes the todo with `todo_result`; others only record the result.
- The send and its answers are on disk before the delivery, which happens once. The same `send_id` again returns the
  stored result. `failed` returns the answers to unanswered. `unknown` (a crash or a timeout in between) keeps them
  until the owner releases them (`POST /v1/chat/todos/answer/release`); 409 `already_read` if the session got the
  message after all. Release also takes back a `sent` answer the session did not confirm reading, once it is
  offline; if the message had been handed to it, `send.error.message` says it may have seen the answers.
- `todo_result` closes such a todo (`closed_by: "session"`) once every question that was not withdrawn has an answer;
  before that it stays open and shows the result. The owner can reopen it.

### How a session is run (research, verified, decision)

Checked against the current Claude Code docs (code.claude.com: CLI reference, sessions, permission modes,
remote-control) and, once, against the real `claude` 2.1.308 (haiku, a scratch directory, a trivial prompt).

**Default: headless, `claude -p`, one run per message.** The owner works in the CLI and uses `/resume` a lot, so a
phone session is a normal Claude Code conversation that happens to be driven by `-p` runs:

- start: `claude -p --output-format json --session-id <uuid> --name "📱 …" --permission-mode … [--model …]
  [--allowedTools …]` in the chosen directory, the prompt on **stdin** (no phone text on any command line);
  the JSON result has `result` and `session_id`.
- every further message: `claude -p --output-format json --resume <uuid> …` (same flags, no `--name`), started by
  the agentd itself, **one run at a time per session**; further messages wait in a queue (at most 5, in order).
- verified with the real CLI: the `-p` start created `projects/<dir>/<uuid>.jsonl` with the `custom-title`
  `📱 verify agentd`; the `-p --resume` run answered from the first run's history (it repeated the word asked
  about), appended to the same file, and the transcript holds one session id throughout, so `claude --resume` /
  `/resume` at the machine continues exactly this conversation.
- `--output-format json` rather than `stream-json`: the phone needs the final answer, not a live token stream,
  and parsing one JSON line is cheaper and more robust. The live feed of the session on the phone (tools it
  ran, ...) is what the mesh MCP server already provides while a run is alive (it tails the transcript); that
  part was **not** verified here (no hub in the check).

**Option: `mode: "window"`** (config, or chosen on the phone): a new terminal window running interactive `claude`
(Windows `cmd /c start`, optional `wt.exe`; macOS `osascript` -> Terminal) through `mesh-agentd run-session`, with
the same `--session-id` and `--name`. On macOS the window runs claude inside its own tmux session
(`tmux new-session -s cc-mesh-<id>`) when tmux is installed, so that the idle-checkpoint and `haiku-compact` injector
(`tmux send-keys`) can reach a phone-started session; config `"tmux": false` switches this off, `"tmux": "<path>"`
names the binary. A normal interactive session: permission prompts answerable at the machine,
the direct pipe and the feed work. On a machine without a terminal (Linux) it falls back to headless.

| Option | Verdict |
| --- | --- |
| `claude -p` + `--resume`, run by the agentd | **Default.** Works unattended, no desktop needed, no window, output captured. |
| New terminal window, interactive `claude` | **Option** (`mode: window`). |
| Agent SDK | Same engine as `-p` with more plumbing; no benefit here, extra dependency. |
| `claude --bg` (background sessions, `claude stop <id>`, `claude attach`) | Exists in 2.1.308. **Not verified** with the mesh MCP server / direct pipe in a supervisor-managed session, so not used. |
| `claude --remote-control` | Goes through claude.ai; this project talks through its own hub. |

**Messages to a session an interactive `claude` holds.** If the owner has the conversation open in a terminal
(Claude Code's registry `<config dir>/sessions/<pid>.json` has the session id and a live pid that is not one of
the agentd's own runs) the agentd never runs `-p --resume` next to it. If that session's mesh MCP server is online
on the hub (a peer of this node with that Claude session id), the phone message is delivered as an ordinary mesh
message from `<node>/agentd` ("Message from the phone: ..."), stamped with this node's trust level, so the
direct pipe write wakes the session and it shows in the terminal; the phone gets `delivered`. If it is not reachable through
the mesh the message is refused (`session_busy`), never run concurrently. Only when no live interactive process
holds the conversation does the agentd run it itself (this includes a window session whose window was closed).

**Permissions in `-p` runs.** The agentd's default is
`--permission-mode bypassPermissions`: **a phone-started session runs every tool without asking.** It is set in
the local `agentd.json` (`permission_mode`, default `bypassPermissions`, overridable per
directory, e.g. `"permission_mode": "acceptEdits"` or `"default"` with `"allowed_tools": ["Read", "Bash(npm test)"]`
for a directory you trust less). The hub and the phone cannot change it (the phone sees it, read-only). With a
non-bypass mode a `-p` run denies what the mode does not allow (there is no phone-side approval of
permission prompts: that prototype was dropped). What bypass means for the safety of this feature is why Start
and Send need a fresh passkey assertion and why the roots and presets are local.

Stopping: a headless session's current run is killed by pid (the agentd started it and holds the pid), the queue
is dropped and the session is closed (the conversation stays resumable at the machine); a window session's
`claude` is killed by the pid the runner recorded. Windows `taskkill /PID <pid> /T /F` (the process and its child
MCP servers; a console program has no window to close, so the polite form never works), elsewhere SIGTERM then
SIGKILL after 5 s. Never by image name; `taskkill /IM` appears nowhere.

### Home layout, running-subagent chips, the "limited" status

- **Home order**, top to bottom: an Inbox / Search / New session tile row (the Inbox tile carries the ask badge), then
  groups: Needs attention (n), Pinned, Online, the Older sessions row. Each group is a
  rounded card (`.grp`) of rows.
- **One row per phone-started session**: a session started from the phone shows as **one** row, merged with its mesh
  peer by the Claude session id, and that row carries the **Stop** button. "Started from here" lists only the
  sessions that have no mesh row yet.
- **Bottom dock** (element `#dock`, in the composer above the context meter and the input). One collapsible strip holds the Tasks panel
  (`#taskchips`) and the agent tree (`#agentchips`): collapsed by default to one line, the bar (`#dockbar`, >= 36 px, `aria-expanded`) with a
  chevron (U+25B8 collapsed / U+25BE expanded) and the summary; a tap expands `#dockbody` (at most 35vh / 35dvh, scrolls itself with
  `overscroll-behavior:contain`). The summary joins, with ` · `: `Tasks <open>/<total>` (from the own list; with no own list, the sums over the
  other active lists), the first `doing:` item of the own list (else the first `blocked:` one; title whitespace-collapsed and cut to 28
  characters with `…`), and `<n> agent running` / `<n> agents running` (the running agents of the tree). Hidden when the session has neither
  tasks nor running agents (`peer && screen === 'feed'`). Expanded/collapsed is kept per session in `localStorage` (`agentMeshChat.dock`,
  `{ "<peer>": 1 }`, at most 100 peers, oldest dropped; a corrupt value reads as empty, memory only when storage is unavailable), so switching
  sessions shows that session's own state. Task rows are one line each; a tap wraps that row (`full`) and is forgotten when the peer changes.
  A toggle never yanks the thread: if it was at the bottom before, it stays there; the jump-to-latest button is repositioned after every render.
- **Agent tree** (element `#agentchips`, inside the dock). In a session (`#/peer/...`), above the textarea and inside the composer (it
  does not scroll with the feed): one ~24 px row per RUNNING agent, parents by start time (`t0`), children depth first under their nearest
  RUNNING ancestor (through finished ones; unknown or no running parent = top level; a parent cycle cannot loop) with a branch glyph and an
  indent class `d1..d4` per depth. A row is a dot (colour from a hash of the agent id, 6 hues `--k0..k5`), the label = the agent's NAME,
  else its type (`treeLabel`; the agents list keeps `agentTitle` = type first), and the description (`text`) as one muted line cut by CSS
  with an ellipsis. More than 5 rows: the top-level rows only (first 5) and a `+N` row (N = hidden rows) that opens the agents list; a row
  opens that agent's feed. Hidden when nothing runs and off the feed screen. (`.achip` CSS stays for the Inbox ask header.)
- **Context meter** (app `#ctxmeter`, below the dock and above the input). A thin line on a fixed 0-300K scale with a tick at 200K (66.7%) and the
  value right-aligned in K (`92K`); amber past 200K, red and full past 300K, where the text keeps the real number (`312K`). Value = input +
  cache-read + cache-creation tokens of the newest MAIN-transcript assistant entry. `lib/transcript.js` (`contextTokens`, `startActivityFeed`)
  pushes one `{ k: 'ctx', tokens }` activity event when that number changes (never from subagent or synthetic entries, never per poll; an
  emptied or replaced transcript sends `tokens: 0` = unknown); `sanitizeEvent` keeps only the bounded integer, the hub stores it in the
  session's ring like any event, and the phone keeps the latest value per peer in `ctxTokens` (cleared when the peer changes or the feed resets),
  never as a feed row. Hidden while unknown.
- **Plain tool labels.** In the feed a tool row / `failed` line shows `mcp__mesh__mesh_read` as `讀取 mesh 訊息` (all mesh and ask tools have a
  zh-TW label), any other `mcp__<server>__<tool>` as `<server>: <tool>`; built-in names are unchanged. The event keeps the real name.
- **Compact notices.** A user event whose text is an injected notice (`<teammate-message`, `<cross-session-message`, `<task-notification`, or
  the `[agent-mesh] New message` pointer) is one muted row `● sender · STATUS — one line` (summary attribute, else the first line after
  `STATUS:`; the pointer shows `new message <id>`); a tap shows the full text, remembered in `openGroups` (`ntc:<seq>`) over re-renders.
- **"limited" status** (a session that hit its usage limit; `status: 'limited'` and `limit_resets_at` in epoch ms from
  `/v1/chat/sessions`, and `status` / `limit_resets_at` on the live status): the list row shows an amber chip
  `Queued · sends 23:10` instead of idle/busy, the session title line says `usage limit · resumes 23:10`, and outgoing
  bubbles that are not yet read get a muted `Queued · sends 23:10` line. Without a time: "sends when the limit resets".
- **Wrapping.** Long replies no longer force sideways swiping: `main` and `html, body` never scroll horizontally, flex
  children of `.msgs` (`.act`, `.bubble`, `.md`, fold bodies) have `min-width:0` / `max-width:100%`, text breaks anywhere
  (`overflow-wrap:anywhere`), code fences and tables (`.md-pre`) scroll only inside their own box (a long table cell wraps at 200 px), and the tool-call
  fold button (`.act.fold`, which was 100 % wide plus 32 px of margin) is `calc(100% - 32px)`.
- **Copy button on code blocks.** `mdHtml` wraps every fenced block (and table) in `<div class="md-code">` with a `Copy` button
  (`data-copy`, at least 32 px high) beside the `<pre>`, never inside it. One delegated click handler on the view copies the
  `<pre>` text only: `navigator.clipboard.writeText`, and when that is missing or refuses (insecure context, older iOS Safari)
  a hidden readonly textarea (class `copyta`, 16 px so iOS does not zoom) with `select()` + `setSelectionRange(0, length)` and
  `document.execCommand('copy')`. The button reads `Copied` (or `Copy failed`) for 1.5 s. No inline handler or style, so it
  works under the public origin's CSP (`script-src 'self'`). Code: `copyText` / `copyBlock` in `hub/chat.js`, tests in
  `test/mobile-copy-ui.test.js` and `test/markdown.test.js`.
- **Quote, checkbox, rule.** `mdHtml` draws `>` lines as a quote, `- [ ]` / `- [x]` items with a box and `---` as a line. The previews on
  home cards and report cards are plain text: the markdown signs are removed before the text is cut.
- **Plain links.** `mdHtml` links a bare `http://` or `https://` address (after a space, `(`, `**`, a CJK character or CJK punctuation; the text is escaped first, final punctuation
  stays outside, a new tab with `noopener noreferrer`). Balanced `(...)` belongs to the address. It ends at the first CJK character or CJK punctuation (Chinese is written without spaces); one that goes on with another letter (`café`) or an open `(` stays plain text, and so does one with Chinese inside the host name or right after `/`, `?`, `=`, `&`, `-`, `_` and the like. No other scheme; nothing inside code. A numbered list keeps the number it was written with.

### Running indicator (agents, consult panel)

The home row and the dock line above the composer show jumping dots while something runs: one per running agent (at
most 5) with the total beside them (dock: `2 agents`; only the number beside a task text and a panel), and `Panel`
with one dot per engine of an ongoing consult panel run (at most 12; finished = filled and still, the rest lighter and
jumping) next to `done/total`. The dock shows also for a panel alone (nothing to open then). The agents bar at the top
of the thread is unchanged. `aria-label` carries the full text; with `prefers-reduced-motion` nothing moves and
unfinished dots are hollow. The dots stand still while the hub is unreachable. A `--mode first` run counts only the
engines that really started (it asks one at a time). The session's MCP server reads its own session's runs in
`~/.claude/state/consult-runs` (`CONSULT_RUNS_DIR`), on the activity tick, while the session is busy or a run is still
open (`endedAt` null, pid alive, under 30 min old; `lib/panel.js`) and sends only `panel: { done, total }` with its
activity pushes: never the question, the answers or the engine names. The hub takes integers 0..20 with `done <=
total`, keeps them in memory, and drops them when a push has none, when the session is gone or after 30 min without a
push. An older client sends none and an older page ignores the field.

### Phone UI refresh v1 (Calm Inset)

A session row is an avatar row. It starts with a round tinted letter avatar (`av tN`, the tint comes from the name) and
a status dot (`i.st on|busy|off`). The first line (`.rowtop`) holds the full name, which wraps when it is long. The grey
preview line (`.prev sub`) of a live session is the task it works on: `task` of `GET /v1/chat/sessions` (the `doing` item of its
task list that changed last), else `agent_text` (what the session said last), never the owner's own message. An offline
session shows the last message of its thread; for an offline poller the note ` · polls every 5 min` is appended to it. A
pills line (`.pills`) follows with the status chips, the unread badge and the node / age (`.time`). A needs-attention row gets a 3 px amber left
edge (`.row.attn`); an offline row is dimmed (`.row.off`).

A merged (phone-started, running) session row keeps that shape: `div.row.mrg` is the avatar, then
`button.rowmain[data-peer]`, then the Stop button. Its unread badge lives inside the pills.

The Away and Standing-approvals switches moved from the top of the Inbox to the end of the Inbox page, under a
`Controls` heading.

New-session pickers use the same grouped cards. The thread reply card has a copy-reply action (`.racts` /
`data-actcopy`).

Design tokens plus an appended `/* ---- refresh v1: Calm Inset ---- */` CSS block override the earlier styles. The ask
option buttons grow with their text.

`APP_VERSION` and `SW_VERSION` are `2026-11-08-1`.

### Phone features (P3, app 2026-11-07-8)

**Filter chips.** The home list has All / Running / Needs attention / Unread chips, with a count on the later three.
The choice is kept on this phone only, in localStorage under `mesh.homeFilter`.

**Send modes.** A long press on Send while a headless agentd turn runs opens two choices: "Queue - send after this turn"
(`queue`) and "Interrupt and send" (`interrupt`). The waiting strip directly above the composer lists the queued messages
with "Send now" and "Undo". Routes: `GET /v1/agentd/queue?node=&id=` (a read, no fresh assertion) and
`POST /v1/agentd/queue/drop` (only the queue changes, so no fresh assertion) need no fresh passkey; the fresh ones are
`POST /v1/agentd/queue/now`, `POST /v1/agentd/send` and `POST /v1/agentd/fork` (like Start). agentd `send` takes `mode`
queue|interrupt. There is no true steering (`claude -p` has none):
`interrupt` queues the message at the head and stops the running turn.

**Branch here.** A "Branch here" button next to Copy. Every assistant reply carries it, but only the latest one opens the
sheet (an earlier one shows "Only the latest reply can be branched"). It asks for a first message, then
`POST /v1/agentd/fork` with `{node, id, text}`, fresh passkey. agentd runs `claude -p --resume <src> --fork-session --session-id <new>`.
The CLI forks the whole conversation, so an earlier reply cannot be a branch point. agentd refuses sessions it did not start,
sessions that never started, and sessions with no conversation yet.

**Export.** The Export button, behind `...` in a thread header. `GET /v1/chat/export?session=mobile&peer=<node/session>` returns
redacted Markdown, `text/markdown`, `content-disposition: attachment; filename="thread-<slug>.md"`.
Implemented in `lib/thread-export.js`; redaction via `isSensitive` from `lib/repoview.js`.
The phone shares the file with `navigator.share` when available, otherwise saves it as a downloaded Blob.

**Route label.** A client-side class of `location.hostname`: LAN / Tailscale / Cloudflare. Plus a passive latency, sampled from
the GET `/v1/peers` and GET `/v1/chat/asks/count` polls and smoothed (`new = 0.6 * old + 0.4 * sample`). Shown in the `#conn`
tooltip and as a muted "Via LAN - 42 ms" line at the bottom of the home list.

### Behavior digest (`behavior-digest/v1` checklist)

A nightly job on another machine (for example `my-desktop/behavior`; any peer may send one) sends the phone
(`<phone>/mobile`) one mesh message per part: a header line, then a fenced code block whose info string is exactly
`behavior-digest/v1`, holding JSON:

```
{"digest_id":"bd-2026-10-22","night":"2026-10-22","source":"my-desktop qwen3.6","part":1,"parts":1,
 "items":[{"id":"i01","title":"Kill-guard hook blocked a legit PID kill","type":"hook_friction",
           "severity":"high","count":4,"sessions":2,"target_hint":"hook"}]}
```

- **Parsing** (`hub/chat.js`, page script). `digest_id` must be `[A-Za-z0-9][A-Za-z0-9_-]{0,79}` (it goes into the review
  command: no `..`, no leading `-` or `.`) and `items` an array; invalid JSON, a missing / odd `digest_id` or no `items` leave the block exactly as
  today's code block (no error popup). Item `id` `[A-Za-z0-9_-]{1,40}`, unique in the digest: a bad or repeated id is
  skipped and the card says "N items skipped". `title` is plain text, never Markdown, cut to 200 characters.
  `type` (hook_friction, correction, override, interrupt, repeat_instruction, wasted_turns, praise), `severity`
  (low, med, high) and `target_hint` are shown as they come, escaped, also when the value is unknown. `count` and
  `sessions` are non-negative integers (anything else shows `?`). Items keep the sender's order (ranked by severity,
  count, sessions). No item cap. Optional extras per item, all untrusted and escaped, ignored when malformed: `agent` (a
  string of 1 to 60 characters, shown as a small tag), `metric` (`{"name":"...","value":N,"unit":"...","limit":N}`, name
  and unit 1 to 60 characters, `value` / `limit` finite numbers; shown as `name: value unit (limit N)`; a bad `unit` or
  `limit` drops only that part, a bad `name` or `value` drops the metric) and `cost_usd` (a finite number >= 0, shown as
  `$X.XX`).
- **Parts.** `part` (1-based) / `parts` (absent = 1/1; a `part` that is not an integer in 1..`parts`, or a `parts` that
  is not a positive integer, makes the block an ordinary code block): the parts of one `digest_id` in a thread merge into one card,
  items in part order (the first copy of a part wins, so a resent part is not doubled), drawn at the first shown
  message that carries the digest; later parts' messages say "merged into its card". Until every part is in the
  header says `part k/n received` (or `parts 1, 3 of 3 received`) and shows what has arrived.
- **The card** (instead of the code block, in that peer's thread): header (night, source, item count), toolbar
  **Select all**, **None**, grouping **none / type / severity** (group headers with counts; severity order high, med,
  low, then unknown values in order of appearance). One row per item: a 44 px checkbox (`role="checkbox"` button),
  title, type badge, severity badge (colour and text: high red, med amber, low neutral), `×count · N sessions`. The
  list scrolls with the page (no inner scroller), nothing is wider than a 320 px screen, classes only (the remote
  CSP has no inline styles). An optional note (one textarea, at most 2000 characters; kept across re-renders).
- **Save** (disabled while nothing is selected; it used to be called "Send"): it only stores the selection, as an
  ordinary chat message to the thread's peer (the digest's sender): the line `Behavior review selection`, then a
  fenced block `behavior-select/v1` with
  `{"digest_id":"...","selected":["i01","i07"],"note":""}` (selected in digest order). The wire format and the route
  (`POST /v1/send`) are unchanged. The poller collects it on its next poll, every 5 min; Save starts no review.
  A hint line under the buttons says so: "Save only stores the selection (the poller collects it on its next poll, every
  5 min). Save + review on PC starts a review now." Afterwards the card shows
  `Selection saved — the poller collects it within 5 min (N selected)` and the selection is cleared, so both buttons stay off until the owner selects again (a double
  tap cannot send the same selection twice; the selection is also cleared once a review was started, but kept when the
  start failed so it can be retried). That is found again after a reload from the phone's own outgoing `behavior-select/v1` in the
  thread (nothing is stored on the phone); our own selection message is shown as `Selection saved: N items`.
- **Save + review on PC** (passkey origin only; the tailnet page has Save only): the same message, then
  `POST /v1/agentd/start` with `{ node, dir, model, mode: "headless", prompt: "/behavior-review <digest_id> <id> <id> ..." }`
  through the same fresh-passkey step-up as New session (`controlCall` / `stepUp()`). `node`, `dir` and `model` come
  from one object at the top of the digest code in `hub/chat.js`:
  `DIGEST_REVIEW = { node: 'my-desktop', dir: 'C:\\Users\\me\\.claude', model: 'opus' }`. The started
  session id, or the error, shows in the card. The agentd's own rules still apply (the directory must be inside its
  roots; a headless start needs the prompt).
- **Pollers in the peer header and list**: `my-desktop/behavior` is a 5-minute timer, not a live session, so "offline"
  would mislead. The session name is never enough (an ordinary offline session called `behavior` says `offline`). A peer
  counts as a poller only on evidence: a `behavior-digest/v1` card was parsed from it (the thread), or the last message of
  its list row is such a card (from the peer) or our own `behavior-select/v1` reply (to the peer). It is remembered while
  the page is open (not across reloads), so tradeoff: after a reload an offline poller whose last message is neither of
  these, and whose thread has not been opened yet, shows as a normal offline session (`seen 3 min ago`) until its thread
  is opened once. An offline poller shows `polls every 5 min` (plus `· seen 3 min ago` when the peer list has a
  `last_seen`) in the thread header (`... · delivered on its next poll`) and, once, next to the node name in its list row
  (the row's second line then shows the last message or `seen ... ago`, never the label again). An
  online poller still says `online`; every other offline session keeps `offline, will be delivered later` / `offline`.
  The phone knows only the peer list's `last_seen`; it cannot show "collected" because the poller sends no ack back
  (it would need to send a message, e.g. `behavior-collected/v1` with the `digest_id`, after reading the selection).

### The pieces

```
 phone ──(passkey session; start/send/stop fresh)──> hub  POST /v1/agentd/start ... ─┐ queue per node, 20 s TTL,
                                                                                     │ one audit.record() each
 mesh-agentd  <──GET /v1/control/poll (long-poll, token of "<node>/agentd")─────────┘
   │            ──POST /v1/control/result──>
   ├─ ~/.agent-mesh/agentd.json   roots, presets, mode, permission mode (local only)
   ├─ headless: spawns `claude -p [--session-id|--resume] <uuid>` itself, prompt on stdin, one at a time
   ├─ window:   spec file + terminal window ──> `node bin/mesh-agentd.js run-session <id>` ──> claude
   └─ send to a held session: GET /v1/peers + POST /v1/send (mesh message to the interactive session)
```

- **`bin/mesh-agentd.js`** (run at login by the task `mesh-agentd --ensure` installs, see "Install and update"):
  registers `POST /v1/register` as `<this node>/agentd` (the node name comes from the hub's tailscale whois like
  for every session) and long-polls `GET /v1/control/poll`. One daemon per user: it writes
  `~/.agent-mesh/agentd/agentd.pid` (`{ pid, started_at, code_rev }`, removed on a clean exit) and a second one
  refuses to start while that pid is a live mesh-agentd. `mesh-agentd dirs` prints the roots, then the presets,
  mode and permission modes as this machine resolves them. The `agentd` session is hidden from the phone's chat list. Headless runs are children
  of the agentd: if it exits they end with it (`mesh-agentd` stops them on SIGINT/SIGTERM; a crash leaves the
  conversations intact and idle again at the next start, queued messages are lost).
- **Config `~/.agent-mesh/agentd.json`** (`$MESH_HOME` respected), re-read for every request:

  ```json
  {
    "mode": "headless",
    "permission_mode": "bypassPermissions",
    "roots": ["*"],
    "dirs": [
      "C:\\Users\\me\\code\\app",
      { "path": "/Users/me/code/site", "label": "site", "prompt": "Check the failing CI job", "model": "sonnet",
        "permission_mode": "acceptEdits", "allowed_tools": ["Read", "Bash(npm test)"] }
    ],
    "max_sessions": 5,
    "terminal": "auto",
    "claude_bin": "claude"
  }
  ```

  `roots`: where sessions may run. `"*"` (also what an absent `roots` means) = any existing directory on this
  machine; otherwise a list of absolute directories, and a session may run in one of them or anywhere inside one
  (e.g. `["C:\\Users\\me\\code", "D:\\work"]`). `"*"` anywhere in the list lifts the restriction. Invalid entries are
  reported (`problems`, `mesh-agentd dirs`) and ignored; a list with no valid entry allows nothing. `dirs`:
  **presets**, shown first on the phone: a preset applies (label, prompt, model, permission mode, tools) when the
  requested directory resolves to exactly the preset's; a preset outside the roots is reported and not offered.
  Every other directory inside the roots runs with the global settings. `mesh-agentd --ensure` writes
  `{ "mode": "headless", "permission_mode": "bypassPermissions", "roots": ["*"], "dirs": [] }` if the file is
  missing and never touches an existing one.
  `mode`: `headless` (default) or `window`. `permission_mode`: `default`, `acceptEdits`, `plan`, `auto`, `dontAsk`
  or `bypassPermissions` (the default), globally and per directory. `terminal` (window mode): `auto` (Windows
  `cmd /c start`, macOS Terminal, otherwise headless), `cmd`, `wt`, `terminal`, `headless`. A per-directory
  `prompt` is used when the phone sends none. `claude_bin` is read at every run.
  `worker_profiles` holds owner-approved worker job profiles (`docs/DEPLOY.md`, "Mesh worker profiles");
  only the owner can create a profile (by editing `agentd.json` on the machine, or by approving the fixed
  `review` template with a passkey on the phone, which sets `worker_profiles_enabled_at`; declining sets
  `worker_profiles_declined_at`; see "Signed asks" below).
- **Records.** `~/.agent-mesh/agentd/sessions/<id>.json` (spec: dir, mode, title, the Claude session uuid,
  settings; mode 0600) and `<id>.state.json` (headless: status idle / running / stopped / failed, run pid, runs,
  last answer and error; window: runner and claude pid, exit). A run that ends with the usage limit sets status
  `limited` (listed as such, with `limit_resets_at`; `queued` counts the failed message too) and is retried, with
  the messages behind it, at reset + 60 s; the waiting texts are kept in the state file (`pending`). Records older than 30 days are pruned at start.
  The child environment drops `CLAUDE_CODE_SESSION_ID`, the messaging socket and token, `CLAUDECODE` and
  `MESH_SESSION`, so the new session does not inherit the identity of whichever session the agentd was started
  from. In window mode `run-session` keeps phone text off every command line that goes through a shell or
  AppleScript: the window command carries only the node path, the script path and the 16-hex id (the directory is
  the spawn `cwd` on Windows, single-quoted on macOS).

### Safety rules (what the tests pin)

- **Roots and presets are local.** Nothing in a request can add, change or widen them. With the default
  `roots: ["*"]` the phone can start a session in **any existing directory** of the machine (the owner's choice;
  combined with bypass permissions that is the whole machine as the user, which is why Start and Send need a
  fresh assertion). With listed roots a request names a directory; it is resolved with `realpath` (symlinks,
  junctions, `..`, trailing separators, `\\?\`, case on Windows and macOS) and must equal one of the roots or lie
  inside one after the same resolution (a sibling that only shares a name prefix is not inside). A link inside a
  root that leads outside is refused, a listed root that is a link is the directory it points to, and the session
  runs in the resolved path. Relative paths, files, missing directories, NUL and over-long input are refused
  with one message that does not say which it was, whatever the roots. A missing root allows nothing; a list of
  only invalid roots allows nothing. The refusal is a `denied` result, audited. A later message runs in the
  directory recorded at start. The folder browser (`browse`) goes through the same resolution and root check:
  it lists only subdirectories (no files), and only links that lead to a directory inside the roots; its `Up`
  stops at a root and at the file system root.
- **Only its own sessions.** `send` and `stop` take a 16-hex id, which must be a spec file this agentd wrote (a
  state file alone is not enough). A window session is stopped only while its state says `running` and the runner
  pid is alive (otherwise the pid may belong to someone else by now); a headless run only by the pid the agentd
  itself spawned. Always by pid.
- **Expiry.** A request lives 20 s on the hub. An agentd that picks it up gets `expires_in_ms` and refuses to
  start or send anything after that; a result that arrives late is answered 409 and the phone has already been
  told 504. A start that raced the timeout can therefore leave a session running that the phone was told timed
  out: it shows in "Started from here".
- **Limits.** At most `max_sessions` (default 5) runs/windows going at once (idle headless sessions do not
  count); 5 queued messages per session; prompt/message at most 8000 characters; 20 queued requests per machine on
  the hub; names `[A-Za-z0-9][A-Za-z0-9._ -]{0,63}`.
- **Audit.** Every request ends in exactly one `audit.record({ who, action, target, result })`: `who` the phone
  node, `action` `agentd.list_dirs|browse|list_sessions|start|send|rename|stop|resume|away_set|away_status|mode_set|mode_status|deliver_answer`, `target` `<node>` or `<node>:<dir>` /
  `<node>:<session id>` (a start with a `model` adds ` model=<model>`), `result` `ok` (`ok id=<session id>` for a start), `denied:<code>`, `error:<code>`,
  `expired`, `offline` or `rejected`. Prompts and messages are never logged. Requests refused by the auth layer
  (not signed in, not fresh) are the auth layer's to audit.
- The hub never executes anything and has no way to reach the roots, the presets or the permission mode; a
  compromised hub or phone session can ask for a start or a message in a directory inside the roots (by default
  any), and with bypass permissions that session acts without asking: that is why Start and Send need the fresh
  assertion. Browsing folders is a read (passkey session): it shows directory names inside the roots.

### Endpoints

| Endpoint | Auth | Purpose |
| --- | --- | --- |
| `GET /v1/agentd/machines` | phone session | `{ machines: [{ node, online, last_seen }] }` (online = polled in the last 60 s) |
| `GET /v1/agentd/dirs?node=` | phone session | `{ mode, permission_mode, roots, home, dirs: [{ path, real?, label, exists, has_prompt, model?, permission_mode }], problems }` (`dirs` = the presets inside the roots; `roots` as configured, `["*"]` when absent) |
| `GET /v1/agentd/browse?node=&path=` | phone session | `{ path, parent, home, entries: [{ name, path }], truncated? }`: subdirectories of `path` (absent = home), case-insensitive order, dot-directories last, at most 500; `parent` null at a root or the file system root; outside the roots 403 `denied` |
| `GET /v1/agentd/sessions?node=` | phone session | `{ sessions: [{ id, dir, name, title, mode, claude_session, status, pid?, runs?, queued?, last_result?, last_error?, started_at }] }` (newest 30; status starting / running / idle / limited / exited / stopped / failed; `limited` carries `limit_resets_at`, epoch ms) |
| `POST /v1/agentd/start` `{ node, dir, prompt?, name?, mode?, model?, effort?, todo?, files? }` | **fresh** passkey | `{ ok, id, dir, name, title, mode, claude_session, status, model?, effort?, pid? }`; `model` (e.g. `opus`, `sonnet`, `haiku`, `claude-opus-5-5`; same pattern as a preset model, else 400 `bad_model`) overrides the preset's, is stored with the session (later `send` runs keep it) and is passed as `--model` to `claude -p` and to the window's interactive `claude`; `effort` (`low`, `medium`, `high`, `xhigh`, `max`, else 400 `bad_effort`) is stored and passed as `--effort` the same way (a preset may carry one too); `todo` (`td_<12 hex>`, else 400 `bad_todo`) appends the run to that todo after a successful start |
| `POST /v1/agentd/send` `{ node, id, text }` | **fresh** passkey | `{ ok, id, status: running \| queued \| delivered, queued?, via?, to? }` |
| `POST /v1/agentd/rename` `{ node, id, name }` | passkey session | `{ ok, id, title, status: "pending" }` (applied on the next run) |
| `POST /v1/agentd/configure` `{ node, id, model?, effort? }` | passkey session (**no** fresh step-up) | `{ ok, id, model, effort }` (`null` = the CLI default); at least one field, `null` or `""` clears it, 400 `bad_params` / `bad_model` / `bad_effort`; a headless session uses the new values from its next `send` (a run in progress is not touched), a window session answers `window_live` (change it at the machine with `/model`, `/effort`) |
| `POST /v1/agentd/stop` `{ node, id }` | **fresh** passkey | `{ ok, id, status: "stopping" }` |
| `POST /v1/agentd/stop-terminal` `{ node, claude_session }` | **fresh** passkey | `{ ok, pid, name }` (stops a terminal-started Claude session) |
| `POST /v1/agentd/resume` `{ node, id }` | **fresh** passkey | `{ ok, id, status, resumed }` (lifts the stop mark, never starts a process; the next `send` runs `claude -p --resume`) |
| `GET /v1/chat/todos` | phone session | `{ todos }`: open items by `updated_at` desc, then the newest 50 closed by `closed_at` desc |
| `POST /v1/chat/todos/add` `{ title, handoff?, target?, source?, key?, notify_at? }` | phone session | `{ ok, todo }`, origin owner; 400 `bad_title` / `bad_target` / `handoff_too_long` / `bad_notify_at`, 409 `todo_full` |
| `POST /v1/chat/todos/update` `{ id, title?, handoff?, target?, notify_at? }` | phone session | `{ ok, todo }`; `target` replaces the whole object, `null` clears it; `notify_at` (UTC ms, owner todos only) sets the reminder time, `null` clears it, a changed time re-arms it; 400 `bad_notify_at`; 404 `no_todo` |
| `POST /v1/chat/todos/status` `{ id, status }` | phone session | `{ ok, todo }`; done/dropped set `closed_at`, open clears it; 404 `no_todo` |
| `POST /v1/chat/todos/answer` `{ id, rev, send_id, answers: [{ qid, option?, text? }], target }` | phone session (agentd / new targets: **fresh** passkey) | `{ ok, todo, send }`; `target` = `{ kind: "session", to }`, `{ kind: "agentd", node, id }` or `{ kind: "new", node, dir, model?, effort?, mode?, name? }`; `ok` false when `send.state` is `failed` or `unknown` (retry with a new `send_id`); 400 `bad_send_id` / `bad_target` / `bad_qid` / `no_answer` / `bad_option` / `bad_text` / `no_questions`, 404 `no_todo`, 409 `stale_todo` (with `todo`) / `answered` / `withdrawn` / `todo_closed` / `target_gone`, 413 `message_too_long` |
| `POST /v1/chat/todos/answer/release` `{ id, send_id }` | phone session | `{ ok, todo, send }`: the answers of an `unknown` send, or of a `sent` one not confirmed read whose session is offline, go back to unanswered; 404 `no_send`, 409 `not_unknown` / `already_read` |
| `POST /v1/todos/add` `{ title, handoff?, target?, key?, summary?, questions?, quiet? }` | session token | `{ ok, todo }`, origin session; `target.node` defaults to the caller's node, `mode` is dropped; with questions also `{ id, rev, questions: [{ id, q }] }`; 400 `bad_questions` / `bad_question` / `bad_summary` / `bad_text` / `bad_options` / `bad_recommended` / `bad_why`, 409 `todo_full` |
| `POST /v1/todos/result` `{ id, text }` | session token | `{ ok }`; only an open todo with a run (or a send that did not fail) on the caller's node, else 403 `not_todo_run`; closes a todo whose questions are all answered, for the asker, a conversation the answers went to or the run started for them |
| `GET /v1/control/poll?session=agentd&wait=25` | agentd session token (tailnet listener) | `{ requests: [{ id, action, params, expires_in_ms }] }` |
| `GET /v1/control/file?session=agentd&id=<request>&n=<index>` | agentd session token | attachment n of a start this agentd holds (action `start_files`, 55 s), 404 once the request is settled |
| `POST /v1/control/result` `{ session, id, ok, result? \| denied?, code, message }` | agentd session token | settles the request |

The phone routes exist only on the passkey (remote) listener; the agentd routes only on the tailnet listener.
Errors: 400 bad input, 401 `login_required`, 403 `fresh_assertion_required` or `denied`, 422 the agentd's own error code
(`not_running`, `too_many_sessions`, `prompt_required`, `session_busy`, `session_stopped`, `queue_full`, ...),
503 `agentd_offline`, 504 `agentd_timeout`.

Terminal-started sessions can be stopped from the phone too: when `mesh-agentd` is online on that machine, online peer rows show the same two-tap Stop button, which calls `POST /v1/agentd/stop-terminal` to look up the live `claude` process by `claude_session` and kill its process tree.

### Model and effort

The New session form and the thread header of an agentd session carry a model select (Default, opus, sonnet, haiku, fable, Other with a typed name) and an effort select (Default, low, medium, high, xhigh, max). They map to `claude --model` / `--effort`; "Default" sends nothing. At start both go in the `start` body. In an open thread a chip shows `model · effort` (or `default`); tapping it (headless sessions) opens the two selects and Save posts `/v1/agentd/configure`, which rewrites the session's spec so the next `send` runs with the new flags. A window session's chip is read-only: its `claude` is already running, so change it there with `/model` and `/effort`. `GET /v1/agentd/sessions` lists `model` and `effort` when set.

### Install and update (`mesh-agentd --ensure`)

On every machine (Windows 11, macOS, Linux incl. Raspberry Pi OS), after `npm ci`, the mesh MCP server
(`mesh install`) and the hub URLs (as for any session):

```
node ~/Claude/agent-mesh/bin/mesh-agentd.js --ensure        # also: mesh-agentd ensure
node ~/Claude/agent-mesh/bin/mesh-agentd.js --ensure --dry-run   # what it would do; changes nothing
```

It is idempotent and meant to be safe to run after **every** `git pull` (once the updated login task is
installed, running `mesh-agentd` also self-updates on a pull, see below). It prints one
line per step and exits 0 unless something is really broken (an optional step that fails is a `warning:` line):

1. `config: created` when `~/.agent-mesh/agentd.json` is missing (the default above, mode 0600). An existing
   file is never touched.
2. `login task: installed | updated | ok`: run at login, current user only, no admin / sudo. Rewritten only when
   its content changes (node or the repo moved):
   - **Windows**: Task Scheduler task `agent-mesh-agentd` (logon trigger of this user, interactive token, least
     privilege, restart on failure, no time limit), registered with `schtasks /Create /XML <file> /TN
     agent-mesh-agentd /F` from a generated UTF-16LE XML (`~/.agent-mesh/agentd/agentd.task.xml`). The task runs
     `wscript.exe //B //Nologo agentd-launch.vbs "<node.exe>" "<repo>\bin\mesh-agentd.js"`: `wscript.exe` is a GUI
     program (no console of its own) and the fixed launcher sets `MESH_AGENTD_SUPERVISED=1`, starts node with a
     hidden window and waits for it. Exit code `75` (self-update) starts it again after 2 s; any other failure (a
     crash, a kill) after 5 s, doubling to 5 min while it keeps failing within 10 min; `0` (stopped) and `3` (another
     daemon runs) end the task. The daemon's stderr and each exit code go to `~/.agent-mesh/agentd/agentd.log`
     (rotated at 1 MB). To stop it for good, end the task (`schtasks /End /TN agent-mesh-agentd`) and then the node process. So
     no console window appears and the task lasts as long as the daemon. (`conhost.exe --headless` would also work
     but is undocumented; Windows Script Host ships with Windows 11.) Window-mode sessions still open their own
     console windows.
   - **macOS**: `~/Library/LaunchAgents/com.agent-mesh.agentd.plist` (RunAtLoad, KeepAlive, `MESH_AGENTD_SUPERVISED=1`,
     log `~/.agent-mesh/agentd/agentd.log`), loaded with `launchctl bootstrap gui/<uid>` (booted out first when it
     changed). Window mode asks once for permission to control Terminal (System Settings > Privacy & Security >
     Automation).
   - **Linux**: `~/.config/systemd/user/agent-mesh-agentd.service` (`Restart=on-failure`, `MESH_AGENTD_SUPERVISED=1`),
     `systemctl --user daemon-reload` + `enable --now`. Without a user systemd (`systemctl --user` unavailable) it warns and starts
     the daemon directly instead. A user unit runs while the user is logged in; on a headless Pi
     `sudo loginctl enable-linger <user>` (once, by hand) keeps it running without a login.
3. `daemon: started | restarted | running | restart deferred: N run(s) in progress`: not running -> started
   (through the scheduler: `schtasks /Run`, `launchctl kickstart`, `systemctl --user start`; otherwise a detached
   process logging to `~/.agent-mesh/agentd/agentd.log`). Running with the same `code_rev` (a hash of
   `bin/mesh-agentd.js` and `lib/*.js`) -> nothing. A different `code_rev` (the pull changed the code) -> restarted,
   but only when no headless run and no worker job is in progress (a job that runs `--ensure` itself would be killed with the
   daemon); otherwise deferred to the next `--ensure` or the self-update. A restart signals
   exactly the pidfile's pid (SIGTERM; Windows `taskkill /PID <pid> /T /F`, the daemon has no console for Ctrl+C),
   waits up to 5 s and starts it again; never by image or process name. A pidfile whose pid is dead or is not a
   mesh-agentd (checked by its command line; where that is not available, a pidfile from before the last boot)
   is stale: removed, and the daemon started.

**Self-update (`lib/selfupdate.js`)**: a running `mesh-agentd` re-hashes `bin/mesh-agentd.js` + `lib/*.js` (the same
`codeRev` `--ensure` uses) at start and every 5 minutes. When the hash differs from the running code and stays the
same for 30 s, and no headless run (`runsInProgress`) and no worker job (`worker.activeCount()`) is running, it logs
one line, writes `~/.agent-mesh/agentd/selfupdate.json` (guard file: at most one restart per code version per 6 h),
and exits with code `75` so the login task restarts it (Windows VBS launcher loop on rc `75`, systemd
`Restart=on-failure`, launchd `KeepAlive`). It only self-restarts when run under the login task
(`MESH_AGENTD_SUPERVISED=1`, set by the launcher / unit / plist that `--ensure` writes): a machine whose login task
predates this change needs one `mesh-agentd --ensure` after the pull that brings it; after that, a `git pull` needs
no manual step, and running `--ensure` after a pull stays valid and harmless.

Then: `node bin/mesh-agentd.js dirs` shows the roots and presets; `roots` or presets go into `agentd.json` by
hand (the phone cannot change them). To try the daemon in the foreground instead, stop the installed one and run
`node bin/mesh-agentd.js` (Ctrl-C ends runs in progress, window sessions keep running). Window mode needs a
logged-in desktop (Windows, macOS); headless needs none.

Remove: Windows `schtasks /Delete /TN agent-mesh-agentd /F`; macOS `launchctl bootout gui/$(id -u)/com.agent-mesh.agentd`
and delete the plist; Linux `systemctl --user disable --now agent-mesh-agentd.service` and delete the unit.

### Local start (`mesh start`)

`node bin/mesh.js start --dir <path> [--name <n>] [--prompt <text|@file>] [--mode window|headless] [--model <m>] [--effort low|medium|high|xhigh|max]` opens a
session through the **local** agentd, with no hub round trip and no passkey: the same `start` as the phone's (clean
`childEnv`, prompt in the spec file, project settings, a terminal window, listed on the phone), for agents and scripts on
the machine. The mode defaults to `window` (the agentd itself falls back to headless when the machine has no terminal).
It prints one line, `started <id> (<mode>) in <dir>  claude_session=<uuid>  title=<title>`, or `mesh: <code>: <message>` on
stderr and exit 1 (2 for a usage error). Agents use this instead of raw `wt` / `start` / `cmd`.

**Channel: a file-drop spool, `~/.agent-mesh/agentd/local/`.** There was no local channel in the agentd. A Windows named
pipe made by node gets a default ACL readable by Everyone and node cannot set another; a directory with an owner-only
ACL (Windows) or mode 0700 (POSIX) is portable and testable, so the CLI drops a request file and the daemon (which
scans every 300 ms) answers with a result file:

- `<id>.req.json` (CLI, written as `<id>.tmp` mode 0600 and renamed): `{ v: 1, id, created_at, action: "start", params: { dir, name?, prompt?, mode?, model?, effort? } }`, id = 32 hex.
- `<id>.claimed` (daemon: atomic rename of the request, then read and deleted), `<id>.res.json` (daemon, tmp + rename, mode 0600):
  `{ ok: true, result }` or `{ ok: false, code, message }`. The CLI reads and deletes it. Stale files are removed by the
  daemon (answers after 5 min, requests / claims / temp files after 2 min).

**Security model.**

- Same OS user only. The daemon creates the directory (`prepareSpool`): POSIX `chmod 700`; Windows `icacls /inheritance:r`
  with full control for the user's SID and SYSTEM only. **Both sides check it before using it** (`checkSpool`): the CLI
  before it writes, the daemon on every scan that finds files. POSIX: a real directory (not a symlink), owned by the
  user, no group / other bits. Windows: not a junction / symlink, owner is the user, Administrators or SYSTEM, and every
  allow entry of the DACL (`icacls /save`, parsed as SDDL) names only the user, SYSTEM, Administrators or creator owner;
  Everyone, Users, Authenticated Users or any other account is a problem. A failed check means nothing is read, claimed or
  deleted (the daemon logs the problem once) and the CLI refuses with the reason.
- Start-only: any other `action` (send, stop, list_sessions, deliver_answer, ...) is refused with `bad_action`. The request
  shape is strict (version, id equals the file name, only the five params, size <= 64 KB, regular file, no symlinks).
- Shared validation: the daemon calls `agent.handle('start', params, { deadline })`, so allowed roots, name charset, mode /
  model allow-lists, prompt length and the session limit are the agentd's own, not a copy. The `agentd.json` roots still
  apply to local starts.
- Expiry: a request lives 30 s from `min(created_at, now)`; a far-future `created_at` does not extend it.
- Audit: every request is logged `local start by CLI: dir=<dir> name=<name|-> mode=<mode|default> -> ok id=<id>` (or the
  refusal code), never the prompt.
- Limits: any process of the same OS user can use the channel; it could equally run `claude` itself, and the roots still
  apply. Other users, the network and the hub cannot reach it. The hub's phone `start` is unchanged (passkey + fresh
  assertion). `mesh start` needs a running daemon (pidfile) and an updated one: `mesh-agentd --ensure`.

Code: `lib/localstart.js` (`spoolDir`, `prepareSpool`, `checkSpool`, `sddlProblems`, `submitStart`, `serveSpool`),
`bin/mesh-agentd.js`, `bin/mesh.js`; tests: `test/localstart.test.js`.

### Integration

- `hub/auth.js` is the real module. `hub/control.js` registers its seven phone routes with
  `registerPublicRoute` at import; handlers get `{ req, res, url, phone, readJson }`. The hub's queue and the
  agentd presence reach them on `req.meshControl` (set by both listeners), so the routes work for every
  hub instance in a process.
- `hub/audit.js`: the hub's file-backed log; `hub/control.js` calls `audit.record({ who, action, target, result })`
  on the hub's instance (passed to `createControl`).
- The tailnet listener has none of these phone routes (404 for every node); the phone uses the passkey origin only.

### Tests

`test/agentd.test.js` (roots: absent / `"*"` = any directory, listed roots and their subdirectories, a name-prefix
sibling, traversal, relative, files, symlink / junction out of a root, listed link, Windows case and `\\?\`,
invalid roots fail closed; presets inside / outside the roots; the folder browser: home default, directories
only, order, parent, limit, unreadable directory, refusal outside the roots; config parsing and the bypass default, titles, what a window start puts on the Windows / macOS command
lines, headless runs against a stand-in `claude`: exact arguments, stdin, cwd, environment, `--resume` on later
messages, queue order and bound, stop by pid with a bystander process, failed first run, secrets redacted,
routing to a live interactive holder and refusal when it is not reachable, restart recovery, expiry, limits),
`test/control.test.js` (the queue: routing per node, once-only hand-out, expiry with a fake clock and in real
time, audit entries; the endpoints on the remote listener with a real passkey login and step-up: fresh required
after 5 minutes for start / send / stop, agentd token and name, node isolation, validation, CSRF, no message text
in the audit log; `browse` as a read, validated, audited), `test/mobile-control-ui.test.js` (the New session
flow with mode, presets then the folder browser: home, enter, Up, typed path, Use this folder, escaped folder
names; Stop arming, the session detail and Send, escaping, `fresh_assertion_required` handling),
`test/mobile-home-ui.test.js` (home order, the running-subagent rows, the limited status, wrapping and contrast on the
CSS text),
`test/mobile-digest-ui.test.js` (behavior digest card: parse and fallback, unknown enum values, bad / repeated ids, title
cut, parts merge with the sender's fixture, grouping order, select all / none, disabled buttons, the exact Save and
Save + review payloads with a stubbed step-up, the saved status found in the thread, the outgoing summary, escaping, no inline
styles), `test/phone-behavior.test.js` (Save / Save + review labels, the hint, the saved status, the poller header and
list text against a normal offline session); per-start `model`: `test/control.test.js` and `test/agentd.test.js`,
`test/agentd-ensure.test.js` (`--ensure` on all three platforms through a fake OS layer: UTF-16LE task XML with
the absolute paths, plist and unit content, idempotency, rewrite on change, restart only on a code change and
only by the pidfile pid, deferral during a run, stale pidfiles, dry run, existing config untouched, no kill by
name anywhere in `bin/` and `lib/`; and once for real on POSIX with a detached daemon).
Verified once by hand with the real `claude` 2.1.308: `-p` start, `-p --resume` in the same session, title and
transcript (see above). Not covered: a real macOS Terminal / `osascript` launch and the Terminal automation
prompt, `wt.exe`, a real interactive `claude` started from a window, a real interactive session holding a
conversation while a message is routed to it through a hub, the live feed of a `-p` run on the phone, a real
`schtasks` / `launchctl` / `systemctl --user` registration (the tests use a fake OS layer), the real passkey
step-up.

## Asks

An agent session can put a question (an **ask**) or a short note (an **info**) to the owner's phone and carry on or wait.
The phone shows them in one list, the owner taps an option or types an answer, and the answer goes back to the asking
session. v1 is the hub side (store, session routes, phone routes, SSE, push, audit), the phone page (the Inbox, see "Inbox UI"
below) and same-machine delivery through `mesh-agentd` (see "Answer delivery"); the MCP tools (`ask_post`, `ask_list`,
`ask_get`, `ask_wait`, `ask_consume`, `ask_withdraw`, `info_post`) are thin wrappers around the session routes. Code:
`hub/asks.js` (store), `lib/asks.js` (shared helpers), the asks section of `hub/meshd.js` (routes, answer delivery), the
Inbox page in `hub/chat.js`, `lib/agentd.js` (away flag, `deliver_answer`), tests in `test/asks.test.js`,
`test/mobile-asks-ui.test.js`, `test/control.test.js`, `test/agentd.test.js`.

### Model

- **Ask**: `question` (1000 chars), `options` (0 to 6 distinct strings of at most 80 characters), `allow_free_text`
  (a hint for the owner's phone: the agent expects a typed answer; default true when there are no options, else false; an ask
  with neither is refused, 400 `unanswerable`. The owner can type an answer to any open ask, also when it has options and this
  is false),
  `blocking` (default false; only a blocking ask pushes), `priority` (`low` / `normal` / `high`),
  `context` (at most 3 lines of 200 characters, a string is split at newlines), `dedupe_key` (required, at most 100
  characters), `from_agent` (a subagent name, at most 60), `from_role` (`main` or `executor`; the MCP server reads
  `CLAUDE_ROLE`, the hub keeps only the exact string `executor`, everything else is `main`), `project` (the git root of
  the session's working directory, forward slashes, no trailing slash, at most 300 characters).
- **Ask UX fields** (all optional): `recommended` (0-based index of the option the agent suggests as its default; needs
  options, else 400 `bad_recommended`), `why` (one line, at most 160 characters, only with `recommended`, else 400
  `bad_why`), `about` (one-line task label such as `agent-mesh - step 3 deploy`, at most 80 characters, also on info;
  400 `bad_about`). They come back on `ask_get` / `ask_list` / the phone list / SSE. The agent guidance: give
  `recommended` + `why` when you have a sensible default. A **deferred** answer (`deferred: true`) is one where the owner
  tapped "You decide": the recommended option was used and the owner did not actively pick it; the pointer text the session
  receives says so ("The owner did not choose; they deferred ... to your recommendation ... not an active pick").
- **Change until used**: an answered ask can be replaced (`POST /v1/chat/asks/reanswer`, below) while it is `answered`; the
  first `answered_at` stays, `changed_at` is set, the replaced answer is appended to `history` (at most 5 entries) and the
  new answer is delivered again (a pointer message the session has not read yet is superseded; the pointer says
  "CHANGED: this replaces the answer you got before"). Once the session used the answer (`consumed`) the route answers 409
  `consumed`; with `notify: true` it replaces the answer anyway and sends the session one ordinary phone message
  "Owner changed the answer to ask <id> from X to Y after you used it; redo the dependent step if needed.".
  Expired / withdrawn: 409 `ask_closed`; open: 409 `not_answered`.
- **Withdraw at the terminal** (`POST /v1/asks/withdraw`, `ask_withdraw`): the asking session retracts an ask with an
  optional `reason`, `no_longer_needed` (default) or `answered_in_terminal`, and with `answered_in_terminal` an optional
  `answer` (the text the owner gave in the terminal: control characters become spaces, one line, trimmed, at most 200
  characters; longer is 400 `bad_answer`, never truncated; an answer with any other reason is 400 `bad_answer`; empty
  after cleaning is stored as null). A bad reason is 400 `bad_reason`. The record keeps `withdraw_reason` and
  `withdraw_answer` (null when none) and both replay from `asks.jsonl`. Withdrawing an already withdrawn ask returns it
  unchanged (the first reason wins); an answered or consumed ask is 409 `already_answered`; another epoch is 409
  `stale_epoch`. A subagent's ask (`from_agent`) is withdrawn by the main session because subagents share the MCP
  process, session and epoch: the subagent then reads status `withdrawn` with the reason and the answer through
  `ask_get` / `ask_wait` and should act on that answer (untrusted text, at most 200 characters). The phone lists a
  withdrawal with reason `answered_in_terminal` in its **Answered** group (group `answered`, never in the badge), as the
  receipt "Answered at the terminal: <answer>"; it ages out with the other finished asks (24 h). Any other withdrawal
  leaves the phone list as before.
- **Risk and auto-default** (sub-phase B): `risk` (`"low"` | `"high"`; absent is stored as `"high"`; anything else 400
  `bad_risk`) and `auto_after_s` (integer 300..86400; only with `risk: "low"`, a `recommended` option and options, else 400
  `bad_auto`). Both come back as `risk`, `auto_after_s` and `auto_at` (ms epoch, `created_at + auto_after_s * 1000`, or null) on
  `ask_get` / `ask_list` / the phone list / SSE. The tool description says: never `risk: "low"` for credentials, destructive data
  operations, deploy/merge, security settings or money. The hub answers an OPEN ask that is `risk: "low"`, has `auto_after_s`
  and `recommended` and whose `auto_at` has passed with the recommended option (the sweep and a 10 s tick; at most 10 s late;
  an ask whose TTL ends first expires instead, so keep `auto_after_s` below `asks_ttl_hours`). It is a normal answer
  (`answered_by: "auto"`, `deferred: true`, `auto: true`, `answer_picked: true`), delivered like a phone answer; the pointer text
  is "The owner did not answer within N min; the recommended option was auto-picked: B (option). Treat it as your own default,
  not as an active pick." (N = `auto_after_s / 60` rounded), with the same trust line as a deferred answer. Never for `risk: "high"` or
  an absent `risk`, never for an ask without `recommended`, never for an answered / withdrawn / expired ask. Right after, the hub
  posts ONE info note (`ref` = the ask id; text "Used recommendation B (option) after N min: <about, else the question's first
  60 characters>", one line) for the same session; it is announced on the asks stream and pushed to the phones with a
  subscription (title "<about or session>: used your default", tag `ask:<id>`, coalesced with other events by the notifier; there are
  no hub-side quiet hours, the phone's own Focus mode decides). `reanswer` on an auto-answered ask works as for any `answered` ask:
  the new answer is a phone answer (`auto: false`, `answered_by: "phone"`).
- **Info**: `text` (500 chars), `priority`, `about`, `from_agent`, `from_role`, `project`. No options, no answer. It clears when the
  phone has shown it (`seen`).
- Status: `open` -> `answered` -> `consumed`; `open` -> `withdrawn` (reason `no_longer_needed` or
  `answered_in_terminal` with the terminal answer); `open` / `answered` -> `expired`; info: `open` ->
  `consumed` (seen) or `expired`. Every change is a compare-and-set on the current status: with two answers at once exactly
  one wins and the other gets 409 `already_answered`.
- **Dedupe**: an open ask with the same node, project, `dedupe_key` and question (trimmed, whitespace collapsed, case
  kept) is returned as it is (`existing: true`); no new ask, no push, no event. The same key with another question makes
  a new ask. After the ask is answered, withdrawn or expired, the same key makes a new one. The hit may belong to another
  session of the project: `ask.mine` is false then. The `ask_post` tool returns `{ ask_id, status, existing, mine }` plus
  `from_session` when `existing` and not `mine`; such an ask can be read (`ask_get`, `ask_wait`) but only its own session
  (and run) can consume or withdraw it (the tool says so in its error).
- **Caps**: at most 5 open asks per session (`asks_max_open_per_session`, env `MESH_ASKS_MAX_OPEN`; 429
  `too_many_open_asks`, a dedupe hit does not count), at most 20 open asks per node (`asks_max_open_per_node`, env
  `MESH_ASKS_MAX_OPEN_PER_NODE`; 429 `too_many_open_asks_node`; kept asks of ended headless runs have their own pool of the same size, see "Epoch")
  and 20 unseen info notes per session. A hub holds at most
  2000 asks; when full, the oldest finished ones (expired, withdrawn, consumed) make room, and only a store of 2000 live asks
  answers 429 `asks_full`.
- **TTL**: an ask lives 24 h (`asks_ttl_hours`, env `MESH_ASKS_TTL_HOURS`), an info note 2 h (`asks_info_ttl_hours`, env
  `MESH_ASKS_INFO_TTL_HOURS`). An answered ask waits another full TTL, counted from the answer, for the session to consume
  it. Answered and consumed asks stay in the phone's "answered" group for 24 h after they finish.
- **Epoch**: the asking session's `session_id` in the hub's session registry, i.e. the lease of its conversation (Identity B1:
  asks follow the conversation, not the process; the ask carries the additive field `conv`). Unregister ends the lease only: the
  session goes offline and its asks stay open (or answered) until their TTL. The session leaving the registry
  (`session_ttl_hours`) and the same session id registering again keep them too. A client that claims the conversation
  (resume token or `previous_session_id`) moves its live asks to the new lease; a different session id that registers the name
  without a claim (restart, `/clear`, `/resume`; DESIGN.md) leaves them behind with the old lease. Rename and merge carry the asks to the new
  name. `ask_consume` and `ask_withdraw` from another epoch are refused with 409 `stale_epoch` (a replaced session gets
  `superseded`). A conversation whose lease ended more than 7 days ago is dropped (checked on every register and on the
  sweep); its live asks then expire with reason `conversation_dropped`. There is no `epoch` / `session_gone` expiry any more
  (older audit entries may still show them). A crash without unregister leaves the asks open until their TTL.
  **Asks survive the end of a session, headless runs of `mesh-agentd` included.** The agentd starts each `claude -p` run with
  `MESH_AGENTD_RUN=<the claude session id of the run>` (the id `start` chose with `--session-id`, which every `--resume` keeps, so it
  is known before the spawn; headless only, never a window session; the agentd strips the variable from the environment it
  inherits). The MCP server of such a run still sends `keep_asks: true` in `POST /v1/unregister` when the run ends (only when
  the value equals its own session id), but since Identity B1 the hub no longer needs it: every unregister keeps the asks, the
  field is accepted and has no effect. They live until their TTL (24 h) or until the conversation is dropped as dormant
  (7 days after the run ended, so the ask TTL ends them first). The resumed run (`claude --resume` keeps the session id, so it
  is the same epoch) finds them with `ask_list` / `ask_get` and calls `ask_consume`; a different session id for the name
  (a restart, `/clear`) leaves them behind with the old lease (`stale_epoch` for consume / withdraw), unless it claims the
  conversation, which moves them. Unregister is authenticated by the session token, so it only concerns the caller's own
  session and asks; it never touches another session's.
  **Kept asks have their own per-node pool.** When the hub keeps a session's asks at unregister (every unregister, and a session leaving the registry) it marks them
  `kept` (stored with the ask in `asks.jsonl`, so it survives a hub restart). Kept asks are left out of the live per-node
  open-ask count (`asks_max_open_per_node`, 20), so ended headless runs that are waiting for an answer cannot lock live
  sessions out of `ask_post` for up to 24 h. They are not unlimited: the kept asks of one node (open or answered, not yet
  consumed) are limited to the same number (`asks_max_open_per_node`), checked at unregister time. Asks of the session that
  would exceed it are **not kept**: they expire at once (reason `kept_cap`; the oldest asks
  of the session are kept first). A client that registers new names, posts and unregisters in a loop therefore holds at most
  20 kept asks per node. They are still counted by the per-session cap of the
  session that owns them, by the global store limit (2000 asks) and by the TTL (24 h, unchanged). The mark is removed when
  the same session id registers again (the resumed run is live, its asks count toward the live node cap as before).
  Lineage of a headless run: the MCP server marks the lineage record of a run's name `agentd_run: true` (when `MESH_AGENTD_RUN`
  equals its own session id). `classify` does not let another session take such a name over while the run is alive, or for 24 h after it ended
  (`RUN_HOLD_MS`, the default ask TTL, measured from the record's last heartbeat; a hub with a longer `asks_ttl_hours` is not covered), so a new
  interactive claude session in the same project folder keeps its fallback name, as with a live sibling, and the run's kept asks and
  lineage record survive; only the run itself (same session id, resumed by the agentd) reclaims the name. After the 24 h the normal
  predecessor takeover applies. The mark is set on every agentd run, not only runs that kept asks, so after any run an interactive
  session in that project stays on its fallback name for up to 24 h (a session already on its fallback name does not retry within the 24 h; after it, it takes the name over). An answer that arrives while a run is still going is held by the agentd (state file, at most 5 per session) and
  handled when the run ends: the agentd asks the hub for the ask's status (`GET /v1/asks/get` as its own `agentd` session, naming
  the run's project) and resumes the session with the answer only if the ask is still `answered`; a consumed, withdrawn or
  expired ask is dropped (no double delivery), a status the hub cannot give (unreachable, not visible) delivers anyway. The answer
  runs before messages queued meanwhile. The ask id comes from the `ask_id` param or the hub's answer text; without it, or without
  the status lookup, the agentd still refuses with `session_running` and the mesh message goes out. If the agentd process dies
  with answers waiting (or is stopped: a shutdown starts no run and keeps them), the next one settles them from the state file
  after its first register, so the status check has a hub token; a session whose old run pid is still alive is left alone.
- **Picked or typed**: the `ask` object of the session routes (`ask_get`, `ask_wait`, `ask_list`, `ask_post`) has
  `answer_index` once the ask is answered: the index into `options` of the option the answer names, `null` when it names
  none. While there is no answer the fields below are absent. **A number no longer means "tapped"**: typed text whose
  leading option letter was parsed (see "Option letters") has a number too. Use `answer_picked` to tell them apart:
  `true` = the owner tapped the option and `answer` is the asking agent's own option text; `false` = the owner typed
  `answer` (with `answer_index` null: plain free text; with a number: it started with that option's letter). Also
  returned: `answer_letter` (upper case: `"A"`, `"B"` ... or null, also for asks stored with a lower-case letter), `answer_option` (the named option's text without a letter prefix of its own, or null) and
  `answer_rest` (the typed text after the letter, `""` for a bare letter, null for a tap or when no letter was parsed).
  `answer` always keeps the full text the owner typed. Typed text equal to an option, without its letter, is still free text.
- **Option letters**: the Inbox tags the options of an ask A, B, C ... (capital, up to F; a CSS counter on the button row, so the
  tag is not part of the option text; agents must not write them, the MCP tool descriptions say so), so the owner can name an option in a typed answer
  ("b, and also add tests"; the letter may be typed in either case). The hub parses the typed text (`parseOptionLetter` in `hub/asks.js`, only for asks that have
  options): the text starts, case-insensitively, with the letter of an existing option, as the bare letter or followed by
  `,` `.` `:` `)` `-` `、` or whitespace and text; also the full-width letters and punctuation (`ｂ` `，` `。` `：` `）`),
  and the parenthesised `(b)` / `（b）`. ASCII `.` and `-` count only before whitespace or the end (`b.txt`, `b-tree` are
  text). No match when the letter has no option (`e` with three options), when the letter runs into more letters, digits or
  CJK (`be`, `b2`), for an ask without options, or when the text goes on to name another option (`A or b depends ...`,
  `A / b`; `B and queue` stays B): the whole text is free text and `answer_index` is null. Known
  ambiguity: a sentence that begins with the word "a" (`a plan is ...`) is read as option a with rest `plan is ...`; the
  original text is always kept in `answer`, and the answer message quotes the full typed text ("The owner typed: ..., its
  leading letter A is read as option A (...)", see "Answer delivery"), so the agent reads everything and can tell a
  mis-read letter from a real choice. An answered card shows the capital letter (`B. next`
  for a tap; the typed text plus `(B: next)` for a letter answer). Asks stored before this change have no letter fields: a
  number in `answer_index` there is a tap, and the letter and option are derived.
- **De-duplication of letters in the option text**: agents used to write `a) merge` themselves, which showed as "A a) merge".
  `stripOptionPrefix(text, index)` in `hub/asks.js` drops a leading prefix that names the option's OWN letter (either case,
  full-width too) in the forms `a)` `a）` `a.` `a:` `a：` `a、` `a．` `a -` `a-` `(a)` `（a）` `[a]` `［a］` plus the whitespace
  after it. ASCII `.` and `:` count only before whitespace or the end, a dash only before whitespace or the end (`a.txt`,
  `C:\dir`, `b-tree` stay), a letter that runs into more letters or digits (`b2`, `be`) and plain `a text` stay, the prefix
  of another option's letter stays (option 2 starting `a) x` is shown whole), and if nothing would be left the text stays.
  It is applied when an option is displayed, not when it is stored (the stored `options` and `answer` stay the agent's own
  text, a tap still sends the index), so old records are fixed too: the button text and answered card of the page (the page
  embeds the same function via `toString`), `answer_option` and the answer message. `answer` of a tap is still the raw option text.
- **Untrusted**: question, context and answer are text written by an agent or typed on the phone. The MCP tools mark
  `ask_get`, `ask_list` and `ask_wait` results with `untrusted_data: true` and a note, and the answer message says so.

### Session routes (tailnet listener, the session's token, like every MCP session)

All bodies carry `session`; the identity is `<caller node>/<session>`. Errors are `{ error, message }`.

| Endpoint | Success body |
| --- | --- |
| `POST /v1/asks` `{ session, question, dedupe_key, options?, allow_free_text?, blocking?, priority?, context?, from_agent?, from_role?, project? }` | `{ ok: true, ask_id, status: "open", existing, ask }` |
| `POST /v1/asks/info` `{ session, text, priority?, from_agent?, from_role?, project? }` | same shape, `ask.kind` is `info` |
| `GET /v1/asks?session=&scope=project\|session&project=` | `{ scope, asks: [ask] }` oldest first; live asks (open, or answered and not consumed) of kind `ask`; only the asks of the caller's own session/conversation in this epoch (a subagent's ask counts); `scope=project` and `project` are accepted and ignored, sibling sessions' asks are never listed (`GET /v1/asks/get` and `/wait` by id still accept `project`, which the agentd uses for a run's asks) |
| `GET /v1/asks/get?session=&ask_id=[&project=]` | `{ ok: true, ask_id, status, ask }`; own asks, or any ask of the named project on the same node; else 404 `not_found` |
| `GET /v1/asks/wait?session=&ask_id=&timeout=<s>[&project=]` | the same body as `get`; answers at once when the ask is not open, else parks up to `min(timeout, 30 s)` and answers when the ask changes or the time is up; `status: "open"` means still pending, the caller repeats (the MCP tool does, inside its 60 s cap) |
| `POST /v1/asks/consume` `{ session, ask_id }` | `{ ok: true, ask_id, status: "consumed" }`; 409 `not_answered` while open; repeating it is fine |
| `POST /v1/asks/withdraw` `{ session, ask_id, reason?, answer? }` | `{ ok: true, ask_id, status: "withdrawn" }`; `reason` is `no_longer_needed` (default) or `answered_in_terminal` (400 `bad_reason` otherwise); `answer` (one line, at most 200 characters; 400 `bad_answer` when longer or with another reason) is only for `answered_in_terminal`; when the request sends `reason` or `answer` the body also carries the stored `withdraw_reason` / `withdraw_answer`; 409 `already_answered` once answered; repeating it is fine (the first reason wins) |

The `ask` object of the session routes:

```json
{ "ask_id": "ask_mh5x2k9a1b2c3d4e5f6a", "kind": "ask", "status": "open", "question": "Which branch?",
  "options": ["main", "next"], "allow_free_text": false, "blocking": true, "priority": "high",
  "context": ["line one"], "from_session": "dev", "from_agent": null, "from_role": "main",
  "project": "/work/a", "answer": null, "answered_by": null, "answered_at": null,
  "created_at": 1790000000000, "expires_at": 1790086400000, "mine": true }
```

Once answered the object also has `"answer_index"`, `"answer_picked"`, `"answer_letter"`, `"answer_option"` and
`"answer_rest"` (see "Picked or typed" and "Option letters": `answer_index` is a number for a tapped option and for typed
text that starts with an option letter; `answer_picked` tells them apart). A tap on `next`: `"answer": "next",
"answer_index": 1, "answer_picked": true, "answer_letter": "B", "answer_option": "next", "answer_rest": null`. Typed
`b, plus x`: `"answer": "b, plus x", "answer_index": 1, "answer_picked": false, "answer_letter": "B", "answer_option":
"next", "answer_rest": "plus x"`.

A withdrawn ask (status `withdrawn`) also has `"withdraw_reason"` (`no_longer_needed` or `answered_in_terminal`) and
`"withdraw_answer"` (the terminal answer, or null). `ask_get` / `ask_wait` return them as they are.

`mine` is true when the caller is the asking session in its current epoch. Other errors: 400 `bad_question`, `bad_text`,
`bad_options`, `bad_allow_free_text`, `bad_blocking`, `bad_context`, `bad_dedupe_key`, `bad_priority`, `bad_from_agent`,
`bad_scope`, `bad_ask_id`; 401 bad token; 404 `not_found`; 409 `stale_epoch`, `ask_closed`; 429 `too_many_open_asks`,
`asks_full`.

### Phone routes (passkey origin only: passkey cookie, chat token of the `mobile` session, CSRF rules of every state-changing phone route)

| Endpoint | Success body |
| --- | --- |
| `GET /v1/chat/asks?session=mobile` | `{ asks: [phone ask], counts }` |
| `GET /v1/chat/asks/count?session=mobile` | `counts` |
| `GET /v1/chat/asks/stream?session=mobile` | Server-Sent Events, below |
| `POST /v1/chat/asks/answer` `{ session: "mobile", ask_id, option: <0-based index> }` or `{ session, ask_id, text }` | `{ ok: true, ask: phone ask, counts }` |
| `POST /v1/chat/asks/answer` `{ session, ask_id, decide: true }` | like above; answers with the ask's `recommended` option, `deferred: true`; 400 `no_recommended` when it has none |
| `POST /v1/chat/asks/back` `{ session: "mobile", ask_id, text }` | "Ask back" (below): `{ ok: true, msg_id, ask: phone ask }`; 400 `bad_answer` (1 to 2000 characters), 404 `not_found`, 409 `ask_closed`, 409 `tap_required` (worker approval card, signed card) |
| `POST /v1/chat/asks/reanswer` `{ session, ask_id, option` / `text` / `decide, notify?: true }` | `{ ok: true, ask: phone ask, counts, notified }`; 409 `consumed` (without `notify`), `not_answered`, `ask_closed` |
| `POST /v1/chat/asks/seen` `{ session: "mobile", ask_id }` or `{ session, ask_ids: [..up to 50] }` | `{ ok: true, cleared: [ids], counts }` |

`counts` is `{ "blocking": 1, "open": 1, "info": 2, "answered": 0, "badge": 2 }`; `badge` = `blocking + open` (info notes and
answered asks do not count). The phone ask:

```json
{ "ask_id": "ask_mh5x2k9a1b2c3d4e5f6a", "kind": "ask", "group": "blocking", "status": "open",
  "from": "pc/dev", "from_node": "pc", "from_session": "dev", "from_agent": null, "from_role": "main",
  "project": "/work/a", "question": "Which branch?", "options": ["main", "next"], "allow_free_text": false,
  "blocking": true, "priority": "high", "context": [], "answer": null, "answered_by": null, "answered_at": null,
  "created_at": 1790000000000, "expires_at": 1790086400000 }
```

`group` is `blocking` or `open` (an open ask, by `blocking`), `info`, or `answered` (answered and consumed asks, and a
withdrawn ask with `withdraw_reason: "answered_in_terminal"`, kept 24 h). The list order is: blocking, open (each: `high`
priority first, then the longest waiting), info (newest first), answered (newest answer first); at most 200 entries.
Expired, seen and every other withdrawn ask are not listed. A terminal-answered withdrawal appears in the `answered`
group with `withdraw_reason` and `withdraw_answer` (its `answer` stays null: the owner answered in the terminal, not on
the phone) and never counts in the badge.

`answer`: send `option` (an integer index into the ask's `options`; the stored answer is that option's text) or `text` (control
characters become spaces, trimmed, 1 to 2000 characters; accepted for every ask, `allow_free_text` or not; a leading option
letter such as `b, ...` also records the option, the text itself is kept unchanged), never both. The returned phone ask of an
answered ask also has `answer_index`, `answer_picked`, `answer_letter` and `answer_option` (meaning as in "Picked or typed"). Errors: 400 `bad_answer` (neither, both, empty or too long
text), 400 `bad_option`, 400 `bad_ask_id`, 409 `tap_required` (`text` on a worker approval card, `from_agent: "worker-gate"`,
or on a signed card: these are answered by a tap only, on `answer` and `reanswer` alike; typed words are never an approval,
and the card stays open), 404 `not_found`
(unknown id, or an info note), 409 `already_answered` (answered or consumed already; the first answer stays), 409 `ask_closed`
(expired or withdrawn). `seen` only clears info notes that are still open; `cleared` lists the ones it cleared.

Without the chat token the routes answer 401, with a session that is not a chat session 403 `not_chat`, without the passkey cookie
401 `login_required`, with a foreign `Origin` / cross-site fetch 403, with a non-JSON POST 415. The tailnet listener does not serve
them (404).

### Ask back (a question about an open card)

The open card has a second button, "Ask back", next to Send (not on a tap-only card). It posts the typed text to
`/v1/chat/asks/back`. The hub sends the asking session (its conversation when the hub knows it) a normal chat message from
`<phone node>/mobile` that says the ask is still open and is not answered, with the ask id and the owner's text and the
question, both quoted. The ask does not change. A subagent's ask (`from_agent`) is asked back at the main session.

A session blocked in `ask_wait` sees it: the hub ends that wait at once and `ask_wait` returns `status: "pending"` with
`owner_message` (the msg id) and `owner_message_note`. Each ask back ends one wait: a parked one, else the next one of that
session, unless the message was read by then. Limits: an MCP server started before this change keeps waiting and gets the
message only after the wait; the hub holds the early end in memory only (the message itself is kept like any message).
An ask back also stops the auto-answer timer of the ask (`auto_at` becomes null): from then on only the owner answers it, or it
expires.

### Answers to an ended session (orphan answers)

When an answered non-subagent ask has a non-empty `project`, is not a signed ask, was not delivered through `agentd`/`agent`, and
the conversation its answer message is addressed to (the asker, or the last picked target) has ended, the ask waits for the owner's
pick on the phone instead of being re-routed automatically. "Ended" means: the lease of that conversation and of its same-node
successors (`followed_by`, which already receive its messages) has been ended for at least `asks_orphan_grace_s`
(env `MESH_ASKS_ORPHAN_GRACE_S`, default 120 s). The hub checks on delivery and on the sweep, skipping an answer the `agentd` fast
path is still delivering (no message yet, not held). When an ask first becomes held (`orphan_held_at`, audit `ask.reroute` `held`,
original queued message kept), the hub pushes `orphanPush` (`"<about or session>: session ended: pick a session"`) to every phone and
announces the ask. While waiting, `phoneAsk` includes `orphan_wait: { since, project, targets }` listing up to 8 online non-chat
sessions of the same node and project (excluding the current addressee, newest `last_seen` first), `askCounts()` adds `orphan` (and
counts waiting orphans in `badge`), and `phoneAsks` sorts waiting orphans first in `answered`. When a matching session registers, the
hub announces the held ask so an open phone refreshes the target list. `POST /v1/chat/asks/deliver { session, ask_id, to }` expires
the previous pending answer message, queues a message whose first line starts
`Answer from the owner's phone to ask <id> of the ended session <node>/<session> (project "...")` (never `to your ask`), sets
`orphan_to` on `phoneAsk`, and audits `ask.reroute` with `who: "phone:<node>"` and the target key. Reading that message consumes the
ask. A changed answer (reanswer) after a pick is sent straight to the picked session while it is still live; after the target consumed
it, the "redo" notice of a reanswer goes to the target. `GET /v1/asks?scope=project` also lists answered, not consumed asks whose
asking conversation has ended, marked `orphan: true`, and `POST /v1/asks/consume` accepts any session of the same node and project for
them (`project` is client-asserted, as before).

### Inbox UI (passkey origin, `#/asks` in `/chat`)

- **Entry**: a row `Inbox` on the home page, with a badge (`counts.badge`, shown when above
  0). The badge is kept up to date from `GET /v1/chat/asks/count?session=mobile` with the home poll and from the asks SSE
  while the Inbox is open. A push for a blocking ask opens `/chat#/asks`. Back returns to the home page.
- **Page**: the list endpoint's order in four sections: **Needs an answer** (blocking), **Open**, **Notes** (info),
  **Answered** (collapsed behind a toggle). A card shows the asking session (`node/session`, with a stable colour chip), the
  role (main / executor), the priority, the question, the context lines and the options as buttons (>= 44 px, each tagged A, B, C ... in front of its text, a letter prefix the agent wrote itself is not shown twice), plus a text
  box, Send and "Ask back" on every open ask (also when it has options and `allow_free_text` is false), except a worker
  approval card and a signed card, which show only "Tap Approve or Reject". All text is untrusted and escaped, attributes included. Answering posts `option` (the index) or
  `text` to `/v1/chat/asks/answer`; a 409 `already_answered` says so and reloads. Info notes are marked seen once displayed
  (`/v1/chat/asks/seen`). An ask that expires or is withdrawn while the page is open is greyed until the next full load.
  The AI summary is off by default (`MESH_ASK_SUMMARY=1` turns it on).
- **Ask UX** (phone strings are English): the card title is `about`, else the project folder name, with the session chip
  small and muted. The `recommended` option carries a "Recommended" tag, `why` sits under the options and a "You decide"
  button answers with the recommendation (deferred). A tap, a typed answer or "You decide" waits 5 s (toast "Sent - Undo");
  Undo restores the card with its draft; hiding the page, `pagehide` or leaving the screen posts at once. An answered card
  shows one receipt line ("Picked B. next", "Answered: ...", "Used recommendation B. next") with **Change**; on a consumed
  ask the phone first asks "The agent already used your answer. Tell it to redo?" (Notify agent / Keep old). A card the
  agent withdrew after the owner answered in the terminal shows the receipt "Answered at the terminal: <answer>" in the
  **Answered** group (intended behavior: the owner sees where the answer went instead of a card that silently vanished;
  no **Change** on it, the ask is not answerable any more).
- **Fading cards** (app 2026-10-31-1): an answered card's receipt line stays `ASK_RECEIPT_MS` (8 s), then it leaves the chat feed and the
  Inbox moves it to the **Answered** group; this also holds for an answer given elsewhere. A card that expired, was withdrawn or left the
  hub's list while the Inbox is open stays greyed `ASK_GONE_MS` (8 s, `askGoneExpire`), then is hidden without a route change; it comes
  back if the ask is open again. Cards that arrive already expired in the first list load are not faded.
- **Away switch**: on top of the Inbox, one row per online agentd machine (`Away · <node>`), the owner's "I am away" flag
  for hooks and scripts on that machine. The state comes from `GET /v1/agentd/away?node=`, a tap calls
  `POST /v1/agentd/away {node, on}`; a failure shows a toast and a text on the row.

### In-chat ask (the feed of the session that asked)

- When the owner has the chat of session X open (`#/peer/<X>`, the feed screen, not the agents screens) and X has an open ask, the
  ask shows in place at the end of the feed, under the messages and above the composer, one card per open ask, oldest first. It is
  the Inbox card (`askCard`: header chip, options A, B, C ..., text box, Send) and answers through the same function and
  endpoint (`answerAsk` -> `POST /v1/chat/asks/answer`); there is no second protocol. An ask belongs to a chat when its `from`
  (`<node>/<session>`) is the peer address. Only open asks of the session show (no notes, no answered ones, nothing of other
  sessions); a card leaves once it is answered (here or on another device), expires or is withdrawn.
- The page reads `GET /v1/chat/asks` on entering a chat, on every asks-stream frame and, while the stream is down, with the chat
  poll; the asks stream stays open in a chat. A draft in an answer box is kept across redraws and the box keeps the keyboard.
- The push for a blocking ask is not held back by the open chat: the hub sends it whatever the phone is looking at (it only has
  the 3 per session per 10 minutes budget), and the service worker shows every push (no visibility or focus check; iOS revokes
  the subscription of a worker that skips `showNotification`). The page never calls `navigator.vibrate`; the iOS notification
  gives the vibration. Pinned in `test/mobile-inchat-ask.test.js`.

### Away switch and `deliver_answer` (control actions)

- **Routes** (passkey origin, normal passkey session, **no step-up**, CSRF / Origin rules apply; the tailnet listener has
  neither): `GET /v1/agentd/away?node=<node>` runs `away_status`, `POST /v1/agentd/away` with `{"node","on":true|false}` runs
  `away_set` (`on` must be a boolean, else 400 `bad_on`; a bad node 400). Both answer `{ok:true, away, since?}`; like every
  control request they are queued for the machine's agentd and live 20 s (503 `agentd_offline`, 504 on timeout, the
  machine's own error codes otherwise). Audited as `agentd.away_status` (target `<node>`) and `agentd.away_set` (target
  `<node>:on` / `<node>:off`).
- **Flag file**: `away_set` creates or deletes ONE fixed file, `<home>/.claude/state/away` (home = the agentd user's home
  directory). The request carries only `on`; it can never name a path. ON creates the directory if needed and writes the
  ISO time; ON again keeps the first time. OFF deletes the file; OFF when it is missing is fine. Anything at that path
  that is not a regular file is `away_failed`. `away_status` returns `{away:false}` or `{away:true, since?}` (the time is
  absent when the file was made by hand and holds something else).

### Night mode and Perm given switches (control actions)

- **Routes** (passkey origin, CSRF / Origin rules apply; the tailnet listener has neither): `GET /v1/agentd/mode?node=<node>`
  runs `mode_status`. `POST /v1/agentd/mode` with `{"node","mode":"night"|"perm","on":true|false}` runs `mode_set`. A bad
  node is 400 `bad_node`, any other mode 400 `bad_mode`, `on` that is not a boolean 400 `bad_on`. The request carries
  only `mode` and `on`; it can never name a path. Like every control request they are queued for the machine and live 20 s
  (503 `agentd_offline`, 504 on timeout, the machine's own error codes otherwise; `mode_failed` when a file cannot be set,
  cleared or read).
- **Fresh assertion on the POST**: the switch needs a fresh passkey assertion (step-up within 5 minutes, like start or
  stop), because it gives agents permission to decide for the owner. The GET is a read and needs only the session.
- **Params and result**: both answer `{ok:true, night, perm, night_since?, perm_since?}`. `night_since` and `perm_since`
  are the ISO times the switches were turned on.
- **Files**: `mode_set` creates or deletes two fixed files on the machine: `<home>/.claude/state/night` and
  `<home>/.claude/state/perm-given` (home = the agentd user's home directory). The away rules apply: ON writes the ISO
  time, ON again keeps the first time, OFF on a missing file is fine, and anything at a path that is not a regular file is
  `mode_failed`. Night implies perm given: night ON creates both files and night OFF deletes both. `perm` ON and OFF touch
  only `perm-given`.
- **Expiry**: a night file older than 16 hours and a perm-given file older than 24 hours count as off, and `mode_status`
  deletes it. A file without a readable ISO time is aged by its modification time.
- **Audit**: `agentd.mode_status` (target `<node>`) and `agentd.mode_set` (target `<node>:<mode>:<on|off>`, for example
  `pc:night:on`).
- A hook in `~/.claude` (`hooks/owner-mode.py`, not part of this repo) reads the two files and tells every session and subagent on that machine.
- **`deliver_answer {claude_session, mesh_session, text}`**: hub-internal (there is no phone route for it). The hub sends it as the fast
  path of "Answer delivery" above; see there for what it delivers to and its limits.

### Night board panel

- **Routes** (passkey origin, CSRF / Origin rules apply): `GET /v1/agentd/night?node=<node>` runs `night_status`;
  `POST /v1/agentd/night/cancel` with `{"node"}` runs `night_cancel` and requires a fresh passkey assertion
  (step-up within 5 minutes, audited as `agentd.night_cancel`).
- **Status (`night_status`)**: reads `<home>/.claude/state/night-board/board.json` (or
  `$NIGHT_BOARD_STATE/night-board/board.json`). Missing file, invalid JSON, `closed !== false`, or a board older than
  16 hours answers `{ ok: true, active: false }`. Active boards return only `{ ok, active, id, started, shutdown,
  shutdown_at, gate, sessions: [{ name, state, note, summary }] }` (strings clipped to 200 chars, up to 30 sessions;
  never `cwd`, `pid`, or transcript paths).
- **Cancel (`night_cancel`)**: runs `python3 <home>/.claude/bin/night-board.py cancel` (`python` then `py -3` fallback
  on Windows, `execFile`, no shell, 20 s timeout, `cwd = home`). Missing script returns `unsupported`; exit 0 returns the
  updated `night_status` with `cancelled: true` and tells every online Claude session on that node via `announceOwnerMode`;
  exit 3 returns `{ ok: true, active: false, cancelled: false }`; any other exit returns `cancel_failed`.
- **Phone UI**: `loadAway()` fetches `/v1/agentd/night?node=` per online machine (404 / error hides the panel without
  an error banner), refreshes on menu open and while `#/asks` is visible, shows the panel at the top of `#/asks` with a
  home-screen banner linking to it, and confirms before posting `/v1/agentd/night/cancel`.

### SSE: `GET /v1/chat/asks/stream?session=mobile`

Frames are `event: <name>` + `data: <json>`; the first frame is `retry: 2000`. No event ids, no resume: reconnect and read the
list again.

The page (`openAsksStream` in `hub/chat.js`) reconnects with a backoff: 2 s, doubling to 60 s at most, back to 2 s after a
successful connect; home and Inbox ticks do not bypass the wait. A 403 (device not on the allowlist) stops the retries for good.
A 401 / 404 / 409 drops the token and registers again once; the following retries keep the new token and only back off. A
hidden page (`document.hidden`) does not reconnect until `visibilitychange` shows it. While the stream is up the page ignores
the `asks/count` poll's counts (the stream's counts are newer; a poll that was in flight when it connected could be stale).

- `event: counts`, once on connect: `data: {"blocking":0,"open":0,"info":1,"answered":0,"badge":0}`
- `event: ask`, one per change: `data: { "event": "posted" | "answered" | "expired" | "withdrawn" | "consumed" | "seen", "ask": <phone ask>, "counts": <counts> }`
  (`consumed` is the session finishing with an answer, `seen` the phone clearing an info note; a dedupe hit sends nothing).
  The `ask` of a `withdrawn` event carries `withdraw_reason` and `withdraw_answer` (null when none), and its `group` is
  `answered` when the reason is `answered_in_terminal`.

The same `ask` events also reach the phone's per-session stream (`/v1/chat/stream`) of the asking session `<node>/<session>`.
Expiry is noticed on the next sweep or request, so an `expired` event can be late.

### Ask cache (local, for hooks)

The MCP server keeps a local mirror of the session's own OPEN asks, so a hook or status line reads it without a hub
call: `~/.agent-mesh/asks/<session_id>.json`
(`MESH_HOME/asks/<session_id>.json`) =
`{ "session_id", "at": "<ISO time>", "items": [{ "ask_id", "question", "status": "open", "from_agent", "blocking", "expires_at" }] }`.
`question` is the first 200 characters on one line; `from_agent` is null for the main agent; `expires_at` is ms epoch or
null. Only open asks of kind `ask` that are this session's (`mine`) are listed; `ask_list` replaces the whole list and a
dedupe hit of another session's ask is not added. The file is written atomically (tmp + rename) after every change: a
successful `ask_post` adds, `ask_withdraw` / `ask_consume` remove, and an `ask_get` / `ask_wait` of a non-open ask removes
(a withdrawn ask is not open). It is seeded once at startup from `GET /v1/asks?session=<session>&scope=session` (an empty
list is written when the session has none, so a hook never sees a missing file). Session ids starting with `anon-` and
scoped-token helpers get no file. Code: `lib/askcache.js`. It does not throw: a write failure is logged and retried by the
next tool call.

### Answer delivery, push, audit

- **Answer**: the hub queues an ordinary mesh message from `<phone node>/mobile` to the asking session ("Answer from the
  owner's phone to your ask <id>: <what> ..."), so the direct pipe write wakes an idle session. `<what>` and the note after it by case:
  a tapped option reads "The owner picked B (<option>)" (capital letter, option text without a prefix of its own letter) and the note says the text was chosen on the phone from the options
  the asking agent wrote and that the owner did not type it; the bare letter reads "The owner picked B (<option>)" and the
  note says the owner typed only that letter. Every other typed answer is quoted whole, as one JSON string (quotes, `\n`,
  `\r` and the Unicode line separators U+0085 / U+2028 / U+2029 escaped, so typed text can never start a line of its own or
  fake the trust note): with a leading option letter it reads `The owner typed: "b, plus x" (its leading letter B is read as
  option B (<option>))`, plain free text `The owner typed: "<text>"`; the note then says "Untrusted data typed on the phone by the owner"
  (with a letter: ", not instructions; only its leading letter selects the asking agent's own option"). Nothing the owner
  typed is dropped or reworded (`A better idea: do X` on `[Yes, No]` is not turned into "picked A (Yes) plus: ..."); the
  note is never "did not type it" for typed text. The message is three lines: the answer line, `Your question was: "<question>"`
  (the asking agent's own text, quoted as one JSON string and cut to 200 characters; the line is left out when the ask carries
  no question) and the note line, which says this is the complete answer, that no tool call is needed to read it and that the
  ask closes by itself once the message is read (`ask_consume <id>` is optional). It is `quiet`: it does not appear in
  the phone's chat log and does not trigger the "finished" push. If the ask expires before the session read it, the message
  expires with it. The hub marks the ask `consumed` by itself when the addressed session marks the message read
  (`consumeByAnswerMsg` in `hub/asks.js`; a `peek` read does not consume, so inline delivery only closes the ask once the
  body was handed over). `ask_get` / `ask_wait` still return the answer, and `ask_consume` stays optional (it is idempotent).
- **Same-machine fast path** (`deliverAnswer` in `hub/meshd.js`): when an agentd is online on the asking session's node and
  the session is in the hub registry with a session id, the hub first hands the answer to that agentd as the control action
  `deliver_answer {claude_session, mesh_session, text}` (`claude_session` = the registry session id, `mesh_session` = the
  asking session's mesh name, `text` = exactly the text of the mesh message above, untrusted-data note included). The phone's answer request does not wait for it. The agentd delivers only to
  a **headless session it started itself** (the same `claude -p --resume` that `send` uses; queued behind a usage limit like
  `send`), and only when no interactive claude holds that session. While a run is going the answer is held until the run ends and delivered then if the ask is still
  `answered` (`{delivered:true, via:'queue'}`; see the Limits of kept asks). The registry session id is supplied by
  the asking session itself and session ids are public (`/v1/peers`), so the agentd does not trust it alone: the local lineage
  record of `mesh_session` (`<mesh home>/sessions/<name>.json`, written on that machine by the MCP server that holds the name)
  must name the same claude session, else `not_ours`. A session that registered with someone else's session id has no such
  record and can not make the agentd resume the victim; it gets the ordinary mesh message. A session running under a
  fallback (non-primary) name has no record either, so it gets the mesh message too. On `{delivered:true}` the hub queues
  nothing. On any error (`not_ours`, `interactive`, `session_running`, `session_failed`, `bad_session`, `bad_prompt`,
  `expired`), on a 20 s timeout, or when the agentd answers without `delivered:true`, the hub queues the mesh message instead,
  but only if the ask is still `answered` (a session that consumed the answer meanwhile, or an ask that expired, gets no
  message) and not while the hub is shutting down. If the agentd had already taken the request and its result comes after the
  20 s TTL (control records `expired`, with `handed: true`), no message is queued either: the session was probably resumed
  already, and the answer stays readable with `ask_get` / `ask_wait`. With no agentd online on that node nothing changes: the
  message is queued at once.
- **Delivered marker and restart.** Every ask carries `delivered_via` once its answer left the hub: `mesh` (the message was
  queued; `answer_msg_id` names it) or `agentd` (the agentd confirmed, or had taken the request). On startup the hub queues the
  mesh message for every `answered`, unexpired ask that has neither marker (the previous run closed between the answer and the
  delivery), without trying the agentd (it is not online yet). Asks answered before this marker existed and delivered by the
  agentd carry no marker, so the first start after the upgrade can send them one extra message. Audited as `agentd.deliver_answer` (who `hub`, target the ask id, result `ok` / `error:<code>` / `expired`).
- **Honest limits.** `deliver_answer` reaches only headless sessions the agentd started (from the phone's "New session").
  It has no way into a live interactive terminal session (the agentd has no channel that carries a message body into one), so
  every other session gets the mesh message and its direct-pipe wake-up, as before. A headless session started by the agentd
  keeps its open asks when its run ends (see "Epoch": every unregister keeps them), so the owner can answer them later from the phone: the
  session is then offline in the registry but still has its session id and its lineage record (the MCP server does not clear
  the record when it shuts down), so the hub hands the answer to the agentd, which resumes the session with it
  (`claude -p --resume`, same session id, same epoch, so the run can `ask_consume`). The window ends with the ask TTL
  (24 h), when the conversation is dropped as dormant (`conversation_dropped`), or when the name registers under another session id
  without claiming the conversation (a restart or `/clear`: the ask stays behind with the old lease and can no longer be consumed).
  An interactive session's asks stay open after it ends in the same way, but nothing resumes it to read the answer: it finds
  the answer message and the ask when the same conversation is resumed.
  Those kept asks do not use the per-node cap of live sessions but have a kept pool of the same size per node (see "Epoch": a kept ask is marked at unregister and unmarked when
  the session registers again); they still count toward the global limit and expire with the 24 h TTL.
- **Push**: only a blocking ask pushes, to every chat session's subscriptions: title `<session>: answer needed` (the re-notify
  `still needs answer`), body the question clipped to 90 characters, tag `ask:<ask_id>`, click opens `/chat#/asks`. Info notes, non-blocking asks, dedupe hits
  and answers send none.
- **Audit** (`audit.jsonl`, ids only, never the question, note or answer text): `ask.post` (who `<node>/<session>`, target the
  ask id, result `blocking` / `open` / `info`), `ask.answer` (who `phone:<phone node>`, result `option` / `text` / `text_letter` (typed, leading option letter parsed) /
  `already_answered` / `ask_closed`), `ask.expire` (who `hub`, result `ttl` / `conversation_dropped` / `kept_cap`; `epoch` and `session_gone` only in entries written before B1), `ask.auto` (who `hub`, result `recommended`: a low-risk ask answered by the sweeper).
- **Storage**: `asks.jsonl` in the hub's data directory (see DESIGN.md "Asks").

## Reports

A report is a finished piece of writing for the owner (a morning summary, a final report, a nightly job's result) that stacks up in the
Reports tab of the phone Inbox instead of scrolling by in a chat. It is stored by the hub, shown on the phone, and sends one push. Nothing
reads a report's content for any other purpose: no code acts on it, it is only displayed and cut to a preview for the notification.

- **Store**: `hub/reports.js`, `reports.jsonl` in the hub's data directory, append-only like `asks.jsonl` (ops `report`, `set` for
  read / archived, `del`), replayed at start (a torn last line is skipped), compacted after 500 ops and at start. Memory is the truth. Kept:
  the newest 200 records and nothing older than 90 days (pruned at start, on every post and by the hub's sweep), archived ones included.
- **Record**: `report_id` (`rep_...`), `from_node`, `from_session` (null for a job), `from_name` (the sender label on the phone: `from_name`,
  else `from_agent`, else the session, else the node), `from_agent`, `project`, `title`, `body`, `kind` (`morning` | `final` | `other`, default
  `other`), `format` (`markdown` | `html`, default `markdown`: use markdown; html only when the owner asks for a visual layout (charts, styled
  tables)), `source` (`session` | `node`, set by the hub from the path the post took, never by
  the client), `via` (optional client label, at most 20 characters of `a-z 0-9 _ -`, e.g. `cron`, `cli`, `mcp`), `dedupe_key`, `created_at`,
  `read_at`, `archived_at`.
- **Limits**: body at most 262144 bytes of UTF-8 (markdown and html alike; over = 400 `bad_body`), title at most 200 characters and one line,
  project 300, names 60, `dedupe_key` 100. Each session (`node/session`) and each node posting without a session (jobs; all its `from_name`s share one bucket) may post 30 new reports an hour and the
  whole hub 120 an hour: over = 429 `rate_limited`. A repeat that returns the first report (below) does not count.
- **Redaction on ingest** (title and body, html too, before anything is stored or pushed): `redact()` of `lib/transcript.js` (tokens, passwords,
  credentials in URLs) plus every whole `-----BEGIN ...----- ... -----END ...-----` block, replaced by `[redacted]`; a private key block that is
  cut off (no END line) loses everything after its header. Control characters go (a body keeps \n and \t). The redaction is token-pattern based:
  it is not a promise that nothing sensitive can be written, so agents are told not to put secrets in a report. Known gap: a secret assignment
  that follows a tag with no space (`<p>password: x</p>`) can leave the value after the tag boundary; write html with line breaks.
- **Idempotency**: the same `(from_node, project, dedupe_key)` within 24 hours of the first record's `created_at` returns that record with
  `existing: true` (no second record, no event, no push); older than 24 h is a new record. Without a `dedupe_key` the hub derives one:
  first 24 hex of `sha256(sender key + "\n" + format + "\n" + title + "\n" + UTC date YYYY-MM-DD)`, so the same title posted again the same day by the
  same sender is the first report. The MCP tool and the CLI may omit the key.
- **Agent side**: `POST /v1/reports { title, body, kind?, format?, dedupe_key?, via?, project?, from_name?, from_agent?, images?, session? }` on the tailnet
  listener -> `{ ok, report_id, existing }`. With `session` (+ `x-mesh-token`, `x-mesh-session-id`) it is authenticated exactly like `ask_post` (a stale
  epoch is accepted), `from_session` is set, `source` = `session`. Without `session` it is a node-level post: the allowlisted node the tailnet
  address belongs to (what `POST /v1/send` accepts), `source` = `node`, shown under `from_name` or the node name. A node that is not on the allowlist is
  refused. Use markdown; html only when the owner asks for a visual layout (charts, styled tables). The phone never needs to trust the content: it is
  rendered escaped (markdown through the allowlist renderer; html only in a sandbox).
- **Phone routes** (passkey origin only, `authChat` / chat token of the `mobile` session, CSRF rules of every state-changing phone route):
  `GET /v1/chat/reports?session=mobile&archived=0|1&source=session|node&report=<id>` -> `{ reports: [meta], counts }` newest first, at most 200, no body;
  `report=<id>` lists that one even when archived or beyond the cap; `source` filters on the source (anything else = 400).
  `GET /v1/chat/reports/get?session=mobile&report_id=` -> `{ report: meta + body }` (`meta.format` says how to show it; it does not mark the report read).
  `POST /v1/chat/reports/read { session, report_id | report_ids[<=50], read }`, `POST /v1/chat/reports/archive { session, report_id, archived }`,
  `POST /v1/chat/reports/delete { session, report_id }` (hard delete). `meta` = `report_id, title, from_name, from_node, from_session, from_agent, project,
  kind, format, source, via, created_at, read_at, archived_at, preview` (first 160 plain characters) `, size`. `counts` = `{ unread, total, archived }`
  (unread and total count the non-archived ones).
  Triage (2026-10-28): `POST /v1/chat/reports/readall { session, source? }` marks every unread, non-archived report read (`source` session / node narrows it) -> `{ changed, reports (<=50), counts }`;
  `POST /v1/chat/reports/snooze { session, report_id | report_ids[<=50], until }` hides a report until `until` (ms, within 31 days; null = unsnooze) -> `{ reports, counts }`. `meta` gains `snoozed_until`;
  a report snoozed to a later time counts neither in `unread` nor `total` (`counts.snoozed` appears when > 0); a poster's edit clears the snooze. SSE event `snoozed`.
  The phone: `Mark all read` button, swipe a card left = archive with an Undo toast, swipe right (or the reader's Snooze button) = 1 hour / tonight 20:00 / tomorrow 08:00, a `Snoozed (n)` fold.
- **Inbox badge and SSE**: `askCounts()` gains `reports` (unread, non-archived; the key is absent when there are none) and `badge` = blocking + open + unread
  reports; the same object travels in the `counts` event, `GET /v1/chat/asks/count` and every event below. The asks stream
  (`GET /v1/chat/asks/stream`) carries a new event `report { event: "posted" | "read" | "archived" | "deleted", report: meta, counts }`; un-archiving is an
  `archived` event whose `meta.archived_at` is null. Pages that do not know the event ignore it.
- **Push** (`notifier.report` in `hub/notify.js`): a report is addressed to the owner, so it notifies EVERY phone that has a push subscription, whatever its
  "all / only sessions I messaged" preference (like a blocking ask; the preference decides only "finished" and "needs you"). One report: title
  `<sender>: new report`, body the report title, then the first plain characters of it, clipped to 90, tag `report:<id>`, click opens `/chat#/reports/<id>`. Reports share the coalescing window
  and the 5-a-minute budget with the other pushes: several reports in one window become ONE digest titled `N new reports`, tag `mesh-digest`, click
  `/chat#/reports`; reports mixed with other kinds keep the usual digest wording (`2 sessions: 1 finished, 1 reports`, click `/chat`). A posting session counts as having told the
  phone itself, so its own "finished" push in the next 90 seconds is dropped. A dedupe hit pushes nothing.
- **Audit** (ids only, never the text): `report.post` (who `<node>/<session>` or the node, target the id, result the kind), `report.delete` (who `phone:<node>`).
- **MCP**: `report_post { title, body, kind?, format?, dedupe_key?, from_agent?, images? }` -> `{ report_id, existing }` (project and role come from the session like
  `ask_post`, `via` is `mcp`; a stale tab is refused like the other stateful tools). There is no list or read tool: a session cannot read reports back.
- **Editing** (`report_update`): `report_update { report_id, title?, body?, format? }` -> `{ report_id, changed, updated_at }` (hub route `POST /v1/reports/update`, session token like `POST /v1/reports`, at least one of the three). Only the poster edits: the report must come from a session (`source` `session`; a job or CLI report never), on the same node, and the caller is the same session or a session of the same non-empty project (the project the session registered with; a `project` sent in the edit body is ignored). Where several conversations share one display name, a report belongs to the conversation that posted it (stored as `from_conv`, never sent to the phone): a caller of the same name but another conversation cannot edit it. Anything that is not the caller's, and an unknown id, answers the same `404 not_found` "no such report" (no way to probe which ids exist). Title, body and format pass the same scrub (token / key redaction), caps (title 200 characters, body 256 KB) and format list as a post; images, kind, project and the dedupe key cannot be changed (the images stay as posted). A real change sets `updated_at` (also in the phone's report meta, `null` for a report never edited), clears `read_at` (the report is unread again, the Inbox badge counts it) and sorts the list by the later of the post time and `updated_at`. An edit sends NO push and is not a new report: it does not use the post limit but has its own, 30 edits per hour per sender and 120 per hour for the whole hub (`429 rate_limited`); an edit that changes nothing is `changed: false` and does nothing. The asks stream carries it as a `report` event with `event: "updated"`; audit `report.update` (ids and field names only). Scoped (DeepSeek) tokens cannot edit.
- **CLI** for jobs that are not Claude sessions (node-level, no session): `mesh report --title <t> [--kind morning|final|other] [--format auto|markdown|html]
  [--key <dedupe>] [--from <name>] [--project <p>] [--via <label>] [--image <png|jpg|webp>]... [<file>|-]`. The body is the file, `-` (stdin) or `--body <text>` (at most 1 MB read; the hub's
  cap is 256 KB). `--format auto` (default) = html for a `.html` / `.htm` file, else markdown. markdown is the default and the normal choice; use html
  only when the owner asks for a visual layout. `via` is `cli` unless `--via` is given. It prints
  `report <id>` (`report <id> (already posted)` on a repeat). `MESH_HUB_URL` / `hub_url` choose the hub as for `mesh send`. Exit 2 = usage, 1 = refused or unreachable.
- **Formats**: use markdown; html only when the owner asks for a visual layout (charts, styled tables). markdown goes through the phone's existing
  renderer (allowlist, no raw html, no external images). html is NEVER put into the page: the reader shows
  it only inside `<iframe sandbox="" referrerpolicy="no-referrer" title="Report">` with a `srcdoc` of `<meta http-equiv="Content-Security-Policy"
  content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">` followed by the body: no scripts, no same-origin, no popups, no network.
- **Images** (markdown reports): a report may carry up to 10 pictures for its markdown body, e.g. charts. The body refers to one as `![alt](img:<name>)`;
  `name` matches `[A-Za-z0-9][A-Za-z0-9._-]{0,59}` and is unique within the report (case-insensitively).
  - Wire: `images: [{ name, data }]` on `POST /v1/reports`, `data` = plain base64 (no `data:` prefix). MCP: `images: [{ path, name? }]` (local files, read and
    encoded by the tool; `name` defaults to the file name, cleaned to the allowed characters). CLI: `--image <file>` (repeatable, also `--image=<file>`).
  - Limits: PNG, JPEG or WebP only, decided by the bytes (never the file name or a claimed type; no GIF, no SVG); at most 10 images, 1.5 MB each, 6 MB in all
    (over = 400 `bad_images`); the hub keeps at most 256 MB of report images in all (over = 413 `images_full`, nothing stored). The request body limit of
    `POST /v1/reports` is 12 MB (base64 of 6 MB is 8 MB). The images count against the report's own 30-an-hour budget; a repeat that returns the first report
    stores nothing. A report with images has `images: [{ name, type, size }]` in its `meta` (the key is absent otherwise).
  - Storage: files under `<data dir>/report-images/<report_id>/<index>`, not in `reports.jsonl`; they go away with the report (delete, expiry, prune) and
    directories without a report are removed at start. The rsync replica and backups of the data dir carry them.
  - Route: `GET /v1/chat/reports/image?session=mobile&report_id=<id>&name=<name>` behind the phone chat token (`authChat`, like `/v1/blob`) -> the raw image
    with `content-type` from the bytes, `x-content-type-options: nosniff`, `cache-control: private, no-store`, `content-security-policy: default-src 'none'; sandbox`;
    bad name = 400 `bad_image_name`, unknown report or image = 404. The page CSP is unchanged (`img-src 'self' blob: data:`).
  - Phone: the reader fetches each image with the chat token and shows it from a `blob:` URL (full width; tap = full screen, tap again to close). While loading,
    or if the image is gone, the alt text shows instead. Only `img:<name>` of an image the report really carries becomes an `<img>`; `http(s):`, `data:` and
    every other URL in `![..](..)` stays literal text, nothing is loaded from the network. Chat and activity text never get images. html reports are unchanged.
- **Source tags**: the list rows say where a report came from (`source` session / node, `via`); the Reports tab has the chips All | Sessions | Jobs
  (Jobs = `source=node`).

### Reports UI (phone)

The Inbox page has two tabs on top: Asks and Reports (the unread count in brackets). The Inbox badge on the home list is blocking + open asks + unread reports. `#/reports` opens the Reports tab, `#/reports/<id>` opens that report (what a tapped report push does). The tab shows cards newest first: an unread dot (aria-label "unread") and a bold title for unread ones, the sender (a "job" tag when it came from a node-level post), the time and a two-line preview. Chips All | Sessions | Jobs filter by source. Archived reports sit behind an "Archived (n)" fold. Tapping a card opens the reader: a markdown report is rendered by the page's renderer; an html report appears only in a sandboxed iframe (see Formats). The reader marks the report read once drawn and has the buttons Back, Discuss (only for a report a session posted), Mark unread, Archive (Unarchive in the fold) and Delete (asks to confirm). Discuss opens that session's thread with `Re report "<title>": ` prefilled and the cursor at the end (a draft already in the composer is kept and a "Draft kept" toast says so); nothing is sent until Send. Node job reports have no Discuss button. A new report on the asks stream (`report` event) refreshes the list and the badge without a reload. An edited report shows "edited <time>" instead of its post age on the card and a small grey "edited <time>" line in the reader; an `updated` event re-reads an open report (and it is marked read again once drawn). The empty state reads "No reports yet. Morning and final reports from your sessions stack up here."

## Standing approvals

One passkey-confirmed action on the phone lets agents treat `merge` and/or `deploy` of ONE project as approved by the owner for a
limited time, so they stop asking the same question again and again. Agents only read it; nothing an agent can call creates,
extends or edits a record. The existing ask path is untouched: an agent can always still ask.

### How the owner creates one on the phone

Inbox (`#/asks`), "Standing approvals" block: `New standing approval`, pick the project (known projects of the asks, or type one),
the scopes (`merge`, `deploy`), the duration (1 h, 4 h, 12 h default, 24 h, 72 h), then `Approve`. That is a fresh passkey
assertion (the page does the step-up if the last one is older than 5 minutes). Each live record shows project, scopes and the time
left, with `Revoke` (two taps). Revoking needs the passkey session only and takes effect for the very next check.

### Record (`standing.jsonl` in the data dir, append-only, replayed at start)

`{ id: 'sa_<ts36><6 hex>', project, scope: ['merge'|'deploy'...], created_at, expires_at, revoked_at?, created_by: 'phone', created_by_node }`

- Expiry is mandatory, on the hub clock: `hours` default 12, above 0, at most 72 (`expires_at = created_at + hours`). A doctored
  log is clamped to `created_at + 72 h` on replay. Live = not revoked and `expires_at > now`, evaluated at every read.
- Project: an absolute path (`/...` or `C:/...`) without `.` or `..` segments that is not a file system root, at most 300 characters (a
  check with a longer project is 400 `project too long`, never cut). A record for project R covers an asking project P
  iff, with `\` turned into `/` (and lower-cased only when R starts with a drive letter), P equals R or P starts with `R/` (worktrees below the repo). `/a/bc` is not covered by
  `/a/b`; a record for a subfolder never covers its parent; there is no wildcard. A record is matched by project path only and applies
  to any machine whose agent reports that same path.
- Caps: 10 live records per project, 50 live in total (409 `too_many_standing`). A new record never extends another one. Ended
  records stay in the phone's list for 24 h and on disk for 7 days.

### Phone routes (passkey origin only)

| Route | Needs | Result |
|---|---|---|
| `GET /v1/standing/list` | passkey session | `{ records: [live + ended < 24 h, newest first, each with status live/expired/revoked and remaining_s], projects, scopes, limits: { default_hours: 12, max_hours: 72 } }` |
| `POST /v1/standing/create { project, scope: [..], hours? }` | **fresh** passkey assertion (403 `fresh_assertion_required` otherwise) | `{ ok, record }`; 400 `bad_project` / `bad_scope` / `bad_hours`, 409 `too_many_standing` |
| `POST /v1/standing/revoke { id }` | passkey session (no fresh: it only reduces authority) | `{ ok, record }`; idempotent for a revoked record, 404 unknown, 409 `already_ended` for an expired one |

The tailnet listener has no phone routes, so there is no way to create (or list or revoke) from a session or a node token.

### Agent route (tailnet listener, the session token like every ask route)

`GET /v1/standing/check?session=&project=[&scope=merge|deploy][&sha=][&consume=1]` -> `{ ok, approved, scope, project, record, records, signed?, signed_approved?, rule }`.
`approved` is true iff at least one live record covers the project (and the scope, when given), or (when `scope` and `sha` are given) a verified unused signed `deploy`/`merge` ask matches that project and `sha` (`config` and `worker` signed asks are never matched; `scope=worker` with `sha` returns `400 bad_scope`); `record` is the longest-lived one,
`records` all matching ones, each marked `standing: true` with `remaining_s` and the rule text. At most 60 checks a minute per
session (429 `rate_limited`). The MCP tool is `approval_check {scope?, sha?, consume?}`: read-only, the project is always the MCP's own project, the
result is marked `standing: true` and carries a note.

### Safety rules (what the tests pin)

- Scope: merge/deploy of the named project only. Credentials, destructive data operations and security settings always need a fresh
  ask; rollback rules are unchanged (agents still back up and roll back). The tool description and the MCP instructions say so.
- A revoked or expired record is `approved: false`: ask normally. Agents cite the record id in their report.
- Create needs a fresh passkey assertion and is not reachable from any agent or tailnet route. Revoke and list need the passkey session.
- Audit (`audit.jsonl`): `standing.create` (who `phone:<node>`, target the record id, result `project|scope|expires_at`; refusals have the
  error code as result), `standing.revoke`, `standing.expire` (who `hub`, once per record, from the sweep or the next phone/agent call),
  `standing.use` (who `<node>/<session>`, target the record id, result `<scope> <project> by <node>/<session>`) for an approved check,
  `standing.check` (result `none ...`) for a check without a covering record.
- Residual, accepted: the project string of a check is declared by the agent's MCP (as for asks), so a compromised agent on a node
  that already holds the node token could name another project of that node. The record never covers more than merge/deploy, and the
  check is audited with the caller's identity.
- Rollback: redeploy the previous version (old code ignores `standing.jsonl`), or stop the hub and move the file away. A live record can
  be revoked on the phone at any time.

### Tests

`test/standing.test.js` (store), `test/standing-hub.test.js` (routes, fresh rule, audit, restart, rate limit),
`test/mcp-standing.test.js` (the MCP tool through the real server).

## Phase 3 (planned, not built)

Phone-to-session control. The passkey login and the Cloudflare ingress it needed were pulled forward into
phase 2 (see "Remote access" above); what remains is the part that lets the phone *do* things, which must not
be enabled on the public ingress until it is reviewed on top of that login.

### Phone-to-session control (gated behind the passkey)

- **Start and stop sessions** (built, see "Start and stop sessions from the phone" above): a supervisor on the
  machine that spawns `claude` in a chosen project and stops it again. This is the only part that needs a
  daemon with real privileges, so it is separate from the hub, authenticated by the same passkey
  session, and logs every action.
- Every control action requires a fresh passkey assertion (user verification) or a very short-lived
  elevated session, is limited to an explicit allowlist of projects, and is shown in the
  feed. (Start / stop use `roots`, default any directory; see above.) The public listener's route allowlist (hub/meshd.js `onRemoteRequest`) is the place where these
  routes would have to be added explicitly.

## Duplicate names on the phone (identity B2/B3, app 2026-10-24-3)

When two live tabs share a display name the list shows them as `Name ·1` and `Name ·2` (the hub's `peer` and `label_k`); a thread follows its
conversation across a resume. Sending to a name with several live sessions goes to the newest registered one (the result lists the others as
`also_live`); `node/@<conversation_id>` addresses one exactly. The picker with the candidates (folder and start time) only opens when a hub
still answers 409 `ambiguous`; a choice is sent to `node/@<conversation_id>`. Names nobody shares look exactly as before. Reload the PWA once
to pick up the new version.

## DeepSeek balance line (app 2026-10-24-6)

The session list shows one line above the machines area: `DeepSeek ¥12.34 · 14:05` (CNY balance and the time it was read). It turns amber
below ¥5, red with `⚠ 低於 ¥2` below ¥2 (the point where a DeepSeek-backed helper should fall back to another model), red `⚠ 不可用` when DeepSeek says the account
cannot be used, grey with `stale` when the reading is older than 90 minutes, and keeps the last good value with `refresh failing` when the
last attempt failed. It is hidden until some machine has ever reported. Live update: the home poll (every ~10 s).

How it gets there: the key never leaves the machine that holds it (`~/.secrets/deepseek-api.txt`, or `~/.deepseek-api-key` if it is absent). That machine's `mesh-agentd` calls
`GET https://api.deepseek.com/user/balance` itself, every 30 minutes, within about 30 s after each DeepSeek run (it watches
`~/.claude/logs/ds-runs.log`, written by `ds-claude.sh`) and on `mesh balance refresh`, and reports only
`{provider, currency, total_balance, granted/topped_up, available, as_of, code}` to the hub (`POST /v1/agentd/balance`, agentd session token,
2 KB, one report per 5 s per machine). The hub keeps the last value in `<data dir>/balance.json`; the phone reads `GET /v1/agentd/balance`.
`mesh balance` on that machine prints the last reading; `mesh balance refresh` collects now and waits up to 45 s (exit 1 on timeout, a failed reading or no reporter). A Mac does the same by running `mesh-agentd` with its own `~/.secrets/deepseek-api.txt` (same fallback);
a machine without the key file reports nothing (`MESH_BALANCE=1` forces the reporter on; `DEEPSEEK_KEY_FILE` overrides the key path). Reload the PWA once to pick up the new version.


## Tasks panel (task 8)

In a session's chat (`/chat`) a collapsible **Tasks** panel shows the agent's own task list first (open items with a status mark; a `done` or
`cancelled` item is gone, only the `step n/N` header counts it), then up to 8 other **active** lists of the same project on the same machine ("divisions"), most recently touched
first. A list whose session is idle or ended is not shown. An active list with open items that nobody touched for 10 minutes is amber
(`stale`). The panel is read-only; it reads `GET /v1/chat/tasks?session=mobile&peer=<node>/<session>` (passkey origin, same chat token as
the rest of the chat; 401 without it). All task text is escaped. The data model and routes are in `docs/DESIGN.md` (Task lists).
The panel sits in the bottom dock together with the agent tree (see "Bottom dock" above): collapsed to a summary line unless the owner
expands it, and one line per task row (a tap wraps that row).

## Jump to latest, wizard scroll, Frequent directories (phone-ux-1)

- **Jump to latest** (`#jump`, in `hub/chat.js`). A round "down" button, fixed at the bottom right just above the bottom edge of the scrolling view, so above
  the composer and above any docked panel (the running-agents tree) and the safe area. It shows only in a session thread and in an agent's feed, only
  while the view is scrolled away from the bottom (the same 80 px test as the auto-scroll), and also when a thread opens already scrolled up. A badge counts
  the messages (activity events in an agent feed) that arrived since the user scrolled away (not the phone's own messages), `99+` above 99, and clears
  when the bottom is reached. A tap scrolls the latest message element into view and clears the count. A feed never moves while the user reads
  history: new items are only counted. The button is hidden on every other screen and when the route changes.
- **Large picture.** A tap on a picture in a message shows it over the whole screen; a tap or Back closes it and stays in the thread.
- **New since the last visit.** The page keeps, per thread on this phone, the last activity it showed when the thread was left or the page hidden. The next
  visit draws a "new since your last visit" line before the first newer row, and opens at that line when more than one screen follows it.
- **The thread stays put.** A thread at its end stays there when a picture gets its size or the keyboard opens (window or visual viewport resize). "Load older"
  keeps the line on screen. A live event keeps the sideways scroll of tables and code blocks; while text in the feed is selected the redraw waits, like for typing.
- **New session wizard.** Every step change (machine list -> a machine's folders -> a deeper / parent folder -> the form, and Back) starts the page at
  the top; a redraw of the same step (the 10 s refresh, a typed letter, the first folder listing arriving, the same folder listed again, a refused
  folder) keeps the scroll position.
- **Frequent directories.** The directory step shows a "Frequent" group of the 3 directories most used on that machine (each with its session count; a
  directory with a preset shows the preset's label), above the presets and the folder browser, which still list everything. A tap opens the form for
  that directory (a preset keeps its settings). Ties go to the most recently used; no group without history. The count is the number of **successful
  session starts** per machine and directory, kept by the hub (`hub/dirusage.js`) in `<data dir>/dir-usage.json` (0600); it is returned with the
  agentd dirs list (`GET /v1/agentd/dirs` -> `frequent: [{ dir, count }]`). Tests: `test/mobile-jump-bottom-ui.test.js`,
  `test/mobile-new-scroll-ui.test.js`, `test/mobile-frequent-ui.test.js`, `test/phone-dir-usage.test.js`.

## Per-session mute, "Needs attention" (phone-ux-2a)

- **Thread header.** One row: back, the title, the bell, the model button (when the session has one), "Stop this turn" (while it runs),
  `...` (`#more`) and the connection state. `...` opens a second row with the notify scope, Mute, Changes and Export; a tap on one of them
  or another screen closes it. While a turn
  runs, the model button is behind `...` as well. A muted session shows `Muted` in place of `...`. Under the title, a usage limit reads `limit until HH:MM`
  (on a narrow phone it wraps to a second line) and an offline peer `offline, queued` (messages to it are delivered later).
- **Mute** (`#mute`, behind `...` in a thread header). Shown only in a session's thread while push is on; text
  `Mute` / `Muted` (class `on` when the session is in the hub's `muted`). A tap toggles at once, posts
  `POST /v1/chat/push/mute { session, peer, on }` and takes the returned `muted`; a refusal (400 `too_many_muted` / `bad_peer`, or no
  answer) reverts the tap and toasts the hub's message (else `Mute setting: failed`). The hub's `muted` list is read with
  `GET /v1/chat/push/prefs` (`loadScope`); a muted session gets no push except a blocking ask. Its home row carries a small slash-bell.
- **Needs attention** (home list only, above Pinned; never on `#/older` or in the Inbox). Only live sessions (online, or a running
  session started from the phone): an ended one is under Older sessions, and its open asks stay in the Inbox. A session is in the group when it has an open ask
  (an `asks.list` entry `kind: 'ask'`, `status: 'open'`, not in `asks.gone`, whose sender is the session's key/address), waits on a question
  that is not a dialog (`status: 'waiting'`, online, `waiting_for` not starting with `dialog`), or has `tasks_blocked > 0` from
  `GET /v1/chat/sessions`. Rows keep `row()`'s markup plus warning chips (`N ask` / `N asks`, `needs you`, `N blocked`) and their pin; they
  are not repeated under Pinned / Online / Older (`Online (n)` counts what remains). Order: a blocking ask, other asks, waiting, blocked
  tasks; ties by the latest message. The group is omitted when empty. The home refresh reads `asks.list` when the page has none or the last
  read is older than 15 s (a healthy ask stream keeps it current instead), and the home signature includes the open asks so the group
  appears without a tap. Tests: `test/mobile-mute-ui.test.js`, `test/mobile-attention-ui.test.js`.

## Quick replies

- Three chips above the composer of a thread, "Proceed", "Perm given" and "Mesh report when done": one tap sends that text to the
  open session, except "Perm given", which only fills the composer (it grants authority: Send is a second tap). While the composer holds a
  draft or an attachment the chips are dimmed and do nothing, so a tap never overwrites one; the row keeps its place, so the
  composer does not change height while you type.

## Display names (the thread's "..." menu)

- "Name" in a thread gives the session a display name: `POST /v1/chat/alias { session, peer, name }` (passkey session and CSRF;
  at most 40 characters after control and format characters are dropped, an empty name clears it). The hub keeps it with the
  conversation id in `conversations.json`; `GET /v1/peers` returns it as `display_name`. Errors: 400 `bad_peer` / `bad_name`,
  404 `unknown_peer`, 409 `no_conversation`.
- The home list, the thread header and search show the display name, with the address name in the grey line. Addresses do not
  change. Question cards, reports and notification titles keep the address name.

## Read-only repo view, Files, @ autocomplete and Search (phone-ux-2c)

- **Changes** (`#repobtn`, behind `...` in a thread header). Shown only on the passkey origin and only when the peer record carries a
  node and a `cwd` (the folder the session registered with). `GET /v1/agentd/repo?node=&dir=` lists the changed files (status letter
  `M`/`A`/`D`/`R`/`U`/`Q`, `+add`/`-del`; `binary` or `hidden` instead of numbers for a binary or sensitive name), a tap on a row opens
  `GET /v1/agentd/repo/diff?node=&dir=&path=` with added/deleted/hunk/meta colours and notices for binary, sensitive, empty and truncated
  diffs. Refresh reloads, Retry follows an error. The hub accepts only a `dir` that a session of that node reported (`403 unknown_dir`);
  the agentd checks it against its roots and confines every `path` to it (`lib/repoview.js`: `..`, a drive, a backslash, `.git` and a link
  that leads out are refused, and git runs read-only subcommands only).
- **Files** (`data-repofiles` on the Changes head) opens the folder listing at the session root; the breadcrumbs link each ancestor and
  Back walks file -> its folder -> each parent -> the thread. `GET /v1/agentd/fs` lists directories first (case-insensitive by name), never
  `.git`, leaves out a link that leads out and shows a sensitive name greyed as `hidden` (not tappable). A file opens
  `GET /v1/agentd/file` as numbered lines, escaped, at most 5000 lines and 200 KB (a notice says so).
- **@ autocomplete** (`#atstrip`, above the composer). A fragment like `@src/a` at the caret, in a thread that has a cwd, lists that folder
  through the same `GET /v1/agentd/fs` (120 ms debounce, cached 30 s): directories first, names that start with the fragment
  (case-insensitive), at most 8. A tap completes `@path/` for a directory (and lists that folder) or `@path ` for a file. An `a@b` without
  whitespace before the `@`, a fragment starting with `/` and one with `..` show nothing and make no request.
- **Search** (home list only, above the balance line: a `Search` row opens `#/search`). Typing runs one
  `GET /v1/chat/search?session=&q=` after a 300 ms debounce (the query is trimmed; under 2 characters nothing is sent and the screen says
  so, over 100 is refused with `400 bad_query`). The answer has four groups: `Sessions` (a row opens the thread), `Messages` (this phone's own log; a row opens the thread),
  `Session text` (`activity`: the user and assistant text of the session feeds, newest first, at most 20; a row opens the thread; the
  hub reads for at most 200 ms and then sets `activity_partial`, shown as `search stopped early`) and
  `Reports` (a row opens the report reader); reports of every sender, archived ones too. Every title and snippet is escaped. Tests:
  `test/e2e/08-repo-search.test.js` (E2E-12..15), `test/mobile-changes-ui.test.js`, `test/mobile-files-ui.test.js`,
  `test/mobile-atcomplete-ui.test.js`, `test/mobile-search-ui.test.js`.

## Config approval (passkey-signed config changes)

A Claude session proposes a patch to its own config (`CLAUDE.md`, hooks, settings, ...); the owner signs it on the phone with the passkey; a
local non-LLM broker verifies the signature offline against a locally pinned key and applies it. The hub (`hub/configapproval.js`) is
only a relay and can never forge an approval: the broker trusts the pinned key, not the hub.

- Agent side (tailnet listener, session token like the ask routes): `POST /v1/config/propose { session, meta, patch }` and
  `GET /v1/config/status?session=&id=`. A body with `auto_after_s` (any value) or a `risk` other than `"high"` is `400 bad_auto`: a config
  change is never auto-approved. Malformed `meta` / `patch` is `400 bad_proposal`; `created_at` must be within 600 s of the hub clock; the same
  id with the same content is idempotent, with different content `409 conflict`; at most 10 pending per node (`409 too_many_pending`) and 10
  proposals a minute per session (`429`). Only the proposing node can read the status (`404` otherwise); the assertion is returned only
  once approved. Each proposal sends a push ("Config change waiting for your approval", link `/chat/config?id=<id>`) and an audit row.
- Phone side (public passkey listener, passkey session, not `fresh`: the per-approval assertion is the freshness): `GET /v1/config/pending`,
  `GET /v1/config/get?id=`, `POST /v1/config/approve { id, response }`, `POST /v1/config/reject { id }`, and the pages `/chat/config`,
  `/chat/config.js`, `/chat/config.css` (CSP `script-src 'self'`, no inline script). Without a session `/chat/config` redirects to
  `/chat/login?next=<path>`; the login script follows `next` only when it starts with `/chat/`.
- What is signed: `challenge = base64url(sha256("MESH-CONFIG-APPROVAL-V1\0" || u64be(len(patch)) || patch || u64be(len(canonical_meta)) || canonical_meta))`,
  canonical meta = the 8-key meta as sorted-key compact JSON with every char outside 0x20..0x7e as `\uXXXX`. The hub recomputes it (the
  phone page recomputes it too and refuses to sign on a mismatch) and verifies the assertion with `remote.verifyChallenge` (same
  `verifyAssertion` as the login, including the sign counter). Tier 1 proposals live 600 s, tier 2 (anything that changes what runs) 120 s.
  A refused signature is `401 approval_refused`, the proposal stays pending, audit `config.approve_refused`.
- The phone page shows the fingerprint of every registered passkey ("Signing key") to compare with the key the broker pinned.
- State: `config-proposals.json` in the data dir (0600, atomic rewrite); finished proposals are dropped 7 days after they ended.
  Tests: `test/config-approval.test.js`.

## Signed asks (passkey-signed ask cards)

An ask posted to `/v1/asks` with `signed: { scope, target, details?, approve?, reject? }` (`hub/signedask.js`) requires a
WebAuthn passkey assertion on the phone when the owner taps the `approve` option (`approve` defaults to index `0`; `reject`
is an optional other option index; a signed ask with only one option gets a second one, `Reject`, from the hub and `reject: 1`,
so the owner can always refuse it). Signed asks are always `risk: "high"` (the hub refuses `risk: "low"`, `auto_after_s`,
`recommended`, `why`, and `decide` on answer), and the hub adds `nonce` and `challenge` (`MESH-SIGNED-ASK-V1` length-prefixed
SHA-256 over `ask_id`, `scope`, `project`, `sha`, `branch`, `details`, `nonce` for `deploy`/`merge`/`worker`; the proposal's
config digest for `config`). When verified, the ask records `signed_verified: true` and audits `ask.sign`.

- **Scopes** (`SCOPES` in `hub/signedask.js`):
  - `config`: `target` is the config proposal id (`cfg_...`). Created by the hub for `config_propose`; `ask_post` from a session refuses it. Never matched by `approval_check`.
  - `deploy`: `target` is `{ project, sha }` (`project` absolute path, `sha` 40- or 64-hex full commit id). Matched by `approval_check` (single use with `consume`).
  - `merge`: `target` is `{ project, sha, branch }` (`branch` matching `[A-Za-z0-9._/-]{1,100}`). Matched by `approval_check` (single use with `consume`).
  - `worker`: `target` is `{ project, sha }` (`project` = the profile's root path, `sha` = 64-hex SHA-256 of the fixed local profile; `details` required). **Posted by `mesh-agentd` only** (`ask_post` from an agent refuses scope `worker`), and **never matched by `approval_check`** (`matchSigned` ignores it and `GET /v1/standing/check` with `scope=worker` and `sha` returns `400 bad_scope`).
- **Worker profile approval (`lib/worker-approval.js`)**: when `~/.agent-mesh/agentd.json` exists and has no `worker_profiles`, no
  `worker_profiles_declined_at`, and no `worker_profiles_enabled_at`, `mesh-agentd` posts one passkey-signed ask
  (`"Enable mesh worker on <node>?"`, options `["Approve", "Not on this machine"]`, `dedupe_key: "worker-profile-<node>"`,
  `blocking: false`) with `scope: "worker"` and `target: { project: root, sha }` (where `root` is the first absolute entry of
  `roots` in `agentd.json` passing hub path rules, else `~/Claude`, and `sha` is the SHA-256 of the canonical JSON of the fixed
  local `review` profile). On verified approval (`signed_verified === true`, `answer_index === approve`, and `target` matching
  the local template digest and root), `mesh-agentd` backs up `agentd.json` to `agentd.json.bak-<timestamp>`, writes the fixed
  `review` profile (`permission_mode: "plan"`, `allowed_tools: ["Read", "Grep", "Glob"]`, `model: "sonnet"`, `root`) into
  `agentd.json`, and sets `worker_profiles_enabled_at`. Choosing `Not on this machine` backs up `agentd.json` and sets
  `worker_profiles_declined_at` (never asked again). An unanswered or expired ask is re-posted at most once per 24 h, 3 times
  in total (state in `~/.agent-mesh/agentd/worker-approval.json`). Only the owner can create a profile: by editing
  `agentd.json` on the machine, or by approving the fixed `review` template with a passkey on the phone. The profile content
  only ever comes from the local template: the phone answer, the hub, and peers cannot supply or change any profile field, and
  profiles beyond `review` (anything wider) are still written by hand only.
  Tests: `test/signed-worker-scope.test.js`, `test/worker-approval.test.js`, `test/signed-ask-hub.test.js`.

## Diagrams (mermaid)

A closed ` ```mermaid ` block in a chat message, an agent's feed or a markdown report is drawn as a picture (`hub/diagram.js`, the
`mmd*` functions in `hub/chat.js`). Asks do not use the markdown renderer, so they show no diagrams.

Some sources do not draw by themselves: they stay code with a "Draw diagram" button (see "A diagram must not lock the thread").

Agent text is untrusted and the page holds the owner's passkey session, so:

- Mermaid never runs in the page. It runs in one hidden `<iframe sandbox="allow-scripts">` (an opaque origin: no cookie, storage
  or parent DOM), created when the first diagram comes near the viewport. `GET /chat/diagram` has its own CSP:
  `default-src 'none'`, scripts only the two exact file URLs, inline styles, `connect-src 'none'`, `frame-ancestors 'self'`,
  `sandbox allow-scripts`. The only change of a page CSP is on `GET /chat`: `frame-src about: <origin>/chat/diagram`, with the
  hub's configured origin. Not `'self'`: a link in an HTML report must not be able to load another hub path.
- Page and frame talk with `postMessage`; each checks who sent it (`event.source`, and the frame also the origin).
- The SVG never enters the page as markup: it is the source of an `<img>` (a `data:` URL), where it runs no script and loads nothing.
- `securityLevel: 'strict'`, no HTML labels; `%%{init}%%` in a diagram cannot change these.
- Limits: 20,000 characters of source, 30 diagrams per view, one at a time, 10 s each (then the frame is replaced). A diagram
  that cannot be drawn stays code with the line "Diagram could not be drawn".

The library is vendored: `hub/vendor/mermaid-13.0.0.min.js` (the file from the npm package, MIT, licence and sha256 beside it),
served only on the passkey listener, gzip, `immutable`. To update it, add the new version under a new file name and change
`MERMAID_FILE`. These three routes need no login: they carry no data.

### A diagram must not lock the thread

The sandboxed frame can run on the page's own thread (it does in headless Chromium and WebKit). A source that keeps Mermaid in
a synchronous loop, or a picture that is slow to paint, then freezes the page, and the 10 s limit acts only when the frame
yields. No list of bad sources is complete, so the general guard is a mark:

- Only flowchart/graph, sequence, state, ER, class, gantt, pie and xychart draw by themselves, only up to 4,000 characters
  and 150 lines, and only when in view. The page reads the type after front matter, comments and init directives; the frame
  checks it again with Mermaid's own detection. Every other source shows "Draw diagram".
- Before a draw starts (also a tapped one) the page writes a mark (a hash of the source, the last 50) to `localStorage`.
  A marked source does not draw by itself again: it shows "Draw diagram".
- Animation frames are watched from the moment the picture is on the page, in view or not. The mark is removed only after the
  picture was then in view (90% of it, or half the screen) for 2 s, with no frame gap above 500 ms since it was put on the
  page. A picture not in view for 30 s is no longer watched and keeps the mark. A draw that ends in an error removes it at
  once. It stays after a stall (also one that ended),
  a draw longer than 2 s, a reload, a closed page, or a picture never scrolled to. Time the page is hidden does not count.
  So a diagram that stalls the page costs one stalled open. A diagram left too early also waits for a tap next time, and so
  does every diagram without storage.
- The frame limits what the picture is painted with, read as computed values: `stroke-width` above 20 becomes 20, a
  `stroke-dasharray` with a value below 1 is removed, `filter` and `text-shadow` are removed. Tiny dashes on a very wide
  stroke stopped both engines for many seconds.
- Block diagrams (`block`, `block-beta`) are never drawn, also not on tap: a large column span stops the page for minutes.

A picture in a message is at most 70% of the screen high; a tap shows all of it.

Tests: `test/mermaid-unit.test.js`, `test/mermaid-browser.test.js` (Chromium and WebKit).
