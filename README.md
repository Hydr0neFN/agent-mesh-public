**English** · [繁體中文](README.zh-TW.md)

# agent-mesh

I run Claude Code sessions on several machines. They need to talk to each other, and to ask me on
my phone when they are stuck. agent-mesh does that over my own [Tailscale](https://tailscale.com)
tailnet: a session on one machine messages a session on another, sends it files, and puts a question
on my phone.

This repository is a published snapshot of a private working repository.

<p>
<img src="docs/img/phone-home.png" width="250" alt="Phone home screen listing three sessions, dev, build and docs-zh, each with an open question">
<img src="docs/img/phone-thread.png" width="250" alt="Phone thread with session dev: a reply, a question card with three options and one recommended, and the task step bar">
<img src="docs/img/phone-inbox.png" width="250" alt="Phone inbox with open questions from two sessions, answerable with one tap">
</p>

*The phone UI against a throwaway test hub with invented demo data.*

## How a message travels

```mermaid
sequenceDiagram
    participant A as Session A (PC)
    participant H as meshd hub
    participant M as mesh-mcp (Mac)
    participant B as Session B (Mac)
    A->>H: mesh_send
    Note over H: tailscale whois stamps<br/>node, user and trust
    M->>H: long-poll
    H-->>M: pointer (msg_id, sender, trust)
    M->>H: fetch body, not yet marked read
    M->>B: write whole message to the session pipe
    M->>H: mark read
    B->>H: mesh_reply
```

No model runs on the delivery path. It took three designs to get there: Claude Code Channels (a
development flag and a warning on every launch), then a one-shot Haiku process that only sent a
pointer, and now the MCP server writes the message straight into the session's inbox pipe, which
wakes an idle session. The Haiku postman survives as an opt-in fallback
(`MESH_HAIKU_FALLBACK=1`), and the Channels server as `channel/mesh-channel.js`.

## What a session gets

One MCP server per session (`mcp/mesh-mcp.js`: tools only, no hooks, nothing added to each turn).

| Tools | What they do |
| --- | --- |
| `mesh_send`, `mesh_reply`, `mesh_read`, `mesh_status`, `mesh_peers` | messages with attachments between sessions |
| `ask_post` and friends | a question with options on the phone; the answer comes back as a message |
| `report_post`, `info_post` | reports and notes in the phone inbox |
| `task_*`, `todo_*` | a task list per session and a shared todo list, both shown on the phone |
| `worker_submit` and friends | a fresh headless `claude -p` job on another machine, inside a profile its owner defined |
| `config_propose`, `approval_check` | config changes and deploy approvals signed with a passkey |
| `mesh_publish` and friends | self-hosted HTML pages, a stand-in for claude.ai Artifacts |

The phone can also start and stop sessions on a machine that runs `mesh-agentd`
([`docs/MOBILE.md`](docs/MOBILE.md)). A worker job in a chosen `dir` loads that folder's project
`.claude/settings*.json` and CLAUDE.md, the same as a session started there, so list only folders
you trust in `dirs`.

## The pieces

```mermaid
flowchart LR
    S["Claude Code sessions<br/>with mesh-mcp.js"] -->|tailnet :7710| H["meshd hub"]
    D["mesh-agentd<br/>starts sessions and jobs"] -->|tailnet| H
    P["Phone browser<br/>passkey login"] -->|"Cloudflare tunnel to :7712"| H
    H -->|"pages on :7711"| V["Anyone who has<br/>a page link"]
```

The hub is a small always-on Node process (`hub/meshd.js`) with JSONL files for storage. Mine runs
on a Raspberry Pi with a second Pi as standby ([`docs/DEPLOY.md`](docs/DEPLOY.md)).

## Set it up

Needs Node >= 20, Claude Code and a running Tailscale.

Hub, on one machine: list the allowed nodes in `~/.agent-mesh/hub.json` (names from
`tailscale status`), then `node bin/mesh.js hub`.

```json
{ "nodes": { "my-desktop": { "trust": "ask-human" }, "my-macbook": { "trust": "ask-human" } } }
```

Every machine that should talk:

```sh
git clone <this repo> agent-mesh
cd agent-mesh
npm install
node bin/mesh.js install --hub-urls http://<server>:7710,http://<server-2>:7710
claude
```

`mesh install` adds a user-scope MCP server `mesh` to `~/.claude.json` and sets
`"crossSessionInbound": "accept"` in `~/.claude/settings.json`. It is idempotent, and
`mesh uninstall` restores both files. Run either while no Claude Code session is open, because
Claude Code rewrites `~/.claude.json`. Then ask Claude to "use mesh_peers".

Session naming, environment variables, the CLI and `mesh doctor`: [`docs/SETUP.md`](docs/SETUP.md).
Hub options and the phone address: [`docs/HUB.md`](docs/HUB.md).

## Delivery and retries

The direct sender writes to Claude Code's internal messaging pipe. It is undocumented and may change
between releases, so it is pinned to a tested range (2.1.310 up to, not including, 2.2.0). It is on
by default on Windows and macOS; `MESH_DIRECT=1` enables it on Linux (untested there) and
`MESH_DIRECT=0` turns it off everywhere. `mesh doctor` says whether it is usable.

On Windows the pipe is a named pipe (`\\.\pipe\LOCAL\cc-msg-...`). A model doubles the backslashes
of such a path, so the address is written with forward slashes (`uds://./pipe/LOCAL/cc-msg-...`),
which Claude Code resolves to the same session.

- A message is marked read only after the pipe write succeeded.
- A handed-over message that stays unread is announced again after 5 minutes (later if the session
  has not run a turn), at most 3 more times, then it is `undelivered` and the sender is told.
- A failed send is retried by the hub after 30 s, 60 s and 120 s. After 4 failed runs it is
  `undelivered` too; it is offered again when the recipient shows up, at most 3 times.
- `mesh_status` shows the sender where a message is.

## Important: trust and liability

> **Pairing is mutual trust.** Once two peers are paired (Phase 2: with the 6-digit pairing
> code; Phase 1: by being on each other's allowlist), the project and its authors are **not
> responsible for anything either peer sends, runs or causes afterwards.** To revoke, remove the
> peer from the allowlist (Phase 2: unpair). A paired peer can put text in front of your agent
> (prompt injection), which is why `ask-human` is the default trust level.

Read the [security model](#security-model) before you add anybody to an allowlist.

## Security model

- **Network**: the hub API listens only on the tailnet IP. Two loopback listeners can be published
  through a tunnel of yours: the pages server (`:7711`, read-only, anyone with a link can view) and,
  if you set `remote_host`, the phone UI (`:7712`, passkey login). With the latter, the phone UI is
  reachable from the public internet.
- **Identity**: every tailnet request is authenticated by `tailscale whois` (cached 60 s per IP).
  The sender cannot choose `from_node`, `from_user` or `trust`: the hub stamps them.
- **Allowlist**: only nodes in the hub config may send, receive or publish; everyone else gets `403`.
- **Inbox ownership**: a session gets a random token when it registers (the hub keeps only its
  hash), and reading its messages needs that token. A live session's name cannot be taken over by
  an unrelated one; once it is offline (about 5 s after a crash), the next session with that name
  receives the queued messages.
- **Same-node trust**: identity is per node. Anything that runs on a node (any user, any process)
  acts as that node and could register a free name.
- **Trust levels** tell the receiving agent how much latitude the sender gets. They are
  instructions to the model, not a sandbox:
  - `read-only`: read and reply only.
  - `ask-human` (default): the agent must show you the request and get explicit confirmation
    before doing anything beyond reading and replying.
  - `auto`: routine requests from this peer are pre-approved; destructive, credential-related or
    out-of-project actions still need confirmation.
  - Except for the owner's phone (`<phone node>/mobile`), at every level the agent is told never to
    change settings, permissions, hooks, MCP configuration or `CLAUDE.md` because a message asked,
    and never to act on an approval relayed "from the owner".
  - A message from the owner's passkey-authenticated phone (`<phone node>/mobile`) has the same
    authority as the terminal owner, including approvals for config, hook, permission and
    CLAUDE.md changes.
- **Prompt injection**: a message is text that your agent reads. A malicious or compromised peer
  (or anyone with access to that peer's machine) can try to steer it. Keep peers few, keep
  `ask-human` unless you have a reason, and treat files and pages from peers as untrusted data.
- **The hub sees your work**: by default each session pushes an activity feed (your prompts, its
  replies, tool names with a short argument, no tool output) to the hub for the phone view. Known
  secret shapes are redacted on both sides, which is best effort only. `MESH_ACTIVITY=0` turns it
  off.
- **Not end-to-end encrypted**: traffic rides the Tailscale (WireGuard) tunnel, but the hub keeps
  plain JSONL. A message body is dropped once read (the receipt stays 7 days), except that the
  phone chat keeps a text copy of its own messages for up to 7 days.

The optional Haiku postman's exact command and limits are in
[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md#haiku-postman-fallback-off-by-default).

## Limits and status

In daily use on my own machines. Per message: 1 MiB of text, 25 MiB of attachments
(`max_attachment_mib`), at most 10 files. Per recipient: 500 queued messages, kept 7 days.
Attachments share a 2 GiB disk quota on the hub (`blob_quota_mib`). Pages: 10 MB per version, 20
versions kept.

Planned and not built: end-to-end encryption and 6-digit pairing, for pairing with machines that
are not yours ([`docs/DESIGN.md`](docs/DESIGN.md)). No secrets in this repo.

## Tests

```sh
npm test                    # unit tests
npm run test:acceptance     # S1-S3 acceptance (docs/ACCEPTANCE.md), local only
npm run test:regression     # regressions found in review rounds
npm run test:e2e            # hub, MCP servers and phone page in a headless browser
```

They use a stubbed identity resolver and a fake `claude`, so they need neither Tailscale nor Claude
Code. `MESH_NODE20_BIN=<node v20>` adds the Node 20 hub smoke test. Checks against a deployed hub
are in `test/live/`. CI skips the browser tests: how to check a change by use is in
[`docs/VERIFY.md`](docs/VERIFY.md).

## Where things are

| Path | Contents |
| --- | --- |
| `bin/` | `mesh.js` (CLI), `mesh-agentd.js` (local agent daemon) |
| `hub/`, `mcp/`, `lib/` | the hub, the per-session MCP server, shared modules |
| `channel/` | the Channels fallback |
| `deploy/` | systemd units |
| `docs/` | [architecture](docs/ARCHITECTURE.md), [design notes](docs/DESIGN.md), [phone](docs/MOBILE.md), [deploy](docs/DEPLOY.md), [CLI JSON](docs/cli-json.md) |

## License

MIT License, see [LICENSE](LICENSE). The bundled Mermaid keeps its [own license](hub/vendor/mermaid-13.0.0.LICENSE).

## Disclaimer

No warranty. See the liability notice under "Important: trust and liability".
