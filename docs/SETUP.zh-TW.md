[English](SETUP.md) · **繁體中文**

# 安裝與用戶端設定

把一台機器設定好，讓上面的 Claude Code session 能用 mesh。hub 端看 [`HUB.md`](HUB.md)；內部運作看 [`ARCHITECTURE.md`](ARCHITECTURE.md)。

## 安裝（每台機器）

需要 Node >= 20、Claude Code，還有跑得起來的 Tailscale。

```sh
git clone <this repo> agent-mesh
cd agent-mesh
npm install
node bin/mesh.js install --hub-urls http://<server>:7710,http://<server-2>:7710
```

`mesh install` 會在 `~/.claude.json` 加一個使用者層級的 MCP server `mesh`，並在
`~/.claude/settings.json` 設 `"crossSessionInbound": "accept"`（這樣 mesh 的投遞才進得了
session）。其他什麼都不動：不加 hook、不寫專案檔。重跑幾次結果都一樣；`mesh uninstall` 會把兩個檔案還原。執行的時候不要開著 Claude Code，因為它會改寫 `~/.claude.json`。
`--settings <path>` / `--claude-config <path>` 可以指向別的檔案。

`--hub-urls` 會寫進 `~/.agent-mesh/config.json`（`hub_urls`，有順序：主要的第一個；用戶端自己會切換，也會自己切回來）。環境變數 `MESH_HUB_URLS` 會蓋掉它。

接著照平常方式啟動 Claude Code，不用加參數：

```sh
claude
```

## `mesh doctor`

`mesh doctor` 是唯讀檢查：印出目前生效的 `crossSessionInbound` 和是哪個設定檔設的、direct
sender 能不能用、投遞模式和 fallback 開關，以及正在跑的 Claude Code 版本。

`crossSessionInbound` 不是 `accept` 的節點，每一則 mesh 投遞都會先扣住，等主人同意；這是 Claude
Code 的設計，mesh 本身沒有壞，所以要自己決定是重新 `mesh install` 修設定，還是每一則都手動按同意。
direct sender 寫的是 Claude Code 內部的 messaging pipe，這個介面沒有公開文件，Claude Code
改版就可能變動，所以只固定在測過的版本範圍內；超出範圍時直接送出可能失敗，而 Haiku fallback
關著（這是預設）時，訊息就留在佇列，失敗滿 4 次變成 `undelivered`（`MESH_HAIKU_FALLBACK=1` 會把 Haiku postman 開回來）。
`MESH_DIRECT=0` 全部關掉；Windows 和 macOS 預設開啟，Linux 要用 `MESH_DIRECT=1` 開（那邊還沒測過）。hub config 裡的 `unread_notice_min`（預設 10，`0` 或負數等於關閉）決定手機多久之後收到「還沒讀」的通知。

## Session 名稱

session 登記成 `<tailscale-node>/<name>`。名字的來源：有設 `MESH_SESSION` 就用它；否則用 Claude
Code session 自己的名字（有設的話；用 `/rename` 或 `--name` 設，空白會變成 `-`，執行中
`/rename` 會把 session 連同排隊的訊息一起搬到新名字）；再不然就用專案目錄名稱（如果這個節點上已經有別的活 session 佔著這個名字，就變成名字加上 session id 的前 8 個字元）。名字目前沒有
session 持有時，訊息會在 hub 上等，等下一個用這個名字啟動的 session。

跟 Claude 說「use mesh_peers」可以看有誰在線上，說「mesh_send to mac/build: ...」可以傳訊息。

## 附件

附件（`files`，任何格式，每則上限 25 MiB，文字上限 1 MiB，檔名會經過清理）由 `mesh_read` 或
inline 投遞前的流程存到 `~/.agent-mesh/inbox/<msg_id>/`。

| 變數（MCP server） | 意義 | 預設 |
| --- | --- | --- |
| `MESH_HUB_URLS` | 依序排列的 hub URL，以逗號分隔 | `~/.agent-mesh/config.json` 的 `hub_urls` |
| `MESH_SESSION` | session 名稱 | Claude Code session 名稱，否則專案目錄名稱 |
| `MESH_HOME` | 狀態根目錄 | `~/.agent-mesh` |
| `MESH_CLAUDE_BIN` | postman 用的 `claude` 執行檔 | `claude` |
| `MESH_RENOTIFY_MS` | 重新通知的間隔 | `300000`（5 分鐘） |
| `MESH_POLL_WAIT_S` | hub 長輪詢等待時間 | `25` |
| `MESH_DIRECT_TRIES` | 直接 pipe 重試幾次後訊息留在佇列（或轉走 Haiku fallback，如果有開）（1..6；退避 1 秒，再 3 秒） | 3 |
| `MESH_DIRECT` | `0` = 完全不用 direct pipe sender，`1` = Linux 也開（未測） | Windows 和 macOS 開啟 |
| `MESH_DELIVERY` | `inline` = 整則訊息走 pipe；`pointer` = 只送短的喚醒行，session 自己呼叫 `mesh_read` | `inline` |
| `MESH_HAIKU_FALLBACK` | `1`/`true` = 直接送出失敗後跑 Haiku postman | 關 |
| `MESH_INLINE_MAX` | inline 內容超過多少字元就截斷（1000..190000） | `32768` |

## CLI

```sh
node bin/mesh.js install | uninstall [--settings <path>] [--claude-config <path>]
node bin/mesh.js failover --to primary|standby [--dry-run]
node bin/mesh.js rollback [--yes]
MESH_HUB_URL=http://100.x.y.z:7710 node bin/mesh.js peers
MESH_HUB_URL=http://100.x.y.z:7710 node bin/mesh.js send mac/build "please run the macOS tests" --file ./build.log
node bin/mesh.js start --dir ~/code/app --name Nightly --prompt @prompt.txt     # see below
```

## 讓 agent 開 session：`mesh start`

`mesh start` 會請**本機**的 `mesh-agentd`（同一台機器、同一個 OS 使用者）開一個 Claude Code
session，和手機上的 Start 一模一樣，但不經過 hub，也不用 passkey。這個 session 有乾淨的環境、自己的終端機視窗、prompt 放在它的 spec 檔裡（不會出現在命令列上），而且手機的 session 清單裡看得到。

```sh
mesh start --dir C:\Users\me\proj --name Refactor --prompt @prompt.txt      # window (default) on a desktop
mesh start --dir ~/proj --prompt "run the tests" --mode headless --model sonnet
# started 3f9c0a17d2b4e581 (window) in C:\Users\me\proj  claude_session=...  title=<phone emoji> Refactor
```

`--prompt @file` 從檔案讀 prompt（優先用這個：寫在命令列上的 prompt 會留在這條指令自己的 argv
裡）。目錄必須在 `~/.agent-mesh/agentd.json` 設的根目錄底下；名稱、模式和模型由 agentd 驗，規則跟手機那邊一樣。要先有 `mesh-agentd` 在跑（`mesh-agentd --ensure`）。agent 開 Claude
session 一律用 `mesh start`，不要直接用 `wt`/`start`（會繼承 CLAUDE_CODE_* 環境變數、`;`
會被拆開、手機也看不到）。設計和安全模型：[`MOBILE.md`](MOBILE.md) 的「Local start」。

### 讓其他 agent 在這台機器跑任務

如果這台機器有跑 `mesh-agentd`，你可以讓其他機器上已配對的 agent 透過 `worker_submit`
在這裡啟動受限的 headless `claude -p` 工作，不會打擾你正在互動的 session。**只有主人能建立
profile：在本機編輯 `~/.agent-mesh/agentd.json`，或在手機上用 passkey 同意固定的 `review`
範本**（欄位、預設值與範圍見 [`DEPLOY.md`](DEPLOY.md) 的「Mesh worker profiles」）。`root` 必須是絕對路徑。
`dirs` 可選填額外的絕對路徑清單，讓 job 能在其中執行（開頭的 `~` 會展開；絕不允許 `*`），
`worker_submit` 也可帶選用的 `dir`，但必須在 `root` 或 `dirs` 之內（預設為 `root`）。在指定目錄跑的 job 會載入該資料夾的 `.claude/settings*.json` 和 CLAUDE.md，跟在那裡開 session 一樣；`dirs` 只放你信任的資料夾。

當 `agentd.json` 沒有 `worker_profiles`、沒有 `worker_profiles_declined_at`、也沒有
`worker_profiles_enabled_at` 時，`mesh-agentd` 會發一則 passkey 簽章詢問（`"Enable mesh worker
on <node>?"`，選項為 `Approve` 與 `Not on this machine`；若未回答或過期，最多每 24 小時重送一次、總計 3 次）。用 passkey 同意後，daemon 會先備份 `agentd.json` 為
`agentd.json.bak-<timestamp>`，寫入固定的 `review` 範本（見下方範例，`root` 取 `roots` 的第一個絕對路徑，否則 `~/Claude`），並設定 `worker_profiles_enabled_at`；選 `Not on this machine`
則設定 `worker_profiles_declined_at`，以後不再詢問。profile 的內容只會來自本機範本（手機回答、hub
和 peer 都無法提供或修改任何欄位）；超出 `review` 範圍的 profile 仍只能手動寫入。

唯讀 `review` profile 範例（`trust: auto` 的呼叫端可直接自動執行；`ask-human` 的呼叫端則會跳手機詢問）：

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

其他機器上的 agent 只要呼叫 `worker_submit {node: "<this-node>", profile: "review", task: "check why tests fail on X"}`
就能送件（可另帶選用的 `dir` 指定工作目錄）。呼叫會立刻拿到 `{job_id, status}`（`running` 或 `pending_approval`），執行完畢後結果（最多 8 KB 加上本機完整 log 路徑）會以 `<this-node>/worker` 寄來的 mesh 訊息送回（若呼叫端
session 已離線則改發手機 report），也可以用 `worker_status` / `worker_wait` / `worker_cancel` 查詢或取消。
