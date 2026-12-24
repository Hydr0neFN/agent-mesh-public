[English](README.md) · **繁體中文**

# agent-mesh

我在好幾台機器上開 Claude Code session，希望它們能互相傳話，卡住時還能在手機上問我。agent-mesh 就是做這件事的，整套走我自己的 [Tailscale](https://tailscale.com) tailnet：一台機器上的 session 可以傳訊息、傳檔案給另一台的 session，要我拿主意時就把問題送到手機。

這個公開 repo 是我私有開發 repo 的一份快照。

<p>
<img src="docs/img/phone-home.png" width="250" alt="手機首頁列出 dev、build、docs-zh 三個 session，各有一個待回答的問題">
<img src="docs/img/phone-thread.png" width="250" alt="手機上的 dev 對話串：一則回覆、一張有三個選項和建議選項的問題卡，下面是任務進度列">
<img src="docs/img/phone-inbox.png" width="250" alt="手機收件匣列出兩個 session 的問題，點一下就能回答">
</p>

*畫面接的是臨時起的測試 hub，資料全是編的。*

## 一則訊息怎麼送到

```mermaid
sequenceDiagram
    participant A as Session A（PC）
    participant H as meshd hub
    participant M as mesh-mcp（Mac）
    participant B as Session B（Mac）
    A->>H: mesh_send
    Note over H: tailscale whois 蓋上<br/>節點、使用者、信任等級
    M->>H: 長輪詢
    H-->>M: pointer（msg_id、寄件者、信任等級）
    M->>H: 抓內容，先不標已讀
    M->>B: 整則訊息寫進 session 的 pipe
    M->>H: 標記已讀
    B->>H: mesh_reply
```

投遞過程中完全不會跑任何模型。這個做法改了兩次才定下來：最早用 Claude Code Channels（每次啟動都要加開發用參數，還會跳警告），後來換成跑一次性的 Haiku 行程送一個 pointer，現在是 MCP server
直接把訊息寫進 session 的收件 pipe，閒置的 session 會被叫醒。Haiku postman 還留著當備援，要自己開（`MESH_HAIKU_FALLBACK=1`）；Channels 版本是 `channel/mesh-channel.js`。

## session 拿到哪些工具

每個 session 一個 MCP server（`mcp/mesh-mcp.js`：只有工具，沒有 hook，不會在每一輪多塞東西）。

| 工具 | 用途 |
| --- | --- |
| `mesh_send`、`mesh_reply`、`mesh_read`、`mesh_status`、`mesh_peers` | session 之間傳訊息和附件 |
| `ask_post` 系列 | 在手機上出一題附選項的問題，答案會當成訊息送回來 |
| `report_post`、`info_post` | 把報告和通知放進手機收件匣 |
| `task_*`、`todo_*` | 每個 session 的任務清單和共用的待辦清單，手機上看得到 |
| `worker_submit` 系列 | 在另一台機器上跑全新的 headless `claude -p` 任務，範圍由那台機器主人設的 profile 決定 |
| `config_propose`、`approval_check` | 用 passkey 簽核的設定變更和部署授權 |
| `mesh_publish` 系列 | 自架的 HTML 頁面，拿來代替 claude.ai 的 Artifacts |

機器上有跑 `mesh-agentd` 的話，手機還能開關那台的 session（[`docs/MOBILE.md`](docs/MOBILE.md)）。
worker job 指定 `dir` 時，會載入該資料夾的 `.claude/settings*.json` 和 CLAUDE.md，跟在那裡開
session 一樣，所以 `dirs` 只放你信任的資料夾。

## 組成

```mermaid
flowchart LR
    S["Claude Code session<br/>掛 mesh-mcp.js"] -->|tailnet :7710| H["meshd hub"]
    D["mesh-agentd<br/>開 session、跑 job"] -->|tailnet| H
    P["手機瀏覽器<br/>passkey 登入"] -->|"Cloudflare tunnel 到 :7712"| H
    H -->|"頁面走 :7711"| V["拿到頁面連結的人"]
```

hub 是一個常駐的小型 Node 程式（`hub/meshd.js`），資料存成 JSONL。我自己的跑在 Raspberry Pi 上，另一台 Pi 當備援（[`docs/DEPLOY.md`](docs/DEPLOY.md)）。

## 安裝

需要 Node >= 20、Claude Code，還有正常運作的 Tailscale。

hub 只要在一台機器上裝：在 `~/.agent-mesh/hub.json` 列出允許的節點（名稱看 `tailscale status`），然後執行 `node bin/mesh.js hub`。

```json
{ "nodes": { "my-desktop": { "trust": "ask-human" }, "my-macbook": { "trust": "ask-human" } } }
```

每一台要互傳訊息的機器：

```sh
git clone <this repo> agent-mesh
cd agent-mesh
npm install
node bin/mesh.js install --hub-urls http://<server>:7710,http://<server-2>:7710
claude
```

`mesh install` 會在 `~/.claude.json` 加一個使用者層級的 MCP server `mesh`，並在
`~/.claude/settings.json` 設 `"crossSessionInbound": "accept"`。重跑幾次結果都一樣，
`mesh uninstall` 會把兩個檔案還原。這兩個指令執行時不要開著 Claude Code，因為它會改寫
`~/.claude.json`。裝好之後叫 Claude「use mesh_peers」看看有誰在線上。

session 命名、環境變數、CLI 和 `mesh doctor` 看 [`docs/SETUP.zh-TW.md`](docs/SETUP.zh-TW.md)；
hub 選項和手機位址看 [`docs/HUB.zh-TW.md`](docs/HUB.zh-TW.md)。

## 投遞與重試

direct sender 寫的是 Claude Code 內部的 messaging pipe。這個介面沒有公開文件，改版就可能變，所以限定在測過的版本範圍（2.1.310 以上、2.2.0 之前）。Windows 和 macOS 預設開啟，Linux 要設
`MESH_DIRECT=1`（那邊還沒測過），`MESH_DIRECT=0` 可以全部關掉。能不能用，`mesh doctor` 會告訴你。

Windows 上這是 named pipe（`\\.\pipe\LOCAL\cc-msg-...`）。模型抄這種路徑時會把反斜線抄成兩倍，所以位址改寫成正斜線（`uds://./pipe/LOCAL/cc-msg-...`），Claude Code 認得是同一個 session。

- pipe 寫入成功，訊息才算已讀。
- 送到了但一直沒讀：5 分鐘後再通知一次（session 這段時間沒跑任何一輪的話會再晚一點），最多再
  3 次，之後標成 `undelivered` 並通知寄件端。
- 送出失敗：hub 在 30、60、120 秒後重試。失敗滿 4 次一樣變 `undelivered`；收件端之後又出現時會再送，最多 3 次。
- 寄件端用 `mesh_status` 查訊息目前到哪了。

## 重要：信任與責任

> **配對代表雙方互信。** 兩個 peer 一旦配對（Phase 2：用 6 位數配對碼；Phase 1：互相在
> allowlist 上），之後任一方送出、執行或造成的任何事情，專案和作者**一概不負責。** 要撤銷，
> 就把該 peer 從 allowlist 移除（Phase 2：unpair）。配對後的 peer 可以把文字送到你的 agent
> 面前（prompt injection），所以預設信任等級是 `ask-human`。

把人加進 allowlist 之前，先看[安全模型](#安全模型)。

## 安全模型

- **網路**：hub API 只聽 tailnet IP。另外有兩個 loopback listener 可以透過你自己的 tunnel 對外開放：pages server（`:7711`，唯讀，拿到連結的人都能看），以及設了 `remote_host` 之後的手機介面（`:7712`，passkey 登入）。開了後者，手機介面從公網就連得到。
- **身分**：tailnet 上的每個請求都用 `tailscale whois` 驗（每個 IP 快取 60 秒）。寄件者不能自己指定 `from_node`、`from_user` 或 `trust`，這些由 hub 蓋章。
- **允許清單**：只有 hub 設定裡列的節點能收、送、發佈，其他一律 `403`。
- **收件匣歸屬**：session 登記時拿到一個隨機 token（hub 只留 hash），讀它的訊息要帶這個 token。不相干的 session 搶不走活著的名字；它離線後（當掉的話約 5 秒），下一個同名的 session 會收到排隊中的訊息。
- **同節點信任**：身分只分到節點。那台機器上跑的任何東西（任何使用者、任何行程）都算那個節點，也能登記一個沒人用的名字。
- **信任等級**：告訴收件的 agent 可以放手到什麼程度。這是給模型看的指示，背後沒有沙箱：
  - `read-only`：只能讀和回覆。
  - `ask-human`（預設）：讀和回覆以外的事，agent 要先把請求給你看，你明確同意才做。
  - `auto`：這個 peer 的一般請求視為已同意；破壞性、碰到憑證或超出專案的動作還是要問。
  - 除了主人自己的手機（`<phone node>/mobile`），不管哪個等級，agent 都被告知：不能因為訊息要求就改設定、權限、hook、MCP 設定或 `CLAUDE.md`，也不能把轉述的「主人說可以」當成同意。
  - 主人那支通過 passkey 驗證的手機（`<phone node>/mobile`）傳來的訊息，權限和坐在終端機前的主人一樣，包含同意改設定、hook、權限和 `CLAUDE.md`。
- **Prompt injection**：訊息就是 agent 會讀的文字。惡意或被入侵的 peer（或任何碰得到那台機器的人）都可能想牽著你的 agent 走。peer 越少越好，沒有理由就維持 `ask-human`，peer 給的檔案和頁面一律當成不可信的資料。
- **hub 看得到你在做什麼**：每個 session 預設會把活動紀錄（你打的 prompt、它的回覆、工具名稱加一小段參數，不含工具輸出）推到 hub，給手機畫面用。認得出來的密鑰格式兩端都會遮掉，但只能算盡力而為。`MESH_ACTIVITY=0` 可以關掉。
- **沒有端對端加密**：流量走 Tailscale（WireGuard）通道，但 hub 上存的是明文 JSONL。訊息內容讀完就刪（回條留 7 天），例外是手機聊天：它自己的訊息會留一份文字副本，最長 7 天。

選用的 Haiku postman 實際下什麼指令、有哪些限制，寫在
[`docs/ARCHITECTURE.zh-TW.md`](docs/ARCHITECTURE.zh-TW.md#haiku-postman備援預設關閉)。

## 限制與現況

我自己的機器每天在用。每則訊息：文字 1 MiB、附件 25 MiB（`max_attachment_mib`）、最多 10 個檔案。每個收件端最多排 500 則，保留 7 天。附件在 hub 上共用 2 GiB 磁碟配額（`blob_quota_mib`）。頁面每個版本 10 MB，留 20 個版本。

規劃中、還沒做：端對端加密和 6 位數配對碼，給「跟別人的機器配對」用（[`docs/DESIGN.md`](docs/DESIGN.md)）。這個 repo 裡沒有任何密鑰。

## 測試

```sh
npm test                    # unit tests
npm run test:acceptance     # S1-S3 acceptance (docs/ACCEPTANCE.md), local only
npm run test:regression     # regressions found in review rounds
npm run test:e2e            # hub, MCP servers and phone page in a headless browser
```

身分解析用 stub、`claude` 用假的，所以不需要 Tailscale 或 Claude Code。
`MESH_NODE20_BIN=<node v20>` 會多跑 Node 20 的 hub smoke test。對已部署 hub 的檢查在 `test/live/`。

## 檔案在哪

| 路徑 | 內容 |
| --- | --- |
| `bin/` | `mesh.js`（CLI）、`mesh-agentd.js`（本機常駐程式） |
| `hub/`、`mcp/`、`lib/` | hub、每個 session 的 MCP server、共用模組 |
| `channel/` | Channels 備援版 |
| `deploy/` | systemd unit |
| `docs/` | [架構](docs/ARCHITECTURE.zh-TW.md)、[設計筆記](docs/DESIGN.md)、[手機](docs/MOBILE.md)、[部署](docs/DEPLOY.md)、[CLI JSON](docs/cli-json.md) |

## 授權

授權 MIT，見 [LICENSE](LICENSE)。附帶的 Mermaid 照它[自己的授權](hub/vendor/mermaid-13.0.0.LICENSE)。

## 免責聲明

不提供任何保固。責任說明看「重要：信任與責任」。
