# Verify a change by use

CI runs the fast tests only. It has no `playwright-core`, so every `*-browser` test skips itself there. A green CI says
nothing about the phone page in a browser. CI does not run `test:e2e` either.
Use this recipe for a change to the phone page, the hub API, session start or `mesh-agentd`. Skip it for docs, comments and test-only changes.

## 1. Run the screens you changed

`npm install` first (it brings `playwright-core`). Chrome must be installed; else set `CHROME_PATH`. Run the matching
files one by one with `node --test <file>`, with a time limit.

| Changed area | Test file | Screenshots | Time (Mac) |
| --- | --- | --- | --- |
| New session form, attachments | `test/new-session-attachments-browser.test.js` | `NSA_SHOTS=<dir>` | 5 s |
| Attachment viewer | `test/attachment-viewer-browser.test.js` | `SHOTS_DIR=<dir>` | 40 s |
| Todos, questions | `test/todo-questions-browser.test.js` | `TQ_SHOTS=<dir>` | 90 s |
| Diagrams | `test/mermaid-browser.test.js` | `MMD_SHOTS=<dir>` | over 3 min |
| Signed cards | `test/signed-card-browser.test.js` | | 6 s |
| Config page | `test/config-page-browser.test.js` | | 7 s |
| Login return | `test/login-return-browser.test.js` | | 40 s |
| General phone layout | `test/phone-ux-browser.test.js` | | 20 s |
| Hub API, session start, `mesh-agentd` (real hub, fake `claude`) | `npm run test:e2e` | | 50 s |
| Typing, draft text | `test/typing-stability-browser.test.js` | | 15 s |

- A skipped test is not a pass: report it as not tested. WebKit cases need `npx playwright-core install webkit`, diagrams
  need `openssl`, and signed cards and the config page need Python `cryptography` and the owner's config broker script.
- Known failure on master (2026-12-24): `typing-stability-browser` C2 (a). Compare with master before you call another
  failure old.
- No test drives the changed screen: extend the nearest file above (fake hub, phone size) and add a screenshot.
- Look at each screenshot. Check cut-off text, overlap, disabled buttons and zh-TW text.

## 2. Try to break it

Pick the cases that fit the change, and drive them in the browser test or in a test with a real hub
(`test/start-attachments.test.js` shows one):

- The request fails, times out or answers late. Typed text and attachments must stay.
- The user taps twice, goes Back, or changes the folder while a request runs.
- The hub restarts while a request runs.
- The hub is new and `mesh-agentd` is old. The page must show a clear refusal; nothing may be dropped in silence.
- Input is empty, too large, over the count limit, or has zh-TW and spaces in a file name.

## 3. After a deploy

A deploy needs the owner's approval; this recipe gives none. After it, check:

- `agent-mesh.service` is active, with no restarts and no errors in its journal.
- `SW_VERSION` in the installed `hub/chat.js` is the new one.
- Each machine's `mesh-agentd` is current. First check that `git rev-parse HEAD` in the main checkout is the deployed
  commit; the next command cannot see a checkout that was not pulled. Then run `node bin/mesh-agentd.js --ensure --dry-run`
  there: a line with `would`, `deferred` or `warning` means not confirmed. Never run `--ensure` in a worktree: it points the login task and the
  `mesh` command at that worktree. Without `--dry-run` it installs and restarts, so it is part of the approved deploy.
- On a Mac, `launchctl print gui/$(id -u)/com.agent-mesh.agentd` must show `state = running`.
- One real use of the feature on the iPhone. Only the owner can do this one.

## 4. Report

Give the screens driven, the break cases tried with their results, the screenshots, and what was not tested.
