[English](HUB.md) · **繁體中文**

# 跑 hub、mesh pages 與手機聊天

hub 是每個 session 都會連的常駐信箱。這份文件講它的設定、mesh pages 和手機聊天。用戶端設定看
[`SETUP.md`](SETUP.md)；投遞流程看 [`ARCHITECTURE.md`](ARCHITECTURE.md)。

## 跑 hub

1. 建立 hub config `~/.agent-mesh/hub.json`（或用 `MESH_HUB_CONFIG` 指到別的檔案）。只有這裡列出來的節點能用 hub，其他一律 `403`。節點名稱用 `tailscale status` 查。

   ```json
   {
     "nodes": {
       "my-desktop":  { "trust": "ask-human" },
       "my-macbook":  { "trust": "ask-human", "users": ["me@example.com"] },
       "home-laptop": { "trust": "read-only" }
     }
   }
   ```

   - `trust` 是蓋在**該節點送出的**訊息上的等級：`read-only`、`ask-human`（預設）或 `auto`。收件的 agent 會在 pointer 和 `mesh_read` 裡看到。
   - `users`（選用）限定哪些 Tailscale 登入帳號可以代表這個節點。
   - `hidden: true`（選用）表示這個節點只給除錯用：它的 session、ask、report、task 和推播都不會出現在主人手機上（passkey 來源上的 peers、threads、session 清單、搜尋、asks、
     reports、push）；終端機的 session 還是看得到、連得到它（`mesh peers`、`mesh_send`）。下次
     config 重讀時生效，不用重開。
   - 其他最上層的鍵：`listen`、`pages_listen`、`pages_base_url`、`tailscale_cli`、
     `ttl_seconds`（預設 604800 = 7 天）、`session_ttl_hours`（預設 24：session 安靜超過這麼久就從 session 清單消失；環境變數 `MESH_SESSION_TTL_HOURS`）、`max_attachment_mib`（25）、
     `blob_quota_mib`（2048）。
   - 檔案一改就會重讀：刪掉一個節點，它的權限馬上撤銷。

2. 啟動：

   ```sh
   node bin/mesh.js hub        # or: npm run hub, or: node hub/meshd.js
   ```

   hub 會聽**這台機器的 tailnet IP**（`tailscale ip -4`）的 7710 port。萬用位址（`0.0.0.0`、
   `::`）一律拒絕。pages server 聽 `127.0.0.1:7711`，非 loopback 的位址一律拒絕。設定（環境變數）：

   | 變數 | 意義 | 預設 |
   | --- | --- | --- |
   | `MESH_HUB_LISTEN` | 要綁定的 `host:port` | `<tailscale ip -4>:7710` |
   | `MESH_PAGES_LISTEN` | 公開 pages server，只聽 loopback | `127.0.0.1:7711` |
   | `MESH_HUB_CONFIG` | hub config 檔 | `~/.agent-mesh/hub.json` |
   | `MESH_DATA_DIR` | 佇列、session 和 pages | `~/.agent-mesh/hub` |
   | `MESH_TAILSCALE_CLI` | tailscale CLI 的路徑 | 自動偵測 |
   | `MESH_HOME` | 所有狀態的根目錄 | `~/.agent-mesh` |

   macOS 用 GUI 版 App 時，CLI 不在 `PATH` 上；會自動偵測
   `/Applications/Tailscale.app/Contents/MacOS/Tailscale`（可用 `MESH_TAILSCALE_CLI` 覆蓋）。
   Windows 上會自動偵測 `C:\Program Files\Tailscale\tailscale.exe`。

   綁 `127.0.0.1` 也可以（測試是用 stub 身分這樣跑），但 `tailscale whois` 認不出 loopback
   的呼叫者，所以真的把 hub 綁在 loopback 上，每個請求都會回 `403`。hub 這台機器上的用戶端要連，得走 tailnet IP。

Pi 上怎麼部署（systemd unit、Cloudflare tunnel、standby 冷備援、`mesh failover`、一行 rollback 指令），都寫在 [`DEPLOY.md`](DEPLOY.md)。

## mesh pages

自架版的 claude.ai Artifacts，頁面放在你自己的 hub 上。從 allowlist 裡的任一節點呼叫
`mesh_publish {html, title, files?}`，就會建一個帶隨機 128-bit id 的頁面，回傳
`https://<pages_host>/p/<page_id>/`；帶 `page_id` 則是加一個新版本（任何 allowlist 上的節點或
session 都能更新任何頁面）。`/p/<page_id>/v/<n>/` 提供第 n 版，資產（`files: [{name, b64}]`）放在頁面旁邊一起提供。每一版 10 MB，留最近 20 版。`mesh_pages` 列出頁面，`mesh_unpublish {page_id}` 刪掉一個頁面和它的所有版本。

拿到連結的人都能看（任何地方都不會列出頁面，未知 id 回 `404`）。發佈只能走 tailnet 上的 hub。公開 server 是唯讀的（GET/HEAD 以外一律 `405`），只認原始路徑上固定的幾種 URL 形狀（不能做路徑穿越），並送出一份 Content-Security-Policy：頁面的 script、style、字型、圖片只能來自自己，再加上 `cdnjs.cloudflare.com`、`cdn.jsdelivr.net`、`unpkg.com`（字型另外可以來自 Google
Fonts），連線只能連自己（`connect-src 'self'`、`form-action 'none'`），另外還有
`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer` 和 `X-Robots-Tag: noindex`。

## 手機聊天

和你的 session 聊天的手機介面。手機連的是 hub 的公開 passkey 位址（`https://<remote_host>`，照 [`DEPLOY.md`](DEPLOY.md) 設定一次就好；tailnet 的 listener 不提供手機介面）。畫面上會列出在線的 session，點一個就能聊。session 用 `mesh_reply` 回，回覆會出現在同一個
thread。手機本身是 pseudo-session `<phone-node>/mobile`，所以它送出的東西都蓋上手機節點的信任等級。

```json
{ "nodes": { "my-phone": { "trust": "auto" } } }
```

它跑在 Cloudflare tunnel 後面的 loopback listener 上（永遠不會放在公開的 pages server）。peer
傳來的文字都不受信任，一律做 HTML escape。可以加到手機主畫面（manifest 和圖示由 hub 提供）。推播、service worker、從遠端開 session 和已知限制都寫在
[`MOBILE.md`](MOBILE.md)。

## 決策紀錄

hub 會在 `<MESH_DATA_DIR>/decisions.jsonl` 留一份只增不改的決策紀錄（權限 `0600`，不壓縮，啟動時也不讀回來；設 `MESH_DECISION_LOG=0` 就不寫）。ask（`kind === 'ask'`；info 通知不記）的每次決策狀態變化寫一行 JSON：

- `answered`：第一次回答（`answer()`）
- `reanswered`：改答案（`reanswer()`）
- `withdrawn`：真的轉成 `withdrawn`（`withdraw()`，重複呼叫不算）
- `expired`：只有原本是 `open` 的 ask 過期才記（`expire()`；回答過的 ask 過期不算決策）

### 欄位格式（v1）

每一行都有 `v: 1` 和下面所有欄位（沒有值就是 `null`；`signed` 是布林值）：

`v`、`seq`、`ts`、`event`、`ask_id`、`from_node`、`from_session`、`from_agent`、`project`、`about`、
`dedupe_key`、`question`、`options`、`recommended`、`why`、`risk`、`blocking`、`auto_after_s`、
`signed`、`created_at`、`answer`、`answer_index`、`answer_picked`、`answered_by`、`deferred`、
`auto`、`history`、`withdraw_reason`、`withdraw_answer`、`withdraw_why`、`withdraw_index`、
`expired_reason`、`kind`、`answer_latency_s`、`followed_recommended`。

- `seq`：嚴格遞增的整數，建立 store 時從 `decisions.jsonl` 的
  `max(非空行數, 解析到的最大 seq)` 往後接（沒有檔案就是 `0`，第一行是 `seq: 1`）。
- 遮罩：自由文字欄位（`question`、`options` 的每一項、`answer`、`history` 每筆的 `answer`、
  `withdraw_answer`、`withdraw_why`、`about`）寫入前會先經過 `redact()`，非字串的值維持原樣。
- `kind`：`ask_post` 的選填分類（`deploy`、`merge`、`config`、`design`、`scope`、`cleanup`、
  `model`、`data`、`other`），沒給就是 `null`。
- `answer_latency_s`：第一次 `answered`，或最後的 `withdrawn`
  （`withdraw_reason === 'answered_in_terminal'`）時是 `Math.round((ts - created_at) / 1000)`，其他情況是 `null`。

### `followed_recommended` 怎麼算

- `recommended` 不是整數時為 `null`。
- `answered` / `reanswered`：`auto` 或 `deferred` 時為 `null`（交給你決定不等於同意，`deferred`
  另有欄位）；`answer_index` 是整數就看 `answer_index === recommended`；自由文字為 `false`。
- `withdrawn` 且 `withdraw_reason === 'answered_in_terminal'`：`withdraw_index` 是整數就看
  `withdraw_index === recommended`，否則 `null`。
- `withdrawn`（`no_longer_needed`）和 `expired`：`null`。

### 讀取路由和 `hub.json` 旗標

- `hub.json` 的節點旗標：在 `nodes.<node>` 下設 `"decision_reader": true`（只認字面上的 `true`，預設 `false`）。沒有這個旗標的呼叫者會在 `audit.jsonl` 留一筆 `decisions.denied`
  （`result: 'not_decision_reader'`），並收到 `403 not_decision_reader`。
- `GET /v1/decisions?after=<seq>&limit=<1..1000>`（`after` 預設 `0`，要符合 `/^\d+$/` 而且是安全整數，否則回 `400 bad_after`；`limit` 預設 `500`）：靠記憶體裡的 `{ seq, off, len }` 位元組索引，只讀 `decisions.jsonl` 需要的那一段（不會每次整檔解析），讀不出來的行跳過，依 `seq` 由小到大回傳 `seq > after` 的列，最多 `limit` 筆：`{ ok: true, rows, next_after, more }`
  （`next_after` 是最後一筆的 `seq`，沒有資料就是 `after`）。檔案不存在（或
  `MESH_DECISION_LOG=0`）回 `rows: []`。每次呼叫在 `audit.jsonl` 記一筆 `decisions.read`，
  `result` 是回傳筆數。
