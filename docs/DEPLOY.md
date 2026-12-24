# agent-mesh — deployment on the Pis (S3)

hub-1 runs the hub and mesh pages; the standby box is a cold standby with the code and unit installed
but disabled, and its state replicated from hub-1 every 30 minutes over the tailnet. Clients use an
ordered hub URL list (`MESH_HUB_URLS=http://<hub-1 tailnet IP>:7710,http://<standby tailnet IP>:7710`)
and follow a failover by themselves.

| Piece | Where | Bound to |
| --- | --- | --- |
| hub API (`/v1/*`, whois + allowlist) | `agent-mesh.service` | the Pi's tailnet IP, port 7710 |
| mesh pages (public, read-only) | same process | `127.0.0.1:7711` only (refuses anything else) |
| public hostname | Cloudflare tunnel `HUB1_TUNNEL` ingress | `pages.example.net -> http://localhost:7711` |
| state (pages, queue, sessions, `hub.json`) | `/var/lib/private/agent-mesh` (DynamicUser StateDirectory) | |

Requirements on each Pi: Node >= 20, Tailscale, cloudflared (already running), rsync (with
`/usr/bin/rrsync`), and a read-only replication key between the two Pis over the tailnet.

The repo is private, so the Pis get the code from a checkout instead of `git clone`:

```sh
git archive master | ssh <pi> 'sudo mkdir -p /opt/agent-mesh && sudo tar -x -C /opt/agent-mesh && cd /opt/agent-mesh && sudo npm ci --omit=dev'
```

Replication key (on each Pi, then authorize it on the *other* Pi, read-only):

```sh
sudo ssh-keygen -t ed25519 -N '' -C agent-mesh-replica -f /root/.ssh/id_agent_mesh_replica
# other Pi, /root/.ssh/authorized_keys:
# command="/usr/bin/rrsync -ro /var/lib/private/agent-mesh",restrict ssh-ed25519 AAAA... agent-mesh-replica
```

`REPLICA_SOURCE` is the other Pi's tailnet IP (the standby box has no MagicDNS names). From the PC the
standby box is the ssh alias `hub-2` (root), so run `mesh failover` with `MESH_STANDBY_HOST=hub-2`.

## Install (both Pis)

```sh
# code in /opt/agent-mesh (see above)
sudo install -d -m 0755 /etc/agent-mesh
echo "MESH_HUB_LISTEN=$(tailscale ip -4):7710" | sudo tee /etc/agent-mesh/env
echo "REPLICA_SOURCE=<the other Pi's tailnet IP>" | sudo tee /etc/agent-mesh/replica.env
sudo cp deploy/agent-mesh.service deploy/agent-mesh-replica.service deploy/agent-mesh-replica.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now agent-mesh-replica.timer   # only pulls while the local hub is inactive
```

Then on **hub-1** only:

```sh
sudo systemctl enable --now agent-mesh.service
# hub config: allowlisted nodes and their trust level (see README)
sudo $EDITOR /var/lib/private/agent-mesh/hub.json
```

The standby box keeps `agent-mesh.service` installed but disabled and inactive.

Ask timing keys (optional, in `hub.json` or the env file; read at hub start, restart after a change; 0 turns the feature off):

| `hub.json` key | env | default | meaning |
|---|---|---|---|
| `asks_agent_unread_min` | `MESH_ASKS_AGENT_UNREAD_MIN` | 30 | minutes after which an answer to a subagent's ask (`from_agent` set) that nobody read with `ask_get` / `ask_wait` earns one notice message to the asking session |
| `asks_renotify_s` | `MESH_ASKS_RENOTIFY_S` | 300 | seconds after which a still-unanswered blocking ask gets its phone push once more |

Cloudflare (once, from a machine with the `cf` CLI logged in): `mesh failover --to primary` adds the
ingress rule to the primary tunnel (GET-merge-PUT: `cf tunnels config get` -> add one rule before the
catch-all -> `cf tunnels config update --body`), points the proxied CNAME `pages` at
`<tunnel id>.cfargotunnel.com` and makes sure the standby tunnel has no rule. Set the tunnel ids first:

```sh
export MESH_PRIMARY_TUNNEL_ID=<HUB1_TUNNEL tunnel id> MESH_STANDBY_TUNNEL_ID=<standby tunnel id>
node bin/mesh.js failover --to primary --dry-run    # prints the plan as JSON lines, touches nothing
```

Hosts default to `hub-1` and `hub-2` (ssh aliases, as in `test/live/lib.sh`); override with
`MESH_PRIMARY_HOST` / `MESH_STANDBY_HOST` (or `PRIMARY_HOST` / `STANDBY_HOST`).

Verify with `test/live/s3-deploy-check.sh snapshot <dir>` before and `check <dir>` after.

## SessionStart hook (every machine that runs Claude Code)

`mesh install` adds no hooks (S1.12). Add this one by hand to `~/.claude/settings.json` so that `/clear` starts a new mesh
conversation and `/resume` gets the session's own back (DESIGN.md, Names). It prints nothing, so it adds nothing to the context.
Deploy the hub first, then the clients, then the hook.

```json
{ "hooks": { "SessionStart": [ { "hooks": [ { "type": "command", "command": "node \"/path/to/agent-mesh/bin/mesh-session-hook.js\"" } ] } ] } }
```

## Delivery checks

Run `mesh doctor` on every node after a deploy; it is read-only and prints the effective
`crossSessionInbound` with the settings file that set it, the direct sender state, the delivery mode
and fallback toggles and the running Claude Code version. A node whose effective value is not `accept`
holds every mesh pointer for the owner's approval — Claude Code's design, not a mesh bug; fix the
setting (`mesh install`) or approve each hold. The direct sender writes to Claude Code's internal
messaging pipe, which is undocumented and may change between releases, so it is pinned to a tested
version range. The default inline delivery puts the whole message into that pipe; after
`MESH_DIRECT_TRIES` attempts (default 3, 1 s then 3 s apart; 1..6) a failed send leaves the message
queued unless `MESH_HAIKU_FALLBACK=1` restores the Haiku postman. `MESH_DELIVERY=pointer` restores the
pointer-only wake and `MESH_INLINE_MAX` bounds the inline body (default 32768). `MESH_DIRECT=0`
disables the pipe everywhere, it is on by default on Windows and macOS, `MESH_DIRECT=1` enables it on Linux (untested there). The hub's
`unread_notice_min` (default 10, `0` or less = off) sets when the phone gets the "not read yet"
notice. Any warning makes `mesh doctor` exit 1, so it can gate the check. Sessions already running
when the new MCP server was installed keep the old one until a `/mcp` reconnect.

## Failover

One command each way. It stops (and disables) the hub on the old site, starts the replica unit on
the new site once for a final pull, enables and starts the hub there, adds the pages rule to the
new tunnel, repoints the DNS record and removes the rule from the old tunnel. Ingress rules for
other hostnames are passed through unchanged. Steps on the old site are best-effort (it may be
off already).

```sh
node bin/mesh.js failover --to standby     # before hub-1 goes off
node bin/mesh.js failover --to primary     # back home
```

Add `--dry-run` to print the plan without running anything. The drill is
`test/live/s3-failover-drill.sh` (`--execute` to run it for real).

## Rollback

Removes the service (and the replica units) from both Pis, the pages ingress rule from both
tunnels and the DNS record. State in `/var/lib/private/agent-mesh` is left in place. Without
`--yes` it only prints the plan.

```sh
node bin/mesh.js rollback --yes
```

## Identity B1 migration and rollback

Identity B1 gives every session a durable conversation (`hub/conversations.js`, `conversations.json`). The first start of the
new hub on a data dir written by an older hub migrates that dir by itself, once, before the hub serves anything
(`hub/migrate.js`). Nothing has to be run by hand.

What the first start does, in this order:

1. Detects a pre-B1 dir: no `conversations.json`, and a non-empty `sessions.json`, `messages.jsonl`, `asks.jsonl` or
   `chat.jsonl`. A fresh or empty dir gets an empty `conversations.json` and no backup.
2. Writes `migration.pending` (the name of the backup dir), copies every entry of the data dir byte for byte into
   `.migrating-<ts>`, fsyncs it, checks every size and byte against the original, and renames it to `hub.bak-<ts>`. If any of
   that fails the hub does not start and the data dir is exactly as it was (look at the journal, free some disk space, start again).
3. Rewrites `sessions.json` (`conversation_id`), `messages.jsonl` (`to_conv`), `asks.jsonl` (`conv`) and `chat.jsonl`
   (`peer_conv`), each as a temp file and a rename; a line that is not valid JSON is skipped in the new file (it stays in
   the backup). Only fields are added, so the old hub still reads these files. Bytes that are not valid UTF-8 inside a kept
   line become U+FFFD (the replacement character) in the live file, exactly as the old hub decoded them; the backup keeps the
   original bytes.
4. Renames `conversations.json` into place last (it is the marker), deletes `migration.pending`, and logs one line:

```
meshd migration: backup=hub.bak-20261023T184500Z sessions=4 messages=7 asks=4 chat=1
```

Every migrated conversation has no resume token yet (it accepts the first A2 proof, issues the token, and needs it from then
on), epoch 1, and the session's current session id as its lease. A second start, or a copy of a migrated dir, finds the marker
and does nothing: no backup, no log line. A start after a crash in the middle resumes from the backup named in
`migration.pending`, it never backs up half-migrated files.

On the Pis: the hub's data dir is `/var/lib/private/agent-mesh/hub` (`MESH_DATA_DIR` in `deploy/agent-mesh.service`). The
backup `hub.bak-<ts>` lies inside it, so the replica job (`rsync -a --delete`) carries it to hub-2 with the rest of the
state. The replica job only copies files and never runs the hub, so a replica never migrates by itself. If the copy on
hub-2 was taken before hub-1 migrated, the first start of the hub there (failover, promotion) migrates it, once and
idempotently; a copy taken afterwards starts without migrating. Keep `hub.bak-*` until the new hub has proved itself, then
move it out of the data dir (it is copied on every replica run and holds the same data twice).

### Rollback to the code before B1

The rollback target is the commit that was deployed before the migration (the deploy log has it; `3ead35a` at the time of
writing). Its data format is identical to that of the pre-B1 hub the migration tests roll back to (`137f2d9`, a commit from before the public history), and the migrated files stay
readable by it, so either is a valid target. Rolling back drops everything the hub wrote after the migration (messages, asks,
new sessions): the backup is the state at the first start of the new hub.

This applies to BOTH Pis, hub-1 (the active hub) and hub-2 (the cold standby). Both must run B1 code before any failover:
the replica job copies a migrated dir to the standby, and an old-code hub started on a migrated dir drops `conversation_id` from
the session records when it rewrites `sessions.json`. A later B1 start would then find sessions without a conversation and
create new conversations for them, so messages queued for the old conversations are unreachable until their TTL runs out. So:
roll B1 out to both Pis before the first failover can happen, and when you roll back, roll back both (the standby's code, and
its state through the replica run below).

Steps on hub-1: stop the hub, move the migrated state away (keep it, do not delete), restore the backup over the data
dir, redeploy the old commit, start. If there are several `hub.bak-*`, take the one named in the migration log line (on a
promoted standby there is no such line: the `hub.bak-*` there is hub-1's backup, replicated along with the rest, so take the
newest one, and check that it is the backup of the migration you are undoing). The away dir must be OUTSIDE the data dir:
everything under `/var/lib/private/agent-mesh/` is the replica's rsync root (`deploy/agent-mesh-replica.service` pulls `./` into
it), so a dir inside it is copied to the standby on every run.

Two things go wrong silently, so mind them. `/var/lib/private` is root-only (0700): a plain `cd` into the data dir fails as
yourself, and every later command that assumes it worked would run in the directory you are standing in. So the whole
restore is ONE `sudo sh -c` with `set -e` and the `cd` inside it: if the `cd` fails, nothing else runs. And a replica pull
(the hourly `agent-mesh-replica.timer`) that runs between the move and the restore copies a half-restored dir to the other Pi
(`--delete` included): stop the timer on the Pi that pulls from this one (hub-2) before you restore, start it again after the
hub runs on the restored state.

```sh
ssh hub-2 'sudo systemctl stop agent-mesh-replica.timer'    # the standby must not pull a half-restored dir
sudo systemctl stop agent-mesh.service                # on hub-1
sudo sh -c 'ls -d /var/lib/private/agent-mesh/hub/hub.bak-*'    # the backup(s) of the migration
AWAY=/var/lib/private/agent-mesh-migrated-away-$(date +%Y%m%d%H%M)    # outside the data dir and the rsync root
sudo sh -c 'set -e
cd /var/lib/private/agent-mesh/hub
mkdir "$1"
find . -mindepth 1 -maxdepth 1 ! -name "hub.bak-*" -exec mv {} "$1"/ \;    # everything except the backup dirs
cp -a "$2"/. .                                        # the contents of the backup dir over the data dir
' sh "$AWAY" hub.bak-<ts>
```

`/opt/agent-mesh` is a `git archive | tar -x` extract (see above), not a git repo, so the code is redeployed the same way
from a checkout of the repo, with the commit deployed before the migration (the deploy log has it; `3ead35a` at the time of
writing, or `137f2d9`). Files that only B1 has (`hub/migrate.js`, `hub/conversations.js`) stay in the tree and are not
imported by the old code.

```sh
git archive 3ead35a | ssh <pi> 'sudo mkdir -p /opt/agent-mesh && sudo tar -x -C /opt/agent-mesh && cd /opt/agent-mesh && sudo npm ci --omit=dev'    # on the workstation, once per Pi (hub-1, hub-2)
```

```sh
sudo systemctl start agent-mesh.service
ssh hub-2 'sudo systemctl start agent-mesh-replica.timer'    # only now: the standby may pull again
journalctl -u agent-mesh.service -n 20                # expect "listening on ..." and no migration line
```

The old hub starts on the restored files as if the migration never happened. hub-2 gets the restored state with the next
replica run (`--delete` removes the migrated files there; the away dir is outside the rsync root and stays on hub-1); until
then do not start the hub on hub-2. If a hub was ever started on hub-2 (a failover happened), its own dir is migrated too:
do the stop, restore and start steps above on hub-2 as well, with its own `hub.bak-*`. To migrate again later, start the new
code on the restored dir: it makes a new backup and migrates once more.

## Identity B2/B3: shared display names (no migration)

B2/B3 changes no file format: `sessions.json` and `conversations.json` load as they are (checked on a copy of the real hub-1 hub dir: no migration
line, no change to either file beyond what the previous hub did on start). A record that shares a display name is stored in
`sessions.json` under the key `<node>/@<conversation_id>` (fields `shared`, `replaced_sids`); `conversations.json` may carry
`forgotten_at`. The feature is dormant for real tabs until a Claude tab starts with `MESH_SHARE_NAME=1` in its environment.

Rollback to the B1 code: redeploy the previous commit on both Pis and restart the hub; no data restore is needed. B1 code reads
the `@<conversation_id>` records as stray sessions: the extra tab's next poll is superseded (409); restart that tab (it then takes a
`-suffix` name). No message or conversation is lost. Messages with `to_conv`/`from_conv` fields are read by B1 by name only. The pre-deploy
backup is `/opt/agent-mesh.bak-preb23-<ts>` (code) plus a copy of the data dir, on each Pi.

## Phone UI over Cloudflare with a passkey (mobile remote, phase 2)

The owner often turns Tailscale off on the iPhone, and web push needs HTTPS. So the phone UI is also
published at `https://remote.example.net` through the Cloudflare tunnel that already serves the
pages (HUB1_TUNNEL), as a **separate loopback listener** `127.0.0.1:7712` of the hub. Identity there is a
passkey session, not Tailscale (design and routes: docs/MOBILE.md, "Remote access"). The tailnet
listener `100.x.y.z:7710` serves the sessions' APIs and, to owner nodes, the passkey management page
(`/chat/enroll`) only: the phone UI itself is on the public origin.

**None of this has been run.** The owner approves each step; nothing in the repo executes it. The hub
never touches Cloudflare; the `cf` steps are done by hand.

Security posture to keep in mind: this makes the phone UI (read every session's feed, message any session
as the phone) reachable from the internet, gated only by the passkey (plus the lockout and rate limits in
the hub). Do not put the hostname behind Cloudflare Access as the only control and do not skip the
passkey; an Access policy in front breaks the PWA, service worker and push on iOS.

### Steps (hub-1, then Cloudflare)

```sh
# 1. hub.json on hub-1: switch the remote ingress on, name the phone and who may mint enrollment links
sudo $EDITOR /var/lib/private/agent-mesh/hub.json
#   "remote_host": "remote.example.net",
#   "remote_phone_node": "my-phone",
#   "remote_enroll_nodes": ["my-phone", "<the owner's Mac/PC node name>"],
#   "push_subject": "mailto:you@example.com",            # Apple wants a reachable contact in the VAPID claim
#   "nodes": { "my-phone": { "trust": "auto" }, ... }   # trust of everything sent through the passkey session
#   (optional) "push_min_busy_s": 60,            # shortest busy stretch that counts as "finished" (0 = every one)
#   (optional) "push_finished_gap_s": 120,       # at most one "finished" push per session per this long
#   (optional) "push_background_notice_s": 1800, # one "still running" push when background work holds "finished" back this long (0 = never)
#   (optional) "push_waiting_any_session": false # legacy: true = "needs you" for every session whatever the phone's own setting
#   (the phone's own "Notify for: all / only sessions I messaged" choice lives in <data dir>/push-prefs.json, written by the hub)

# 2. deploy this branch's code to /opt/agent-mesh, restart, check the log
sudo systemctl restart agent-mesh.service
journalctl -u agent-mesh -n 20 --no-pager
#   expect: "remote ingress (passkey login) for https://remote.example.net on http://127.0.0.1:7712"
#           "generated VAPID keys for web push"   (first start only)
curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: remote.example.net' http://127.0.0.1:7712/chat/login   # 200
curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: remote.example.net' http://127.0.0.1:7712/v1/peers     # 401

# 3. Cloudflare tunnel HUB1_TUNNEL: add ONE ingress rule before the catch-all (same GET-merge-PUT as the pages rule):
cf tunnels config get <primary tunnel id> > ingress.json
#   add, before the final {"service":"http_status:404"}:
#   { "hostname": "remote.example.net", "service": "http://127.0.0.1:7712" }
#   do NOT set originRequest.httpHostHeader (the hub requires Host == remote_host; if you do set it, use that same name)
cf tunnels config update <primary tunnel id> --body @ingress.json

# 4. DNS: a proxied (orange cloud) CNAME  remote  ->  <primary tunnel id>.cfargotunnel.com
#    (cf dns create ... --type CNAME --name remote --content <tunnel id>.cfargotunnel.com --proxied)

# 5. Cloudflare dashboard (recommended, not required by the hub): a rate-limiting rule for
#    (http.host eq "remote.example.net" and starts_with(http.request.uri.path, "/chat/login")) or the same for "/chat/enroll",
#    e.g. 20 requests / minute per IP -> block 10 minutes; Bot Fight Mode on. The hub has its own lockout.

# 6. From anywhere: the public face must look like this
curl -sI https://remote.example.net/chat/login | head -12      # 200, strict-transport-security, content-security-policy without unsafe-inline
curl -s https://remote.example.net/v1/peers                    # {"error":"login_required",...} (401)
curl -s -o /dev/null -w '%{http_code}\n' https://remote.example.net/v1/activity -X POST   # 401 (and 404 even with a session)
```

Enroll the phone's passkey (once; the link is valid 10 minutes and single use):
1. On the phone (Tailscale on) or on an owner node: open `http://<hub tailnet ip>:7710/chat/enroll`
   (whois must be `my-phone` or a node in `remote_enroll_nodes`), tap **Create enrollment link**.
2. Open the shown link `https://remote.example.net/chat/enroll#<code>` in Safari on the phone,
   tap **Create passkey** (Face ID). Then **Share -> Add to Home Screen** from
   `https://remote.example.net/chat/login`, open the app from the Home Screen, sign in, tap the
   bell and allow notifications.
3. Revoke: the same `/chat/enroll` page lists passkeys and sessions ("Sign out everywhere", remove a
   passkey); "Sign out" at the bottom of the app's home screen ends one session.

Notes:
- The hub needs outbound HTTPS to the push services (`web.push.apple.com`, `fcm.googleapis.com`,
  `*.push.services.mozilla.com`, `*.notify.windows.com`; extend with `push_hosts`). The unit's
  `RestrictAddressFamilies` already allows it.
- State: `remote.json` (passkeys, hashed sessions), `vapid.json`, `push-subs.json` in the state dir, all 0600.
  The replica job copies the whole state dir (hub.json with `remote_host`, `hub/remote.json`, `vapid.json`,
  `push-subs.json`, `audit.jsonl`, `blobs/`) to the standby Pi over the tailnet with `rsync -a`, so modes
  (0600) survive and systemd re-owns the state dir for the standby's DynamicUser when the hub starts there.
  **`mesh failover` moves the `remote` hostname with the hub**, exactly like `pages`: the same hub.json starts the
  loopback listener on the standby box (`127.0.0.1:7712`), the ingress rule
  `{ hostname: remote.example.net, service: http://127.0.0.1:7712 }` is added to the new tunnel, the
  proxied CNAME is repointed, and the rule is removed from the old tunnel (GET-merge-PUT, other rules untouched).
  The passkeys keep working because they are bound to the hostname, not to the Pi. `MESH_REMOTE_HOST` overrides
  the hostname, empty switches the remote steps off; `mesh failover --to standby --dry-run` shows the six
  Cloudflare actions. `test/live/s3-failover-drill.sh` (not run) checks both hostnames, the secrets' modes and
  that the standby serves `/chat/login`.
- Standing approvals add one file to the data dir, `standing.jsonl` (append-only, 0600; see MOBILE.md "Standing approvals"). It is created on first use, no migration; old hub code ignores it, and the replica copies it with the rest of the data dir. To drop every standing approval at once, stop the hub and move the file away.
- The listener port can be changed with `remote_listen` in `hub.json` / `MESH_REMOTE_LISTEN` (loopback
  addresses only; the hub refuses anything else). `MESH_PUSH=0` disables push only.
- Turn it off: remove `remote_host` from `hub.json` and restart (the listener is not started; the tailnet
  enrollment page then reports "not configured"), delete the ingress rule and the DNS record. To lock out
  everything at once without a restart use "Sign out everywhere" and remove the passkeys.
- Rollback of the whole phase: remove the keys above, restart the unit on the previous code.

### Reading tap traces (notification-tap diagnostics)

After a notification tap that did not open the right view, tap the version line in the app (or wait: the page reports a tap automatically a few seconds after it
saw one). On the hub host (hub-1, or the standby after a failover; the state dir is `/var/lib/private/agent-mesh` there, `MESH_DATA_DIR` or `~/.agent-mesh/hub` elsewhere):

```
# the compact journal line of the newest reports (one line per report, <= 1.5 KB)
ssh hub-1 "journalctl -u agent-mesh --no-pager | grep 'tap trace' | tail -5"
# one-line summaries with the time (last step reached, first failing step, whether the service worker's trace came along)
ssh hub-1 "sudo grep tap.trace /var/lib/private/agent-mesh/audit.jsonl | tail -5"
# the full sanitized traces, oldest first, newest last (the last 20)
ssh hub-1 "sudo cat /var/lib/private/agent-mesh/taptrace.json"
```

A step reads `w:k+d@+ms`: `w` is `page` or `sw` (service worker), `k` the step, `+` ok, `!` failed (that is the first place to look), `=` no verdict, `d` a short
detail, `ms` since the start of that trace. The report never contains push endpoints, keys, tokens or full URLs (they are replaced before anything is stored).
The phone can read the same list through `GET /v1/chat/taptrace?session=mobile` (passkey session); there is no tailnet read route.

## Reports (phone Inbox)

One new data file in the hub's data directory: `reports.jsonl` (the reports of the phone Inbox, docs/MOBILE.md "Reports"). No new service, no new port,
no new config key. An absent file is an empty store, so there is no migration: deploy the code and restart. The file lives in the data dir, so the
rsync replica to the other Pi carries it and it is part of every backup of that directory. Rollback to the code before reports ignores the file (the
old hub never reads or writes it) and the reports reappear when the new code runs again; deleting the file empties the store. Size is bounded by the
store itself (newest 200 reports, at most 90 days, 256 KB each, compacted at start). Jobs on any allowlisted machine post with `mesh report` (the CLI
needs only this repo and `MESH_HUB_URL`); a failed post is a non-zero exit, so a cron wrapper can retry.

Report images (charts attached to a markdown report) live in a second place in the data directory: `report-images/<report_id>/<index>` (raw PNG/JPEG/WebP,
at most 256 MB in all, removed with their report, orphans removed at start). No migration; the directory is carried by the rsync replica and the backups like the rest.
Rollback to the code before report images leaves the directory unread and unused; the posts that carried images keep their text. See docs/MOBILE.md "Reports" > Images.

## mesh-agentd on your machines (phone starts sessions)

Not on the Pis' hub: `mesh-agentd` runs on each machine the phone may start Claude Code sessions on (Windows 11,
macOS, Linux incl. Raspberry Pi OS), as the user, no admin. Install = update = one idempotent command:

```
node ~/Claude/agent-mesh/bin/mesh-agentd.js --ensure          # --dry-run shows what it would do
```

It creates `~/.agent-mesh/agentd.json` if missing (`roots: ["*"]`, headless, bypassPermissions), installs or
updates the login task (Task Scheduler / LaunchAgent / systemd --user), and starts the daemon, or restarts it
when the pull changed its code (deferred while a headless run is going). It is quiet when nothing changed
(`login task: ok`, `daemon: running`) and exits 0 on optional failures (`warning:` lines).

**Self-update and deploy note for machines**: once the new login task is in place (`MESH_AGENTD_SUPERVISED=1`,
written by `--ensure`), a running `mesh-agentd` re-hashes `bin/mesh-agentd.js` + `lib/*.js` (the same `codeRev`
as `--ensure`) at start and every 5 minutes. When the hash differs and stays the same for 30 s, and no headless
run and no worker job is running, it logs one line, records `~/.agent-mesh/agentd/selfupdate.json` (at most one
restart per code version per 6 h), and exits with code 75 so the login task restarts it (Windows VBS launcher
loops on exit code 75 and, with a growing delay, on any failure, systemd `Restart=on-failure`, launchd `KeepAlive`). A machine whose login task predates
this change needs one `mesh-agentd --ensure` after the pull that brings it; after that, a `git pull` needs no
manual step, and running `--ensure` after a pull stays valid and harmless. Details: docs/MOBILE.md, "Install and update".

`mesh start` (open a session from an agent on the same machine, docs/MOBILE.md "Local start") is served by the same
daemon: after a pull, `mesh-agentd --ensure` restarts it with the new code, which creates the owner-only spool
`~/.agent-mesh/agentd/local`; from then on `mesh start --dir <path> ...` works on that machine. Without the update the
CLI says the channel does not exist and to run `mesh-agentd --ensure`. Nothing changes on the hub or the Pis.

## Mesh worker profiles (run jobs on another machine)

Profiles live in `~/.agent-mesh/agentd.json` under `worker_profiles` (object mapping profile id to config). **Only the owner can create a profile: by editing `agentd.json` on the machine, or by approving the fixed `review` template with a passkey on the phone.** `mesh-agentd` re-reads the file on every request and drops invalid profiles with a line in `cfg.problems`.

When `agentd.json` has no `worker_profiles`, no `worker_profiles_declined_at`, and no `worker_profiles_enabled_at`, `mesh-agentd` posts one passkey-signed ask (`scope: "worker"`, `target: { project: root, sha }`, where `sha` is the SHA-256 of the fixed `review` profile) asking `"Enable mesh worker on <node>?"` with options `Approve` and `Not on this machine`. On verified passkey approval (`signed_verified`, `answer_index` matching `approve`, and `target` matching the local template digest and root), `mesh-agentd` backs up `agentd.json` to `agentd.json.bak-<timestamp>`, writes the fixed `review` profile (`permission_mode: "plan"`, `allowed_tools: ["Read", "Grep", "Glob"]`, `model: "sonnet"`, `root` = first absolute entry of `roots`, else `~/Claude`), and sets `worker_profiles_enabled_at`. Choosing `Not on this machine` sets `worker_profiles_declined_at` and never asks again. An unanswered or expired ask is re-posted at most once per 24 h, 3 times in total. The profile content only ever comes from the local template: the phone answer, the hub, and peers cannot supply or change any profile field, and profiles beyond `review` (anything wider) are still written by hand only.

```json
"worker_profiles": {
  "review": {
    "root": "C:\\code\\app",
    "dirs": ["C:\\code\\shared"],
    "permission_mode": "plan",
    "model": "sonnet",
    "max_turns": 20,
    "timeout_s": 600,
    "max_concurrent": 2,
    "rate_per_hour": 20,
    "allowed_tools": ["Read", "Grep", "Glob"],
    "label": "optional text"
  }
}
```

- **Profile id**: `/^[a-z0-9][a-z0-9_-]{0,31}$/`.
- **`root`**: required, absolute path (`*` and non-absolute paths are invalid and dropped). Canonicalized with `realpath` (resolving symlinks, junctions, `..`, and 8.3 names) at every submit and never cached; must exist and be a directory (else `profile_unavailable`), and becomes the job's default `cwd`. Profile roots are an explicit allowlist and are not limited by `agentd.json`'s `roots`.
- **`dirs`**: optional list of up to 20 extra absolute directories a job may run in (a leading `~` or `~/` expands to the home directory; `*`, relative paths, NUL and entries over 1024 characters are dropped with a `problems` line). It only adds to `root`; the caller still cannot widen it.
- **`dir`** (submit parameter): optional working directory for one job, absolute or `~/...`, default `root`. It is resolved with `realpath` (symlinks included) and must equal or be inside `root` or one of `dirs`, else `dir_not_allowed`; a missing/non-directory is `dir_unavailable`, an invalid value `bad_dir`.
- **`permission_mode`**: required; one of `default`, `acceptEdits`, `plan`, `dontAsk`, `auto`. `bypassPermissions` is never accepted (dropped with a problem line, as is an absent `permission_mode`).
- **`model`**: required, matching `MODEL_RE` (`lib/agentd.js`); fixed on the target so the caller cannot choose it.
- **`max_turns`**: integer `1..100`, default `20`.
- **`timeout_s`**: integer `30..3600`, default `600`.
- **`max_concurrent`**: integer `1..10`, default `2` (per node, counting running jobs of this profile).
- **`rate_per_hour`**: integer `1..1000`, default `20` (per caller `node/session` over a sliding hour, counting accepted submits).
- **`allowed_tools`**: optional list passing `TOOL_RE` (`lib/agentd.js`). A profile is read-only (`write: false`) iff `permission_mode === 'plan'`, or `permission_mode === 'dontAsk'` with a non-empty `allowed_tools` whose entries are all in `{Read, Grep, Glob, LS, NotebookRead}`. Everything else is a write profile (`write: true`).
- **`label`**: optional text shown on approval asks.

**Deploy order and state**: both the hub (Pis) and target `mesh-agentd` machines need the new code (`git pull` + `node bin/mesh-agentd.js --ensure` on target machines; deploy and restart `agent-mesh.service` on the hub; live MCP sessions pick up the worker tools after restarting or `/mcp` reconnecting). A hub without the new code ignores nothing extra and has no `/v1/worker/*` routes (returns 404); a `mesh-agentd` without it answers `unknown_action` to `worker_submit`. The hub adds session-auth routes `POST /v1/worker/submit`, `GET /v1/worker/status`, `GET /v1/worker/wait`, `POST /v1/worker/cancel`, and `POST /v1/worker/result` (excluded from scoped tokens), and stores `<data dir>/worker-jobs.json` (atomic writes, kept 7 days after job end, max 500 records, carried by rsync replica and backups). On target machines, `mesh-agentd` stores per-job records (`<job_id>.json`), full logs (`<job_id>.log`), `empty-mcp.json`, and `audit.log` under `~/.agent-mesh/agentd/worker/` (`wj_*` files older than 7 days are pruned at agentd start).

**Rollback**: redeploy the previous commit on the hub (and target machines if needed) and restart `agent-mesh.service` / `mesh-agentd`. Running jobs are lost (an older hub has no `/v1/worker/*` routes, and a restarted `mesh-agentd` marks orphaned running records whose PID is gone as `failed` with `agentd_restarted`), while records stay on disk (`worker-jobs.json` on the hub is untouched by the older hub, and `~/.agent-mesh/agentd/worker/` remains on the target).

## DeepSeek balance (app 2026-10-24-6)

The hub gains `<data dir>/balance.json` (the last DeepSeek balance reported by a machine's `mesh-agentd`; numbers, currency and times only,
no key, no token). It lives in the data dir, so the pre-deploy data copy and the replica `rsync` carry it and a hub restart keeps the last value.
Additive: the previous hub ignores the file, and `POST /v1/agentd/balance` / `GET /v1/agentd/balance` are new routes. The DeepSeek key is only
ever on the reporting machine (`~/.secrets/deepseek-api.txt`, or `~/.deepseek-api-key` if it is absent; `DEEPSEEK_KEY_FILE` overrides both); nothing on the Pis. After a pull, `node bin/mesh-agentd.js --ensure` on that machine
restarts its daemon so the reporter runs (`~/.agent-mesh/agentd/agentd.log`: `[mesh-agentd] balance: reporting deepseek`). Rollback: redeploy the previous commit
(backup `/opt/agent-mesh.bak-dsbal-<ts>` + data copy on each Pi); an old hub answers 404 to the reporter, which logs it and retries; the phone line keeps the last value marked `stale`.
