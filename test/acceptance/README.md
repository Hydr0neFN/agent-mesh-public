# Acceptance tests (docs/ACCEPTANCE.md)

Written before the implementation; they fail until it exists. Interface they test against:
[`INTERFACE.md`](INTERFACE.md).

Run: `node --test "test/acceptance/*.test.js"` (proposed npm script `test:acceptance`).
Optional: `MESH_NODE20_BIN=<path to node v20>` enables the Node 20 hub smoke test.
Live scripts (`test/live/`) are run by hand after deploy; `--execute` marks the mutating ones.

Everything runs on 127.0.0.1 with random ports, temp dirs and the stubbed identity from
`test/helpers.js` (per-node HTTP proxies set `x-test-node`). Subprocesses get a temp HOME; the
postman is a recording fake (`MESH_CLAUDE_BIN`). Nothing touches `~/.claude`, `~/.agent-mesh`,
the tailnet or Cloudflare.

| Item | Tests (file: test name) / script |
| --- | --- |
| S1.1 | s1-install: `S1.1 install registers ...`, `S1.1 install is idempotent ...`, `S1.1 uninstall reverts ...`, `S1.1 install creates missing ...`, `S1.1 install refuses to clobber ...`; live: s1-two-machine.sh (install state) |
| S1.2 | s1-session: `S1.2 a session registers as <node>/<MESH_SESSION> ...`, `S1.2 without MESH_SESSION ...`, `S1.2 closing a session marks it offline within 60 s`, `S1.2 a killed session ...`; live: s1-two-machine.sh (plain launch, offline) |
| S1.3 | s1-messaging: `S1.3 hub stamps from_node/...`, `S1.3 sending to an unknown session or a non-allowlisted node ...` |
| S1.4 | s1-messaging: `S1.4/S1.5/S1.11 idle receiver is woken within 60 s ...` |
| S1.5 | s1-messaging: `S1.4/S1.5/S1.11 ...` (postman argv contract), `S1.5 postman stdout/stderr never reach ...` |
| S1.6 | s1-messaging: `S1.6/S1.11/S1.13 mesh_read returns body ...`, `S1.6 only the addressed session can read ...` |
| S1.7 | s1-messaging: `S1.7 mesh_reply reaches the original sender ...` |
| S1.8 | s1-messaging: `S1.8/S1.10 receipt queued -> notified -> read ...`, `S1.7 ...` (receipt on the reply) |
| S1.9 | s1-renotify-limits: `S1.9 unread notified message ...`, `S1.9 a message read promptly is not re-notified`, `S1.9 default re-notify interval is 5 minutes ...` |
| S1.10 | s1-messaging: `S1.8/S1.10 ...` (next session start), `S1.10 a message nobody reads expires ...`; s3-local: drill (queued across hub moves) |
| S1.11 | s1-session: `S1.12/S1.11 plain MCP server ...` (instructions); s1-messaging: `S1.4/S1.5/S1.11 ...` (trust in pointer), `S1.3 ...` / `S1.6/S1.11/S1.13 ...` (trust in mesh_read) |
| S1.12 | s1-session: `S1.12/S1.11 plain MCP server ...`, `S1.12 no notifications are pushed ...`; s1-install: `S1.1 install registers ...` (no hooks added) |
| S1.13 | s1-renotify-limits: `S1.13 limits: text 1 MiB; files 25 MiB ...`, `S1.13 at most 20 notifications ...`; s1-messaging: `S1.13 hostile attachment names ...`, `S1.6/S1.11/S1.13 ...` |
| S1.14 | s1-session: `S1.14 package.json allows Node 20 ...`, `S1.14 hub process starts and serves under Node 20` (needs `MESH_NODE20_BIN`), `S1.14 suite runs on a supported desktop OS ...`; live: s1-two-machine.sh (macOS side) |
| S1.15 | live: `test/live/s1-two-machine.sh` (+ `mesh-probe.mjs converse`) |
| S2.1 | s2-pages: `S2.1 mesh_publish creates a page ...` |
| S2.2 | s2-pages: `S2.2 /p/<id>/ serves the latest version ...`, `S2.2 unknown ids and every directory-ish path are 404 ...`; live: s3-deploy-check.sh |
| S2.3 | s2-pages: `S2.3 the public server is read-only ...`, `S2.3 publishing requires an allowlisted tailnet node ...`; s3-local: `S3.1 node hub/meshd.js starts the read-only pages server ...`; live: s3-deploy-check.sh |
| S2.4 | s2-pages: `S2.4 a page can be updated ...` |
| S2.5 | s2-pages: `S2.5 security headers ...`, `S2.5 path traversal is impossible ...`; live: s3-deploy-check.sh (`PAGE_ID=`) |
| S2.6 | s2-pages: `S2.6 10 MB per version ...`, `S2.6 only the last 20 versions are kept`, `S2.6 mesh_pages lists ... mesh_unpublish deletes ...`, `S2 pages survive a hub restart` |
| S3.1 | live: `s3-deploy-check.sh check`; s3-local: `S3.1 hub.listenPages only binds loopback`, `S3.1 node hub/meshd.js starts ...`, `S3.1 the hub process refuses a non-loopback ...`, `S3.1 MESH_PAGES_LISTEN defaults to 127.0.0.1:7711` |
| S3.2 | live: `s3-deploy-check.sh snapshot <dir>` before deploy, `check <dir>` after (ingress byte-identical, rule, proxied DNS) |
| S3.3 | live: `s3-deploy-check.sh check <dir>` (services before/after), also in the drill and rollback scripts |
| S3.4 | live: `s3-deploy-check.sh check` (standby installed/disabled/inactive, replica age <= 1 h, pages+queue+config present, tailnet source); s3-local: drill (copied data dir works) |
| S3.5 | live: `s3-failover-drill.sh` (dry-run plans) / `--execute` (primary -> standby -> primary, page + queued message survive, ingress byte-identical, services up); s3-local: `S3.5 drill (simulated) ...`, `S3.5 a running session switches ...`, `S3.5 mesh failover --to standby/primary --dry-run ...`, `S3.5 mesh failover rejects ...` |
| S3.6 | live: `s3-rollback.sh` / `--execute`; s3-local: `S3.6 rollback is one documented command` |
