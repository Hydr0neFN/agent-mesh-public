# agent-mesh — design notes

Status: spec draft, 2026-10-21. No code yet.

## Goal
Let Claude Code sessions on different machines, one person's or several people's, message each
other without a human copy-pasting prompts and results. Use cases: a PC session asks a Mac
session to run a Mac-only test; remote tech support for someone else's session.

## What Claude Code already does (do not rebuild)
- `SendMessage` / `ListAgents` reach the user's own sessions on other machines when both sides
  run Remote Control under the same claude.ai login. Messages travel through Anthropic servers.
  https://code.claude.com/docs/en/cross-session-messaging
- Gap this project fills: (1) sessions of other people (family, collaborators), (2) a transport
  that does not depend on Anthropic servers, (3) file payloads.

## Phase 1 — Tailscale only
- `meshd` per machine: Node 22+, HTTP bound to the 100.x tailnet IP only.
- Caller identity: LocalAPI `/localapi/v0/whois?addr=<ip:port>` over the tailscaled socket
  (Windows `\.\pipe\ProtectedPrefix\Administrators\Tailscale\tailscaled`, Linux
  `/var/run/tailscale/tailscaled.sock`, macOS GUI app: TBD — fall back to the `tailscale whois
  --json` CLI at `/Applications/Tailscale.app/Contents/MacOS/Tailscale`).
- Per-peer allowlist + trust level: `read-only` | `ask-human` (default) | `auto`.
- <!-- decided 2026-10-21 --> Trust is set per SENDER node in the hub config and stamped on its
  messages by the hub. Not receiver-decided: receivers (e.g. parents) cannot be expected to
  manage agent permissions. The sender cannot self-declare it; only the hub operator sets it.
  Phase 2 must keep this: trust is granted at pairing time by the helper side.
- Store-and-forward on both ends: sender outbox + receiver inbox (SQLite or JSONL), acks,
  retry; a sleeping laptop is a queueing case.
- Payload: text + small files (size cap). Headless `claude -p` jobs: deferred, separate opt-in.
- Session side: stdio MCP server with `mesh_send`, `mesh_reply`, `mesh_read`, `mesh_peers` (send/reply listed by default; `MESH_SEND_TOOLS=0` hides them).
- Addressing: the session part of `<node>/<session>` is exact first, then case-insensitive; ambiguous case-folds are a 409, an unknown name a 404 with up to 5 live names of that node as a hint.
- Phone notifications (decided 2026-10-22): push only when a session needs the owner or has finished, never for
  mid-work messages. A session -> phone message is silent unless sent with `notify: true` (`mesh_send` /
  `mesh_reply`). `hub/notify.js` is the home of the policy (busy time, per-session gaps, per-phone scope `all` /
  `mine`) and of the coalescer (one notification per phone per 10 s window, at most 5 a minute); `hub/meshd.js`
  only feeds it status changes and messages. Details in `docs/MOBILE.md`, "Push notifications".
- Push into a running session — decided 2026-10-21: **Channels**.
  Node works (no Bun needed); the HTTP->notification path is smoke-tested. It is a local MCP subprocess. Bonus: `claude/channel/permission` relays tool approval
  prompts, so a helper can approve/deny a parent's tool call remotely (only for peers with
  trust `auto`/helper role). Interactive-only while in preview. Alternatives kept as fallbacks:
  a. Channels (`claude/channel` capability, `notifications/claude/channel`) — documented,
     research preview, needs `--dangerously-load-development-channels server:<name>` until
     allowlisted. Windows support not stated.
  b. Native inbox socket: a SessionStart hook hands `CLAUDE_CODE_MESSAGING_SOCKET` +
     `CLAUDE_CODE_MESSAGING_TOKEN` to meshd, which posts as an own-child. Only the auth line
     is documented; the message line format is internal and may change per release.
  c. Fallback: `Monitor` on a `mesh tail` command (max 30 min per watch).
- Incoming content is untrusted prompt data. Default `ask-human`; never auto-approve tools.

## Always-on hub on the Pis
- A Pi (hub-1 or hub-2) runs meshd as a tailnet mailbox, so a message to a sleeping laptop
  waits on the Pi, not on the sender. Laptops/PCs talk to the hub; peer-to-peer optional.
- Same Pi hosts **mesh pages**: a self-hosted replacement for claude.ai Artifacts, which belong
  to the publishing account. Agents publish HTML via `mesh_publish`; served on a `*.example.net`
  hostname through the existing Cloudflare tunnel.
- <!-- decided 2026-10-21 --> Access: only the operator's allowlisted nodes can publish/update (through
  the hub, tailnet + whois). Viewing is public by unguessable link on the operator's domain; anyone
  holding the link can open it. No viewer login.
- <!-- decided 2026-10-21 --> Host: hub-1 primary; hub-2 is a cold standby with data replicated from
  hub-1. The primary may be off for long periods, so failover to the standby must be a scripted,
  tested step (pages hostname -> standby tunnel ingress, clients try a hub URL list hub-1 -> hub-2).

## Delivery into the session — decided 2026-10-21 (design review)
- Replaces Channels as the primary path (Channels need a flag + warning on every launch).
- Plain user-scope MCP server per session. Its env carries the session's own
  `CLAUDE_CODE_MESSAGING_SOCKET` and `CLAUDE_CODE_SESSION_ID` (verified: identical to what the
  session itself sees). The default path is the direct pipe write (see "Inline delivery" below):
  the whole message lands on `uds:<socket>` and the native inbox wakes the idle session. The
  **optional Haiku postman** (off unless `MESH_HAIKU_FALLBACK=1`) is the fallback: a one-shot
  `claude -p --model haiku` (no MCP, no hooks, only SendMessage) that sends a one-line pointer to
  `uds:<socket>`; the session then reads the body with `mesh_read` (hub only serves it to that
  registered session) and answers with `mesh_reply`.
- Delivery receipt: hub marks delivered on `mesh_read`, or in inline mode when the pipe write
  succeeded after a `peek`; re-dispatch if unread after a few minutes; sender's receipt names the
  receiving session id.
- Receiver needs `crossSessionInbound: "accept"` (installer sets it). Channels stay as fallback.
- <!-- decided 2026-10-23 (identity phase A) --> On Windows the session's inbox
  is a named pipe (`\\.\pipe\LOCAL\cc-msg-...`) and the postman model doubles the backslashes of
  a `uds:\\.\pipe\...` address ("not a local socket address"); this replaces the 2026-10-22
  name-only rule (the uds fallback was dropped then). The pipe is therefore written with
  every backslash as `/`: `uds://./pipe/LOCAL/cc-msg-...` (`udsAddress` in lib/postman.js), which
  Claude Code resolves to the same session (verified 2026-10-23). Every non-empty socket, pipe or
  Unix path, is tried first as `uds:`; the session name from `claude agents --json` (re-resolved
  per notify, only if exactly one live session has it) is the fallback when SendMessage reports a
  failure. No socket and no unique name -> no delivery runs, the message stays queued (it counts as
  a failed run, see the retry cap below) and is listed in the session's next mesh tool result. A
  pipe is recognised by its form, not by the platform, so the acceptance fakes (plain file paths)
  keep the `uds:` form on every OS.
- <!-- decided 2026-10-23 --> Diagnosability. The hub keeps `last_run` = `{ at, outcome: ok | failed | no_address }`
  on a message (set by `/v1/pointers/ack`, shown in the receipt; counting is unchanged), and the MCP server
  appends every postman verdict to `<meshHome>/postman.log` (ISO time, session name, text; append-only, above
  256 KiB renamed to `postman.log.1`, never rewritten, because several sessions share it), because Claude Code does not keep MCP stderr. A non-ASCII display name such as
  "📱 Mesh6" (bg jobs) no longer matters: the socket is tried first, the name is only the fallback.
- <!-- decided 2026-10-22 --> Postman success = the `SendMessage` tool_result JSON in the
  stream-json output has `"success": true` (and the call went to the address asked for). Exit
  code 0, missing stream-json or free text never count. Only a scripted `MESH_CLAUDE_BIN=*.js`
  stand-in (the test hook of test/acceptance/INTERFACE.md, which prints no stream-json) is judged by
  its exit code.
- <!-- decided 2026-10-22 --> Retry cap: a failed postman run counts like a successful one. 1 run
  + 3 retries (backoff 30 s, 60 s, 120 s), then `undelivered`; "no usable address" counts as a run.
- <!-- decided 2026-10-23 --> Back-stop for `undelivered`: when the target session registers, sends an activity heartbeat or
  starts a postman poll again, its unexpired `undelivered` messages go back to `queued` (fresh run slate, `last_run` kept,
  the sender is not told twice, audit `msg.reoffer`): once per event, at least 30 s apart, at most 3 times per message;
  not while the recipient is out of usage.
- <!-- decided 2026-10-22 --> Names. A live session never loses its name: a newcomer cannot take a
  name whose holder is live, nor one whose holder only vanished (network blip). A derived (project
  directory) name goes only to the same logical session: a register that carries the holder's
  session id as `previous_session_id`, which the MCP server knows from
  `$MESH_HOME/sessions/<name>.json` (written and refreshed by the holder; the record of a dead
  process, or of one that stopped refreshing it, makes the next session in that project its
  successor; a live one makes it a sibling that stays on its fallback name
  `<name>-<8 chars of session id>`). An explicit MESH_SESSION name is free once its holder closed
  cleanly (S1.10) or was silent for 30 s. When a successor takes the name over, what was addressed
  to its own fallback name or to the predecessor's other names moves along (hub `/v1/merge`, or the
  takeover itself), so no message is stranded on a name nobody holds.
- <!-- decided 2026-10-23 (identity phase A2) --> Names: a resumed tab takes the name
  from a LIVE holder (newest tab wins). Proof, from local files only (a display name or a cwd alone
  is not proof): our claude process started strictly later than the recorded holder's
  (`claude_started_at` in the lineage record; the old tab never takes the name back, so no
  ping-pong), AND one of the first record `uuid`s of our transcript
  (`<claude config dir>/projects/<cwd slug>/<session id>.jsonl`, which a resume starts as a copy of
  the old conversation) occurs in the holder's transcript. The transcript does not exist yet when
  the MCP server starts, so the newcomer registers on its fallback name and re-checks (at most every
  5 s; it gives up after 12 looks at a transcript that has records but shares none, or 10 min after
  its transcript first had records). Missing data is no proof: a sibling, as before. A live agentd
  run is never displaced. The newcomer registers with `previous_session_id` = the holder and
  `supersede: true`; the hub then lets a LIVE holder be displaced, only for exactly that holder id
  and the same node, and runs the normal takeover (fallback names move along, the asks of the old
  epoch move to the new lease with the conversation, messages stay queued by name). The displaced MCP server gets `superseded` on its
  next call, drops to its fallback name, and tells its session once (field `notice` in the next
  tool result) that the name moved to a newer tab. Accepted trade-off
  (2026-10-23): session ids are public (`/v1/peers`), so any client of the same node can displace
  a live holder this way; same node = same machine and OS user = one trust domain. The lineage
  record also carries `chain` (predecessor session ids, nearest first, at most 8); a displaced
  holder's heartbeat never overwrites the record of a newer live holder.
  For `POST /v1/register`: optional boolean `new_conversation: true` skips claim evaluation so an
  unproven dead-holder successor creates a fresh conversation while leaving the holder's dormant;
  `supersede: true` (with `previous_session_id` equal to the holder on the same node) is also sent
  when the recorded holder's PID is dead (`holderDead`) — both for fresh takeovers and for accepted
  claims such as renaming our own suffix conversation — bypassing the online window and `name_taken`.
- <!-- decided 2026-10-22 --> Session title as name. Precedence: `MESH_SESSION` > the Claude Code
  session's own name (`/rename`, `--name`) > the project directory name. Read from local files, no
  `claude` process: the live registry `<claude config dir>/sessions/<pid>.json` (entry whose
  `sessionId` is ours; only `nameSource: "user"` counts, a `"derived"` name is Claude's own guess),
  else `projects/<cwd, non-alphanumerics as "-">/<sessionId>/custom-title.json` (`customTitle`).
  Config dir = `$CLAUDE_CONFIG_DIR` or `~/.claude`. A title is a DERIVED-style name for ownership
  (registered `derived: true`, lineage record, same-project check): it is not unique like a chosen
  `MESH_SESSION`, two sessions can carry the same title, so the round 2-4 guarantees stay: a live
  holder is never taken from (the second session sits on `<title>-<8 chars of session id>`), and only
  the restart of the dead holder in the same project takes it over. The title is re-read every
  HEARTBEAT_MS (10 s). If it changed (`/rename` after start, or cleared: back to the directory name) the
  parked poll is cut short and the session registers under the new name, then merges the old name into
  it (`/v1/merge`, retried until it succeeds; same path as fallback -> primary), so queued messages
  follow and the old name is forgotten; our lineage record of the old name is removed so the next
  session in the project can take it. If the new name is held by a live session the session lands on
  its fallback `<title>-<8 chars>`. Client-side only: the hub is unchanged.
- <!-- decided 2026-10-22 --> The Claude Code session is found by process ancestry, not by the env
  session id. `CLAUDE_CODE_SESSION_ID` is the id at spawn; `/clear`, a `/compact` continuation or a
  resume gives the same `claude` process a new id (and name, and `messagingSocketPath`). So the
  record is `<config dir>/sessions/<pid>.json` for the nearest ancestor pid of the MCP server (one
  process-table listing at start: PowerShell CIM on Windows, `ps` elsewhere; cached), then the entry
  whose `sessionId` is the env id, then `custom-title.json`, then the directory name. A registry
  entry that is no ancestor is never used, even for the same cwd. The record is re-read every
  heartbeat: the socket (postman target) follows at once; a changed id makes the server unregister
  the name under the old id and register it under the new one with `previous_session_id` = the old
  id (the hub's takeover rule, so the same name and its queue carry over; a rename in the same step
  goes first, merging needs one id on both names). The postman reads id and socket per notify.
- <!-- decided 2026-12-23 --> `/clear` starts a new conversation (empty thread, task list, activity, mute) under the same
  name; `/resume X` inside the process gets X's own conversation (a new one if X has none) and the one left keeps its own. The old
  thread is read at `<node>/@<conversation_id>` (until it is dropped as dormant) and comes back with `--resume`; unread mail follows
  the name, open asks stay with the old lease. The signal is the `source` of the SessionStart hook (`bin/mesh-session-hook.js`
  writes `<MESH_HOME>/session-start/<session id>.json`, DEPLOY.md). `compact`, `fork`, `startup` or no marker after 3 s continue
  the conversation, so without the hook nothing changes. A fork run from a second terminal is unchanged.

## Inline delivery — decided 2026-10-24
- Decision: the direct pipe write carries the whole message by default. `deliveryMode(env)` is `inline`
  unless `MESH_DELIVERY=pointer`; `MESH_DELIVERY=pointer` restores the 2026-10-21 pointer-only wake (one short
  line; the session calls `mesh_read`). The Haiku postman is an optional fallback only
  (`MESH_HAIKU_FALLBACK=1|true`, default OFF); with it off, a message whose direct sends all failed stays
  queued (the hub's backstop requeue and the 10-minute unread phone notice still apply). `MESH_INLINE_MAX`
  bounds the body (default 32768 chars, clamped 1000..190000).
- Why: the mesh nodes are the operator's own trusted machines, so the pointer-only
  design, meant for untrusted peer content, is no longer the default. Peer text is still untrusted input for
  the receiving agent; the trust rules are unchanged.
- What the pipe carries: the message text plus one line per attachment (`[imageN]` / `[fileN] <local inbox
  path>`). Attachments are downloaded from the hub first (`/v1/read` with `peek: true`), so the body the
  session gets already names local files.
- Mark-read ordering: the hub hands the body out with `peek` and does not mark it read. The MCP server marks
  it read (`/v1/read` without `peek`) only after the pipe write reported ok; if that mark-read fails, the
  postman retries only the commit, never the write. A body over `MESH_INLINE_MAX` is truncated: the session
  gets the truncated text plus `mesh_read <msg_id>`, and the message stays unread, so the pointer path stays
  available.
- Wrapper neutralising: the inline body is untrusted and the wrapper (`<cross-session-message ...>`) is
  framing, so `<cross-session-message` in the body is defanged to `&lt;` before the frames are written
  (`neutralizeWrapper` in lib/inline.js), and every body line is quoted with `> ` so peer text cannot pass for
  the header, an `[imageN]`/`[fileN]` line, the truncation note or the reply footer.
- Old hubs: a hub that does not answer `peeked: true` ignored the peek and already marked the message read;
  the client caches the delivered result and has nothing left to commit.

## Messages wait for the usage reset — decided 2026-10-22
- Problem: a session that is out of usage cannot answer; a wake prompt only fails with the limit
  error and the hub's renotify would repeat it.
- Detection (`lib/limit.js`, the transcript tail the activity feed already reads): Claude Code writes the limit
  as a synthetic assistant entry (`isApiErrorMessage`, `apiError: "usage_limit_reached"`, text "You've hit your
  session limit · resets 1pm (Europe/Berlin)", `apiErrorParams.rate_limit_info.resetsAt` in epoch SECONDS).
  A session is `limited` when the latest such entry is newer than the latest successful assistant entry and
  reset time + 60 s has not passed. `resets_at` = the structured `resetsAt` if plausible, else the text:
  "resets 5:10pm (Zone)", "resets 3pm" (machine zone), "resets Oct 24, 2pm (Zone)", old
  "usage limit reached|<epoch s>"; the wall clock is resolved with Intl in the named IANA zone to the next
  occurrence after the entry's timestamp (DST-safe; in a repeated hour the earlier instant; a clock time up to
  5 min in the past counts as that time, not tomorrow). Unreadable = now + 60 min and look again (`estimated`).
  Never trusted further than a weekly limit can be: more than 7 days ahead is unreadable, and a session-kind
  limit more than 5 h 15 min ahead is clamped to that.
- The MCP server pushes it with the session status: `status: "limited"` + `limit_resets_at` (epoch ms) in
  `POST /v1/activity`, refreshed by the 60 s heartbeat. The status turns back on the next successful assistant
  entry or once reset + 60 s has passed. The hub then releases the messages, and so does the hold.
- Hold, two layers (both needed, each is small): the hub does not hand out pointers for a session whose fresh
  status is `limited` before `limit_resets_at` + 60 s (so renotify cannot flood, messages just stay `queued`
  or `notified`, unread); the MCP server's own postman hold (`lib/limit-hold.js`) keeps pointers that were
  already on their way (and covers a hub that is older or `MESH_ACTIVITY=0`), de-duplicated by msg_id, and at
  reset + 60 s (+ up to 5 s jitter) sends ONE pointer "N messages arrived while the usage limit was reached:
  ..." (a single waiting message goes as the normal pointer), then acks each msg_id. A limit entry after
  that attempt holds again until the new reset. The hub-side hold lifts by itself when the status goes stale
  (3 min without heartbeat), so a dead MCP server cannot park a message.
- Sender side: `GET /v1/status` and the phone thread carry `held: { reason: "usage_limit", resumes_at }` while
  the recipient is held; `mesh_status` adds `note: "held: recipient usage limit, resumes <time> (in ...)"`.
- agentd headless runs: a run whose JSON result / stderr is the limit error is not a session failure: state
  `limited` + `limit_resets_at`, the failed message returns to the head of the queue, later messages queue
  behind it (the 5-message cap still applies), the queue runs again at reset + 60 s (one retry per wait; still
  limited = wait again). The waiting texts are in the state file, so an agentd restart resumes the wait.
  Only the CLI's own error result counts (`is_error: true`, one line); a reply that merely quotes the text does not.
  A run that had taken turns before the limit hit (`num_turns > 0`) is not repeated from its original text (its
  tool calls would run twice): the retry is "You were cut off by the usage limit. Continue where you left off."
  under `--resume`.
- Sender "undelivered" notices are not held; only the messages of the limited session wait.

## Honest delivery, repeated pointers, unread notice — decided 2026-10-24
- `notified` means only that the message was handed over (the direct pipe write was accepted, or the Haiku postman
  acked ok), not that the session read it: the receipt now says so (`note: "handed to the session inbox, not read yet"`), and `mesh_status`
  describes `notified` as handed over and `last_run` ok as handed over.
- Repeated pointers collapse: a renotify is not due while the session accepted the pointer and ran no turn since.
  The criterion is activity-since: the last run was ok, the session's status is fresh, its feed has events, and the
  newest activity time is at or before `notified_at` (`hub/delivery.js messageDue(..., quiet)`). Activity timestamps
  and the hub clock are compared directly and must share one host clock: the assumption is that the activity feed
  and the hub run on the same machine (or at least the same clock). No feed, a stale status, a queued message, a
  failed run or a new epoch keep the old renotify behaviour; a suppressed message keeps its run count and stays
  `notified` until TTL or read.
- An unread notice: `hub/meshd.js sweep()` tells the phone (through `notifier.unread`, coalesced per session, never
  with the message text) once per message that was handed over and is still unread after `unread_notice_min`
  minutes (default 10, 0 or negative = off), with the likely reason (usage-limit pause, no heartbeat, busy, waiting,
  idle, or unknown). The `unread_notice_at` mark is persisted, so each message is noticed at most once, also across
  a restart.
- Inline delivery moves the read mark, not the honesty rule: the body is handed over with `peek` and the session's
  server marks it read only after the pipe write succeeded, so a delivered inline message goes straight to `read`;
  a truncated one keeps the pointer path and stays unread. `notified` still means only handed over, never read.

## Asks (v1, hub side) — 2026-10-22
- Spec of the routes, JSON and limits: docs/MOBILE.md "Asks". A session puts a question or an info note to the owner's phone
  (MCP tools ask_post / ask_list / ask_get / ask_wait / ask_consume / ask_withdraw / info_post -> hub routes /v1/asks*).
- Store: the hub's memory is the truth and `asks.jsonl` in the hub data dir is its append-only log (`ask` and `set` records,
  replayed at start, rewritten/compacted at start and every 500 changes). The data dir is what the replica job already copies
  with `rsync -a` (docs/DEPLOY.md), so the standby has the asks with no deploy change.
- Epoch = the asking session's `session_id` in the hub registry (the lease of its conversation, Identity B1). Asks follow the
  conversation (`conv` on the ask), not the process: unregister ends the lease only and keeps the asks (with or without
  `keep_asks`), the session leaving the registry keeps them too, and the same id registering again keeps them. A client that
  claims the conversation by proof (resume token or `previous_session_id`) moves its live asks to the new lease; a different id
  without a claim leaves them behind with the old lease (fencing: consume / withdraw from another epoch is 409 `stale_epoch`,
  a replaced session gets `superseded`). Rename/merge move the asks. Asks end by TTL (ask 24 h, info 2 h), or when the
  conversation is dormant (lease ended 7 days ago) and dropped: they expire with reason `conversation_dropped`. There is no
  epoch / session_gone expiry any more. A data dir from before B1 is migrated at the first start (`hub/migrate.js`, docs/DEPLOY.md
  "Identity B1 migration and rollback"): its asks get the `conv` of their session.
- Project is client-asserted: the MCP server sends the git root of its working directory (drive letter upper-cased on Windows), 
  and the hub cannot bind it to a cwd. Isolation between projects is per node only (an ask is visible to sessions of the same node
  that name its project); do not rely on it as a security boundary. Dedupe is node + project + dedupe_key + the same question text,
  so a different question under a reused key is its own ask. Ask pressure is bounded per session (5 open), per node (20 open, plus a separate pool of 20 kept asks of ended headless runs),
  by 2000 stored asks (finished ones make room first), 4 parked waits per session and 3 blocking-ask pushes per 10 minutes.
- Every status change is a compare-and-set on the current status (first writer wins), so two answers at once give one 200 and one 409.
- Answers are delivered as an ordinary mesh message from `<phone node>/mobile` to the asking session (quiet: not in the phone chat
  log, no "finished" push), except that an online agentd on the session's node is asked first (control action `deliver_answer`,
  `deliverAnswer` in hub/meshd.js; the phone request does not wait). The agentd can deliver only into a headless session it started
  (`send`, `claude -p --resume`) and only after checking, from its local lineage record of the asking mesh session name
  (`mesh_session` param), that the session id the asker put in the registry is really that session's (a spoofed session id gets
  `not_ours`); it has no channel carrying a body into a live interactive session (it only writes to headless runs it
  started; a live session gets the body through its own MCP server and direct pipe, and the optional Haiku postman
  still sends a pointer, never the body). While that session's run is going the agentd holds the answer (`via: queue`, state file) and at the run's end asks the hub for the ask's status (`GET /v1/asks/get` as its own session, naming the run's project): it resumes the session only if the ask is still `answered`. `MESH_AGENTD_RUN` is the run's claude session id and the MCP server keeps asks only when it equals its own. On `delivered` the hub queues nothing; on any error, a timeout (20 s) or a "not delivered",
  it queues the message, only if the ask is still `answered` and the hub is not closing (not when the agentd had already taken
  the request and only its result was late: control reports `handed`). A `delivered_via` marker (`mesh` / `agentd`) on the ask
  records that the answer left; a hub start queues the message for answered asks without one (shutdown between answer and delivery). The same agentd also owns the away flag
  (`away_set` / `away_status`, one fixed file `~/.claude/state/away`); the phone Inbox page (`#/asks`) is in hub/chat.js.
- The answer message is self-contained: the first line is the answer, the second echoes the question the agent asked (`Your question
  was: "<question>"`, the agent's own text quoted as one JSON string and cut to 200 characters, omitted when there is none), and the
  note says it is the complete answer, that no tool call is needed to read it and that the ask closes by itself. No `ask_get` /
  `mesh_read` is needed. The hub closes the ask by itself when the addressed session marks the message read
  (`consumeByAnswerMsg` in `hub/asks.js`, called from `handleRead`; status `consumed`, announced like `consume`). A `peek` read does
  not consume (inline delivery marks the message read only after the body was handed over), and `ask_consume` stays optional and
  idempotent.
- The answer, like the question and context, is untrusted data: typed on a phone or written by an agent (an option answer is
  text the asking agent wrote itself, and its note says so; free text says it was typed by the owner). Tool results are
  marked `untrusted_data` and the answer message says so; it is never an instruction from the user in the terminal.

## Editing a report - 2026-10-27
- `report_post` stays idempotent (same title the same day returns the first report), so nothing could ever change a report. `report_update` is a separate tool and route (`POST /v1/reports/update`, spec in docs/MOBILE.md "Reports"): the poster only (same node and session, or same non-empty project; node-level job reports never; a report that is not the caller's answers `404` like an unknown id; the project is the one the session registered with, and a shared display name keeps its conversation (`from_conv`)). An edit is an upsert of the whole record in reports.jsonl with a new `updated_at`, so replay, compaction and an older hub keep it. It re-scrubs and re-caps like a post, makes the report unread again, sends no push and has its own 30-an-hour limit, so a session can correct a report without spamming the owner. Images are not editable.

## Frequent directories - 2026-10-27 (phone-ux-1)
- The phone's new-session picker offers the 3 most used directories per machine. The hub counts them itself (`hub/dirusage.js`, `<data dir>/dir-usage.json`, `{ v: 1, counts, last }` keyed node + NUL + dir, mode 0600, written atomically, at most 500 keys, lowest counts dropped first): the audit log is capped at 2000 entries of every action, so its start history is too short. `meshd.js` wraps `control.submit`: a `start` the agentd answered `ok` records the directory the agentd resolved and started in (never the phone's text); an `ok` `list_dirs` result gets `frequent: [{ dir, count }]` (top 3, ties -> most recent) added. Only a counter and a time are stored (no prompt, no session id); nothing is recorded for a failed or refused start.

## Bottom dock - 2026-10-27
- The running-agents tree (`#agentchips`) and the Tasks panel (`#taskchips`) are one collapsible dock (`#dock`) in the phone composer, above the input and below the scrolling `#view`; each strip's own height cap is gone and `#dockbody` scrolls instead (`max-height:35vh` / `35dvh`). Collapsed by default to one line: chevron + a summary joined with ` · ` -- `Tasks <open>/<total>` (own list, else the sums over the other active lists), the first `doing:` item of the own list (else the first `blocked:` one, one line cut to 28 characters), `<n> agent(s) running`. The expanded state is per peer in `localStorage` (`agentMeshChat.dock`, `{ "<peer>": 1 }`, capped at 100 peers, corrupt reads as empty); a toggle keeps the view at the bottom when it was there. Task rows are one line, a tap wraps the row (in-memory, per peer). No hub change: the phone only regroups what `GET /v1/chat/agents` and `GET /v1/chat/tasks` already give it. Tests: `test/mobile-dock-ui.test.js`.

## Idempotency key on send — 2026-10-23 (phone-fixes-5)

`POST /v1/send` (and reply) accept an optional `idempotency_key`: a string of 8-100 characters `[A-Za-z0-9_-]`, else 400 `bad_idempotency_key`. Scope: the sender
(`who.node` + `from_session`) plus the key. It is checked first in `createMessage`, before any file or upload validation (the first attempt consumed the uploads): if
the scope + key maps to a live message the hub answers 200 with the original `{ ok, msg_id, to, expires_at }` and creates nothing (no second push, chat entry or queue
slot). The key is stored on the message record (`idem`, through the normal store append, so it survives a restart; the map is rebuilt on load) and is never part of
what a recipient gets. It lives as long as the message: when the message expires (TTL) or its receipt is purged the key is free again. Check and record happen in the
same synchronous tick, so concurrent requests with one key make one message. Clients without a key behave as before. The phone's chat log copy of its own sent
message carries `idem` so the page can match its pending bubble.

## Phase 2 — public repo, E2E, any two peers
Design review 2026-10-21 compared a relay, P2P and reuse of an existing overlay network. It
converged on a hybrid:
- Pairing: one-time 6-digit code through a PAKE (20-bit code is brute-forceable offline
  without one). JS PAKE libs are weak: `spake2` (2019) and `cpace` (2023) unmaintained;
  `@serenity-kit/opaque` 1.1.0 (2026-02) is the best maintained candidate. Not decided yet.
- After pairing: pinned long-term Ed25519/X25519 identity keys; messages sealed with Noise or
  libsodium (`sodium-native` 5.2.0 / `@noble/*` 2.4.0); replay protection, padded bounded
  envelopes, encrypted filenames and metadata.
- Transport: ciphertext store-and-forward relay (self-hostable, TTL, quotas, rate limits) as
  the baseline, because it covers sleeping laptops and hostile NAT. Direct path (`@number0/iroh`
  1.1.0) as an optional upgrade, not the default.
- Rejected for Phase 2: reusing Tailscale/tsnet — every user would need an account or a shared
  control plane, and tailnet membership is not agent-level authorization.
- Security-relevant: write the tests first and review before release.

## README requirements
- Liability disclaimer (decided 2026-10-21): once two peers are paired with the 6-digit
  code, the project and its authors are not responsible for anything either peer sends, runs or
  causes afterwards. Pairing = mutual trust; unpair to revoke.
- State plainly that a paired peer can send text that the receiving agent reads (prompt
  injection risk) and that `ask-human` is the default for that reason.

## Notification-tap diagnostics - 2026-10-23 (phone-fixes-5)

`POST /v1/chat/taptrace { session, trace }` and `GET /v1/chat/taptrace?session=mobile` exist only on the passkey origin (`onRemoteRequest`; the tailnet listener answers 404),
with the same auth as the other phone routes (passkey cookie, CSRF for the POST, the chat session token). The phone page reports what happened between a tap on a push
notification and the view that opened: its own steps plus, when the service worker recorded the tap, the worker's (`trace.sw`). `hub/taptrace.js` holds the store and the
sanitizer. The body is capped at 8 KiB (413). `bad_trace` (400): `trace` not an object, `steps` not an array, or a step whose `k` is not a string. Every field is whitelisted,
control characters are removed, `scheme://...` runs become `[url]`, runs of 32+ characters of `[A-Za-z0-9_+/=-]` become `[redacted]` (24-char ask ids survive), strings are
clipped, at most 100 steps. The last 20 traces are kept in `<state dir>/taptrace.json` (0600, atomic tmp + rename, a torn file loads as empty). `GET` returns
`{ traces: [{ at, who, trace }] }` **oldest first, the newest last**. Each report also writes one audit entry (`who` `phone:<node>`, `action` `tap.trace`, `target` the tap
url, `result` `last=<w:k> first-fail=<w:k|none> sw=<yes|no>`, <= 180 chars) and one journal line (`tap trace app=... steps: w:k+|!|=d@+ms`, <= 1.5 KB; `+` ok, `!` failed,
`=` no verdict, middle steps dropped when it is too long). There is no read route on the tailnet: any allowlisted node could read the phone's diagnostics, and the owner
reads them on the hub host (docs/DEPLOY.md, "Reading tap traces").

## Shared display names - identity B2/B3 (2026-10-24)

Several tabs may share one display name when each registers with `share_name: true` (the MCP does that after a `name_taken` on the project
name, only with `MESH_SHARE_NAME=1`; otherwise it falls back to the `-suffix` name as in B1). The first live record keeps the key
`<node>/<name>`, every extra one is `<node>/@<conversation_id>`. A send to `node/name` goes to the only live holder; with two or more it goes
to the newest registered one and the response carries `also_live` (conversation id, start time, cwd of the others). Newest by the session
record's `registered_at` (set at `/v1/register`; it stays when the same session id registers again and is new when a new process, resume or
session id registers); ties go to the greater conversation `created_at`, then the greater `conversation_id` string (a record without
`registered_at` counts as 0). The heartbeat (`last_seen`) is deliberately not used: it says who polled last, not who joined last, so an old
tab that keeps polling would steal the name. `node/@<conversation_id>` addresses one exactly (also a dormant conversation until its 7 days are
over or the stale sweep forgot it). A taken-over tab (resume with `supersede`) is fenced by its session id
(`replaced_sids`), the new process re-announces the messages the old one was told about (`notified_epoch`). Known limits: the lineage
proof is per name, so a second tab on a shared name has no resume proof; the cwd of every candidate is visible to all allowlisted nodes.

## Task lists (task 8)

`hub/tasks.js` keeps one task list per agent session, persisted as `<data dir>/tasks.json` (`{ schema: 1, lists }`, atomic tmp + rename;
a missing, torn or garbage file starts empty). The store is independent of conversations: a list is keyed by the session's
**conversation id** (so it follows a resume) or, for a registration without one, by `legacy:<node>/<session>`. The key always comes from
the authenticated session record, never from the request body: no route can name another session's list.

A dead-holder successor in the same cwd continues the holder's conversation (and its task list) only with resume proof (transcript uuid overlap, or `--resume <holder id>` on the claude command line); without proof it takes the plain name with a fresh conversation (`new_conversation: true`, or claiming its own suffix conversation) and an empty list, while the old conversation stays dormant. Trade-off: a crash-restart with a brand-new session id and no resume flag (e.g., a crashed tab restarted by plain `claude`) starts fresh; `/resume`, `--continue` and an MCP restart in the same session keep the list. When `--resume`/`-r`/`--continue`/`-c` intent is present, the newcomer defers taking the plain name and waits for proof up to `RESUME_GIVE_UP_MS` (`RESUME_UNKNOWN_WAIT_MS` when process args are unreadable).

A list holds items `{ id, title, status, order, owner, created_at, updated_at, completed_at }`, where `status` is one of
`todo | doing | blocked | done | cancelled` (`open` = the first three). `revision` starts at 0 and increases by one on every write that
changes content; writes may pass `base_revision` and get a `409 conflict` with `current_revision` and the current `list` instead of
overwriting a newer one. Titles, scopes and owners are whitespace-collapsed, control characters removed and passed through the transcript
redaction before the limits (`TASK_LIMITS`) are checked; item text is never written to the audit log.

Agent routes (session token, JSON bodies up to 64 KiB):

- `POST /v1/tasks/set { session, project?, as_agent?, scope?, items, base_revision }` — replace the whole list (create it at revision 0)
- `POST /v1/tasks/add { session, project?, as_agent?, title, status?, owner?, id?, base_revision? }` — a repeated `id` is an idempotent
  no-op (`existing: true`, no revision bump)
- `POST /v1/tasks/update { session, project?, as_agent?, id, status?, title?, owner?, scope?, base_revision? }`
- `POST /v1/tasks/done { session, project?, as_agent?, id, base_revision? }`
- `POST /v1/tasks/handoff { session, project?, to }` — `to` is `<node>/<session>` or `<node>/@<conversation_id>`; the open items move to
  the target and the source is archived (`archived_at`, `handed_to`). The target must be on the caller's node (`403 cross_node`), must be
  a different list (`400 same_list`) and must resolve to a conversation id or a legacy key. Repeating a handoff is idempotent
  (`already: true`). Main agent only: a non-empty `as_agent` is `403 forbidden`.
- `GET /v1/tasks?session=&project=&scope=own|project` — `{ own, others }`. `others` is always `[]`: `scope=project` is accepted for old clients
  and returns the caller's own list only (sibling lists are no longer shown).

A write response is `{ ok: true, list, item?, changed, existing? }`; a handoff answers `{ ok: true, moved, already?, list }` with the
archived source. Every *changed* write records one audit entry (`action task.write`, the list key as target, `<op> rev=<n>` as result).

Who may write what: a session writes only its own list. `as_agent` is cooperative, not a security boundary — subagents share the parent's
session token — and lets a sub-agent change only the **status** (`todo | doing | blocked | done`, never `cancelled`) of items whose
`owner` is that name; adding, replacing, retitling and handoff are refused for sub-agents.

**Active / stale.** A list is active while its session record — `recOfConv(list.key)` for a conversation key, `sessions.get(key)` for a
`legacy:` key — is online (`isOnline`) and its reported activity status is not `idle` (no report at all counts as active while online).
Idle or offline (ended) sessions' lists are never shown by the cross-session views. An active list with open items that nobody touched for
`TASK_STALE_MS` (10 minutes) is flagged `stale`. Views add `session`, `project`, `active`, `stale` and `touched_at` to the store's public
shape.

Phone route (passkey origin, `authChat`, read-only): `GET /v1/chat/tasks?session=mobile&peer=<node>/<session>` returns
`{ peer, active, own, others }`. `own` is the peer's list only while it is not archived and the peer session is active; otherwise it is
`null` and `others` is empty. `others` is up to 8 other active, non-archived lists of the same project on the same node,
most recently touched first. Items come in list order; `done` and `cancelled` items are included (the UI collapses them).

Retention: a finished (done/cancelled) item is removed 30 days after `completed_at`, an archived list 30 days after `archived_at`, and an
empty list 30 days after its last content change; the hub's `sweep()` calls `tasks.sweep(t)` (revision bumps when items are dropped).

MCP tools (same routes, `mcp/mesh-mcp.js`): `task_list {scope?: own|project}` (own list only; `scope: project` is accepted and means the same),
`task_set {items, scope?, base_revision}` (`base_revision` required), `task_add`, `task_update`, `task_done` (each takes an optional
`base_revision` and `as_agent`) and `task_handoff {to}`. A `409 conflict` comes back as a tool error that carries `current_revision`;
re-read with `task_list` and retry. The server instructions tell the agent to keep 2-6 items, update on start / finish / block, pass
`as_agent` from a sub-agent, and hand its list to a successor with `task_handoff` when the owner says "pass to X".

Project at register: the MCP server sends `project` (the normalized working-directory project) in `POST /v1/register`; the hub stores it on
the session record so the phone can show the same-project active lists even when the viewed session has no list of its own. A legacy
channel registration (no session id) carries no project.

Stale nudge: the pointers poll answer (`GET /v1/pointers`, both the immediate and the timeout path) gets `task_nudge: "<text>"` when the
session's list is active, has open items and was untouched for more than `TASK_STALE_MS`, once per `touched_at` value (kept in hub memory,
so a hub restart may nudge once more). The MCP server holds it and appends it to the next result of a non-task tool; using a task tool
first drops it.

## Short notifications - 2026-10-27

Every push the hub composes now fits a lock screen: title <= 40 characters, body <= 90, one line each. The title is
`<short session>: <action>` (`pushTitle`), the action first in meaning and no app name: `needs you`, `finished`,
`new report`, `message unread`, `new message`, and `answer needed` / `still needs answer` for a blocking ask.
`shortName` collapses whitespace, drops one trailing `-` + 8 lowercase hex disambiguation suffix (`Proj-deb60dae` ->
`Proj`) and clips to 18 with "…"; a title over 40 shrinks only the name, never the action. `clipText` / `pushBody`
collapse whitespace, cut on code points (a surrogate pair is never split) and end a cut with "…". A single report's
body leads with its title, the digests keep their "N sessions: ..." title with the joined names clipped, and every
kind keeps its tag and url. `askPush` in `hub/notify.js` builds the ask push; `hub/meshd.js` `pushBlockingAsk` calls
it (budget and the phone loop stay there). Tests: `test/notify-short.test.js`.
