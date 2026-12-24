[English](ARCHITECTURE.md) · **繁體中文**

# 架構與訊息投遞

一則訊息怎麼在兩個 Claude Code session 之間傳遞、每個行程各自負責什麼、session 拿到哪些工具。安裝設定看 [`SETUP.md`](SETUP.md)；hub 看 [`HUB.md`](HUB.md)。

## 元件

- `hub/meshd.js` 是常駐的小型信箱（哪台機器都能跑；Pi 上的部署方式在 [`DEPLOY.md`](DEPLOY.md)）。每個請求都用呼叫者的 Tailscale 身分驗證，訊息蓋上該身分（`from_node`、`from_user`、
  `from_session`、`trust`），存成 JSONL（store-and-forward，TTL 7 天），並追蹤每則訊息的狀態：
  `queued` -> `notified` -> `read`（或 `undelivered` / `expired`）。
- `mcp/mesh-mcp.js` 是每個 session 各一個的 MCP server（只有工具：沒有 channel、沒有 hook，每一輪也不會多塞東西）。Claude Code 啟動它時會帶上該 session 的 `CLAUDE_CODE_SESSION_ID` 和
  `CLAUDE_CODE_MESSAGING_SOCKET`；它把 session 登記成 `<tailscale-node>/<session-name>`，向 hub
  長輪詢拿 **pointer**（msg_id、寄件者、trust），再自己去把訊息寫進 session 的本機 pipe。
- `channel/mesh-channel.js` 是舊的 Channels 版本，留著當備援（見下文）。
- `bin/mesh.js` 是 CLI；`bin/mesh-agentd.js` 是本機的 agent daemon（`mesh start`）。

## 投遞路徑

拿到 pointer 後，MCP server 寫的是**直接 pipe** 訊息（Claude Code 內部的 messaging socket）：不會喚起模型，整則訊息原樣送達，文字加上 `[imageN]`/`[fileN] <local inbox path>` 那些行，附件則是先從 hub 下載完才寫。

定址時先試 `uds:<它的 CLAUDE_CODE_MESSAGING_SOCKET>`，寫入回報失敗才改用名字（名字來自
`claude agents --json`，而且同一個名字不能還有別的活 session）。直接送出重試 `MESH_DIRECT_TRIES`
次仍失敗，訊息就留在佇列；hub 會退避重試，失敗滿 4 次標成 `undelivered`。

Windows 上這個 socket 是 named pipe，所以路徑改寫成斜線版（見 README）。整則訊息走 pipe 時，寫入成功才算已讀。`mesh_read` 留給 pointer 模式（`MESH_DELIVERY=pointer`）、被截斷的內容和
Haiku fallback；hub 只會把內容交給訊息指定的那個 session。

hub 另外也提供 **mesh pages**（自架的 HTML 成品，見 [`HUB.md`](HUB.md)）。

## Haiku postman（備援，預設關閉）

設了 `MESH_HAIKU_FALLBACK=1` 之後，直接送出失敗時會跑一次性的 `claude -p --model haiku`，不掛任何 MCP server（`--strict-mcp-config` 加一份空 config）、關掉 hook，只留 `SendMessage` 工具。它送一行 `[agent-mesh] New message <msg_id> from mac/alice (trust: ask-human) ...` 進 session，
session 閒著也會被叫醒；醒來再用 `mesh_read` 讀內容。

只有 postman 的 stream-json 裡 `SendMessage` 工具結果寫 `"success": true` 才算送達，exit code
不算數。postman 的輸出只拿來找這個結果，不會給任何 session 看。沒有 socket、名字又不唯一的
session 叫不醒：訊息留在佇列，該 session 下一次呼叫 mesh 工具時，結果裡會列出它（`pending`）。

實際指令是 `claude -p --model haiku --strict-mcp-config --mcp-config <empty>
--settings {"disableAllHooks": true} --tools SendMessage --allowedTools SendMessage
--output-format stream-json --verbose`，prompt 從 stdin 進去，在 `~/.agent-mesh/postman/` 底下的空目錄跑，不帶 session 的環境身分。prompt 裡只有 msg_id、寄件者位址和信任等級，沒有訊息內容。
stdout 只在記憶體裡解析 SendMessage 的結果，解析完就丟；stderr 直接丟掉。每個 session 每分鐘最多 20 個 pointer，其餘留在佇列。MCP session 的 `from_session` 要帶得出該 session 的 token，hub
才會蓋上；沒帶 token 的不採計（訊息只顯示節點）。

直接寫入那條路會把（不可信的）內容帶過本機的 messaging pipe；外層的包裝文字會先經過清理，agent 可以拿內容做什麼，仍然照原本的信任規則。

## 工具

`mesh_send {to, text, files?, notify?}`、`mesh_read {msg_id}`、`mesh_reply {msg_id, text, files?,
notify?}`、`mesh_status {msg_id}`、`mesh_peers`、`mesh_publish {html, title, files?, page_id?}`、
`mesh_pages`、`mesh_unpublish {page_id}`。

`mesh_send` / `mesh_reply` 預設就會列出、也能直接呼叫：要傳訊息給另一台機器上的 session 就用
`mesh_send`（同一台機器上的 session 也可以用 SendMessage）。`MESH_SEND_TOOLS=0` 會把這兩個工具藏起來；`MESH_LEGACY_SEND_TOOLS=1` 是舊的開關，現在沒有作用。

`to` 裡 session 那一段比對時不分大小寫（完全相同的優先；兩個活 session 只有大小寫不同時回 409
`ambiguous`；名字不認得時回 404 `unknown_recipient`，附上「did you mean」清單）。

`mesh-agentd --ensure` 也會裝一個 `mesh` shim（`~/.local/bin/mesh`，Windows 上是 `mesh.cmd`；既有的檔案只要不是我們的 shim 就絕不覆蓋），所以任何 shell 都能直接用 `mesh send` /
`mesh peers`。

Task list 工具：`task_list`、`task_set`、`task_add`、`task_update`、`task_done`、
`task_handoff {to}`（每個 session 一份清單，手機上看得到；見 [`DESIGN.md`](DESIGN.md) 的 Task
lists）。

Worker 工具（僅限一般 session，不包含 scoped token）：`worker_submit {node, profile, task,
request_id?, dir?}`、`worker_status {job_id}`、`worker_wait {job_id, timeout?}`、`worker_cancel {job_id}`
（見下文）。

## Worker jobs（在另一台機器上跑任務）

`worker_submit` 透過目標機器的 `mesh-agentd`，在主人核可的 profile（`~/.agent-mesh/agentd.json`
的 `worker_profiles`）裡啟動一個全新的 headless `claude -p` 來執行任務，不用傳訊打擾其他不相干、正在執行的
session。只有主人能建立 profile：在本機編輯 `agentd.json`，或在手機上用 passkey 同意固定的
`review` 範本。

```
caller session -> mesh-mcp.js (worker_submit {node, profile, task})
                    |
                    v  POST /v1/worker/submit
                  hub (hub/worker.js)
                    |
                    +--> [需要同意時] 手機詢問卡 (from_agent: worker-gate)
                    |      Approve -> 給 30 分鐘授權，改帶 approved: 'ask' 重送
                    |
                    v  control.submit (worker_submit)
                  target mesh-agentd (lib/worker.js)
                    |  正規化 root、檢查上限、啟動 claude -p (stdin 傳 task、空 MCP)
                    v
                  <agentd home>/worker/<job_id>.log
                    |
                    v  POST /v1/worker/result (重試直到 2xx)
                  hub -> 用 <target>/worker 身分寄 mesh 訊息給 caller
                         (caller 不在了則改發手機 report)
```

- **審核閘門**：hub 管授權與手機詢問，目標機器的 `mesh-agentd` 則是最終把關點，只要 profile
  或呼叫端信任等級不允許就會直接擋下：

  | Profile | 呼叫端信任等級 | 審核方式 |
  | --- | --- | --- |
  | 唯讀（`write: false`） | `auto` | 直接自動執行（`approved: 'auto'`），不跳手機詢問 |
  | 可寫入（`write: true`） | `auto` 或 `ask-human` | 跳手機詢問卡；點 **Approve** 會為 `(caller node, session, epoch) + target + profile` 建立 30 分鐘授權 |
  | 唯讀（`write: false`） | `ask-human` | 跳手機詢問卡（Approve 同樣給 30 分鐘授權） |
  | 任何 | `read-only` | 一律拒絕（hub 回 `403 trust_read_only`，`mesh-agentd` 回 `trust_read_only`） |

  手機詢問卡設為 `allow_free_text: false`，選項固定為 `["Approve (30 min grant)", "Reject"]`；延後處理、自動回覆、過期或撤回都算拒絕。授權只存在 hub 的記憶體中（hub 重啟就會失效，呼叫端
  session 的 epoch 變動時也會立刻撤銷）。

- **`mesh-agentd` 強制執行項目**：只有主人能建立 profile — 在本機編輯 `agentd.json`，或在手機上用
  passkey 同意固定的 `review` 範本（`lib/worker-approval.js`：當 `agentd.json` 沒有
  `worker_profiles`、`worker_profiles_declined_at` 與 `worker_profiles_enabled_at` 時，daemon
  會發一則 scope 為 `worker`、target 為 `{project: root, sha}` 的 passkey 簽章詢問；收到已驗證且符合本機範本摘要的同意後，先備份 `agentd.json` 為 `agentd.json.bak-<timestamp>`，寫入固定的
  `review` 範本 — `permission_mode: "plan"`、`allowed_tools: ["Read", "Grep", "Glob"]`、
  `model: "sonnet"`、`root` 取 `roots` 第一個絕對路徑否則 `~/Claude` — 並設
  `worker_profiles_enabled_at`，選 `Not on this machine` 則設 `worker_profiles_declined_at`；未回答或過期最多每 24 小時重送一次、總計 3 次；手機回答、hub 和 peer 都無法提供或修改任何欄位，超出 `review` 的 profile 仍只能手動寫入）。每次請求都會重讀 `worker_profiles`；呼叫端可傳
  `{node, profile, task, dir?}`，不能自選參數、模型或權限。`dir`（絕對路徑或 `~/...`，預設
  `root`）會以 `realpath` 解析，必須等於或位於 `root` 或 profile 選填的 `dirs` 之內（否則回
  `dir_not_allowed`），因此只能縮小、不能擴大主人設定的允許範圍。每次送件時（絕不快取），`mesh-agentd`
  都會用 `realpath` 正規化 profile 的 `root`（解析 symlink、junction、`..` 和 8.3 短檔名），確認它是存在中的目錄（否則失敗並回 `profile_unavailable`），再將該真實路徑（或 `dir`）設為 `cwd`。
  `permission_mode` 為必填，且絕不接受 `bypassPermissions`（啟動前也會用 assert 確認沒有
  `--dangerously-skip-permissions`）。runner 會鎖定 profile 規定的 `model`、`max_turns`（1..100，預設 20）、`timeout_s`（30..3600，預設 600，超時就把整棵行程樹砍掉）、`max_concurrent`（1..10，預設同節點同 profile 最多 2 個同時執行），以及 `rate_per_hour`（1..1000，預設每個呼叫端
  `node/session` 在滑動一小時內最多 20 次核可送件）。送件在 `mesh-agentd` 端依 `job_id` 具冪等性，在 hub 端則依 `request_id` 具冪等性（每個呼叫端 session 最多同時有 10 個未結束的 job）。

- **worker 內沒有 mesh 工具**：啟動的 `claude -p` 會帶上 `--strict-mcp-config` 並指向
  `<agentd home>/worker/empty-mcp.json`（`{"mcpServers":{}}`），不載入任何 MCP server；第二道防線則由 `--disallowedTools` 強制加上 `mcp__mesh__worker_submit`、`mcp__mesh__worker_status`、
  `mcp__mesh__worker_wait`、`mcp__mesh__worker_cancel`、`mcp__mesh__mesh_send`、
  `mcp__mesh__mesh_reply`、`mcp__mesh__ask_post`、`mcp__mesh__info_post`、
  `mcp__mesh__report_post` 與 `mcp__mesh__config_propose`（profile 無法移除）。任務內容只走
  `stdin`，絕不放進 `argv`。

- **結果回傳路徑**：`mesh-agentd` 會把經過脫敏的 stdout/stderr（上限 4 MiB）寫進
  `<agentd home>/worker/<job_id>.log`，並在結束時送到 `POST /v1/worker/result`（執行中與重啟時會以 5 秒到 5 分鐘的退避間隔重試，確保 hub 重啟不掉資料）。hub 會以 `<target>/worker` 身分寄出 mesh 訊息給呼叫端（`<node>/@<conv>` 或 `<node>/<session>`），結果文字上限 8192 字元（截斷時附上 `\n[truncated, full log: <log_path>]`），文末標註 `<target>` 上的完整 log 路徑，並提醒該輸出屬於不受信任的資料。若呼叫端 session 已離線導致訊息寄送失敗，hub 會改發一則手機
  report（`from_name: 'worker'`）；不論哪一種，hub 都會把結果留在 `worker-jobs.json`，讓
  `worker_status` / `worker_wait` 依然查得到。

- **稽核記錄**：`mesh-agentd` 會在每個 job 結束時寫一行 JSON 到 `<agentd home>/worker/audit.log`
  （`{ts, job_id, caller, target, profile, prompt_sha256, approval, started_at, ended_at, status, exit}`）。
  hub 端則透過 `audit.record` 記下 `worker.submit`、`worker.approve`、`worker.reject` 與
  `worker.cancel`。完整的 prompt 文字絕不會寫進稽核檔或 hub 記錄（hub 只存 `prompt_hash` 和
  200 字元單行的 `prompt_preview`），完整 prompt 與輸出只留在目標機器的
  `<agentd home>/worker/<job_id>.log`。

- **防劫持規範**：`mesh_send` 的工具說明已明寫它只用來與同一個專案的合作 peer 協調；要在另一台機器跑工作請用 `ssh`、farmer 或 `worker_submit`，不要傳訊給其他不相干、正在執行的 session。一般 session
  的 MCP `INSTRUCTIONS` 也加上了發送端與接收端規則：發送端要用 `worker_submit`，不可用
  `mesh_send` 把任務丟給不同專案的 session；接收端收到與目前目錄或任務無關的工作請求時，應直接回覆拒絕，並指明改走 `worker_submit`，不要動手執行。

## notify

`notify`（boolean，預設 false）只對傳給主人手機的訊息有影響：一般訊息是安靜的（只出現在聊天和未讀數字上），
`notify: true` 才會推播。真的需要主人、或事情做完了才設；hub 自己會推「需要你」和「完成了」（見 [`MOBILE.md`](MOBILE.md) 的 Push notifications）。

## 備援：Channels

`channel/mesh-channel.js` 把整則訊息當 Channel 通知推進 session（每次啟動都要加
`--dangerously-load-development-channels server:mesh`；研究預覽）。它用同一個 hub
（`MESH_HUB_URL`、`MESH_SESSION`）和舊的 `/v1/inbox` 端點；想和 `mesh` 同時試用，就換另一個 MCP
server 名字登記。MCP server 登記過的名字，沒辦法用 `/v1/inbox` 輪詢。
