**English** · [繁體中文](SETUP.zh-TW.md)

# Install and client configuration

Set up one machine so its Claude Code sessions can use mesh. The hub side is in
[`HUB.md`](HUB.md); the internals are in [`ARCHITECTURE.md`](ARCHITECTURE.md).

## Install (each machine)

Requires Node >= 20, Claude Code and a running Tailscale.

```sh
git clone <this repo> agent-mesh
cd agent-mesh
npm install
node bin/mesh.js install --hub-urls http://<server>:7710,http://<server-2>:7710
```

`mesh install` adds a user-scope MCP server `mesh` to `~/.claude.json` and sets
`"crossSessionInbound": "accept"` in `~/.claude/settings.json` (so a mesh delivery can reach the
session). Nothing else: no hooks, no project files. It is idempotent; `mesh uninstall` restores
both files. Run it while no Claude Code session is open (Claude Code rewrites `~/.claude.json`).
`--settings <path>` / `--claude-config <path>` point it at other files.

`--hub-urls` is written to `~/.agent-mesh/config.json` (`hub_urls`, ordered: primary first; clients
fail over and fail back on their own). `MESH_HUB_URLS` in the environment overrides it.

Then start Claude Code as usual, no flags:

```sh
claude
```

## `mesh doctor`

`mesh doctor` is a read-only check: it prints the effective `crossSessionInbound` and the settings
file that set it, whether the direct sender is usable, the delivery mode and fallback toggles, and
the running Claude Code version.

Nodes whose effective `crossSessionInbound` is not `accept` hold every mesh delivery for the
owner's approval; that is Claude Code's design, not a mesh bug, so either fix the setting
(`mesh install` again) or approve each hold. The direct sender writes to Claude Code's internal
messaging pipe, which is undocumented and may change between Claude Code releases, so it is pinned
to a tested version range; outside it direct sends may fail, and with the Haiku fallback off (the
default) messages stay queued and become `undelivered` after 4 failed runs
(`MESH_HAIKU_FALLBACK=1` restores the Haiku postman).
`MESH_DIRECT=0` disables it everywhere; it is on by default on Windows and macOS, and
`MESH_DIRECT=1` enables it on Linux (untested there); on the hub config, `unread_notice_min`
(default 10, `0` or less = off) sets when the phone gets the "not read yet" notice.

## Session name

The session registers as `<tailscale-node>/<name>`. The name is `MESH_SESSION` if set, otherwise
the Claude Code session's own name if it has one (set with `/rename` or `--name`; spaces become
`-`; a `/rename` while running moves the session to the new name and its queued messages with it),
otherwise the project directory name (if another live session on this node already holds the name,
it is the name plus the first 8 characters of the session id). Messages for a name wait on the hub
while no session holds it and are delivered to the next session that starts with it.

Ask Claude to "use mesh_peers" to see who is around and "mesh_send to mac/build: ...".

## Attachments

Attachments (`files`, any type, 25 MiB per message, text limited to 1 MiB, file names sanitized)
are saved to `~/.agent-mesh/inbox/<msg_id>/` by `mesh_read` or before an inline delivery.

| Variable (MCP server) | Meaning | Default |
| --- | --- | --- |
| `MESH_HUB_URLS` | ordered hub URLs, comma-separated | `hub_urls` in `~/.agent-mesh/config.json` |
| `MESH_SESSION` | session name | Claude Code session name, else project directory name |
| `MESH_HOME` | state root | `~/.agent-mesh` |
| `MESH_CLAUDE_BIN` | `claude` executable for the postman | `claude` |
| `MESH_RENOTIFY_MS` | re-notify interval | `300000` (5 min) |
| `MESH_POLL_WAIT_S` | hub long-poll wait | `25` |
| `MESH_DIRECT_TRIES` | direct pipe attempts before the message stays queued (or the Haiku fallback when on) (1..6; backoff 1 s, then 3 s) | 3 |
| `MESH_DIRECT` | `0` = never use the direct pipe sender, `1` = also on Linux (untested) | on for Windows and macOS |
| `MESH_DELIVERY` | `inline` = the pipe carries the whole message; `pointer` = short wake line, the session calls `mesh_read` | `inline` |
| `MESH_HAIKU_FALLBACK` | `1`/`true` = run the Haiku postman after the direct sends fail | off |
| `MESH_INLINE_MAX` | max chars of an inline body before it is truncated (1000..190000) | `32768` |

## CLI

```sh
node bin/mesh.js install | uninstall [--settings <path>] [--claude-config <path>]
node bin/mesh.js failover --to primary|standby [--dry-run]
node bin/mesh.js rollback [--yes]
MESH_HUB_URL=http://100.x.y.z:7710 node bin/mesh.js peers
MESH_HUB_URL=http://100.x.y.z:7710 node bin/mesh.js send mac/build "please run the macOS tests" --file ./build.log
node bin/mesh.js start --dir ~/code/app --name Nightly --prompt @prompt.txt     # see below
```

## Open a session from an agent: `mesh start`

`mesh start` asks the **local** `mesh-agentd` (same machine, same OS user) to open a Claude Code
session, exactly as the phone's Start does, but without the hub and without a passkey. The session
gets a clean environment, its own terminal window, the prompt in its spec file (never on a command
line), and shows up in the phone's session list.

```sh
mesh start --dir C:\Users\me\proj --name Refactor --prompt @prompt.txt      # window (default) on a desktop
mesh start --dir ~/proj --prompt "run the tests" --mode headless --model sonnet
# started 3f9c0a17d2b4e581 (window) in C:\Users\me\proj  claude_session=...  title=<phone emoji> Refactor
```

`--prompt @file` reads the prompt from a file (prefer it: an inline prompt is visible in this
command's own argv). The directory must be inside the roots of `~/.agent-mesh/agentd.json`; name,
mode and model are validated by the agentd like the phone's. Needs `mesh-agentd` running
(`mesh-agentd --ensure`). Agents open Claude sessions with `mesh start`, never raw `wt`/`start`
(inherited CLAUDE_CODE_* env, `;` splitting, invisible to the phone). Design and security model:
[`MOBILE.md`](MOBILE.md), "Local start".

### Letting other agents run jobs here

If `mesh-agentd` is running on this machine, you can let paired agents on other machines run scoped
headless `claude -p` jobs here via `worker_submit` without disturbing your interactive sessions.
**Only the owner can create a profile: by editing `~/.agent-mesh/agentd.json` on the machine, or by
approving the fixed `review` template with a passkey on the phone** (see [`DEPLOY.md`](DEPLOY.md),
"Mesh worker profiles", for every field, default, and range). `root` must be an absolute path.
`dirs` optionally lists extra absolute directories a job may run in (leading `~` is expanded; `*` is
never allowed), and `worker_submit` accepts an optional `dir` inside `root` or one of `dirs`
(default: `root`).
A job in a chosen dir loads that folder's project `.claude/settings*.json` and CLAUDE.md,
the same as a session started there; list only folders you trust in `dirs`.

When `agentd.json` has no `worker_profiles`, no `worker_profiles_declined_at`, and no
`worker_profiles_enabled_at`, `mesh-agentd` posts one passkey-signed ask (`"Enable mesh worker on
<node>?"` with options `Approve` and `Not on this machine`; re-posted at most once per 24 h, 3 times
in total if unanswered or expired). Approving with a passkey backs up `agentd.json` to
`agentd.json.bak-<timestamp>`, writes the fixed `review` profile below (`root` = the first absolute
entry of `roots`, else `~/Claude`), and sets `worker_profiles_enabled_at`; choosing `Not on this
machine` sets `worker_profiles_declined_at` and never asks again. The profile content only ever
comes from the local template (the phone answer, the hub, and peers cannot supply or change any
profile field); profiles beyond `review` (anything wider) are still written by hand only.

Example read-only `review` profile (auto-runs for `trust: auto` callers; asks on the phone for
`ask-human` callers):

```json
"worker_profiles": {
  "review": {
    "root": "/home/me/code/app",
    "permission_mode": "plan",
    "model": "sonnet",
    "allowed_tools": ["Read", "Grep", "Glob"]
  }
}
```

From another session, an agent submits a job with `worker_submit {node: "<this-node>", profile:
"review", task: "check why tests fail on X"}` (an optional `dir` picks the working directory). It gets `{job_id, status}` right away (`running` or
`pending_approval`), and the final output (up to 8 KB plus the full log path on this machine)
arrives later as a mesh message from `<this-node>/worker` (or as a phone report if the caller
session is gone), or can be checked with `worker_status` / `worker_wait` / `worker_cancel`.
