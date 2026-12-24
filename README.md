# Saved Post Vault｜IG / Threads 收藏整理庫

在 Instagram / Threads 看到想日後再看或研究的貼文，按「分享」就自動存進自己的收藏庫，
之後用**標籤、分類、狀態、回顧提醒與搜尋**管理，不再忘記、也不再找不到。

- 不需登入 Instagram / Threads、不爬蟲、不碰你的社群帳號——只管理你分享出來的**連結**。
- 前端是零依賴靜態網站（vanilla HTML/CSS/JS），可直接部署到 **GitHub Pages**，無需 build。
- 主要設定：**iOS 捷徑 + 你自己的免費 Cloudflare Worker 後端**，在 IG/Threads 分享選單點一下，
  貼文就**在背景自動存入**並跨裝置同步；也有免後端的備援模式。

## 兩種模式，差在哪？

| | 免後端模式（備援） | 後端模式（主要設定，推薦） |
|---|---|---|
| 需要的帳號 | 只要 GitHub（放網站） | GitHub + 免費 Cloudflare 帳號 |
| iPhone 分享收藏 | 捷徑開啟本工具網頁並自動存入（會跳轉畫面） | 捷徑在**背景直接存入**，不打開任何頁面，只跳通知 |
| 資料存在哪 | 該裝置瀏覽器的 localStorage | 你自己的 Cloudflare D1 資料庫 + 各裝置本機副本 |
| 跨裝置同步 | 靠手動匯出／匯入 JSON | 開啟本頁自動同步，也可手動推送／拉取 |
| Android / 電腦 Chrome | 安裝 PWA 後出現在分享選單，分享即自動存入 | 同左，且會同步到後端 |

兩種模式共用同一個前端；不設定後端時，本機模式完整可用。

## 功能

- **分享即收藏**：iOS 捷徑（分享選單）、Android/桌面 Chrome PWA share_target、Bookmarklet、
  網址參數 `?url=&text=&title=&autosave=1`；分享文字裡夾帶的連結會自動抽出。
- **自動辨識**：分享進來的貼文自動辨識平台（Instagram / Threads / 其他）、
  作者帳號、貼文/Reel 類型與 ID；移除追蹤參數（`igsh`、`utm_*` 等）並**去重複**。
  介面沒有貼連結新增入口，收藏一律走分享（捷徑／share_target／Bookmarklet）。
- **顯示設定**：照片格／混合／文字列表三種呈現方式，格子大小小／中／大三段
  （預設混合＋小，手機 3 欄），設定存在 localStorage。
- **整理欄位**：標題、為什麼收藏／筆記、標籤、分類（收藏夾）、狀態（待看／研究中／已整理／封存）、
  優先級、回顧／提醒日期、建立／更新／上次回顧日期、來源。
- **搜尋與篩選**：關鍵字搜尋標題／作者／筆記／標籤／分類；依平台／狀態／標籤／分類篩選；
  依最新／最舊／回顧日期／優先級排序。
- **多圖與下載**：貼文有多張圖片時，詳情可左右滑看全部照片（含張數指示），
  可下載目前這張、全部照片或影片（iOS 走分享存入相簿，抓不到時開啟原圖長按儲存），
  不需要外部插件。
- **自訂類別**：分類列最右邊「＋」新增類別，長按自訂類別可刪除（收藏變未分類）；
  自訂類別會同步到後端，AI 自動分類仍只用固定五類。
- **長按與批次刪除**：長按卡片（約 0.4 秒，按住有縮放回饋）跳出選單
  （開啟原貼文／多選刪除／刪除這篇）；多選可全選、批次刪除，
  後端確認後才刪本機，失敗會提示並保留。詳情頁最上方也有明顯的
  「開啟原貼文」按鈕。
- **編輯／刪除（確認）／開啟原文／推進狀態**。
- **備份**：匯出／匯入 JSON、匯出 CSV（Excel 可直接開，含 BOM）。
- **免費 AI 分析**（需後端模式）：分享／新增貼文後，後端在背景抓作者、caption、
  預覽圖；抓得到影片（25MB 內）時用 Workers AI Whisper 轉逐字稿，再用 Workers AI
  文字模型產生繁中摘要、重點，並在固定分類（釜山／心理／美食／料理／程式）中
  自動分類。你自己選的分類／標題／筆記不會被覆寫。
- **照片優先瀏覽**：分類 chips（含數量）、搜尋（標題／作者／摘要／重點／逐字稿）、
  照片卡片、詳情檢視（預覽圖、摘要、重點、逐字稿摺疊、編輯、重新分析）。
- **受限貼文備援**：私人／受眾限制／被平台擋下的貼文會誠實標示「未抓取」；
  可上傳截圖（前端自動壓縮，AI 看圖擷取文字）或 25MB 內影片／音訊
  （Whisper 轉錄）讓 AI 摘要分類。
- **PWA**：可加入手機主畫面、離線開啟介面；手機優先、支援深色模式。
  注意：iOS 主畫面 icon 不會自動更新，換新 icon 後需把舊的主畫面捷徑
  移除，再用 Safari「加入主畫面」重新加入，才會看到新圖示。
- **分析卡死自癒**：背景抓取/分析逾時或中斷會落定為部分/失敗狀態，
  不會永久「分析中」；同步拉取時，卡住超過 10 分鐘的收藏會自動重新抓取。
- **示範資料**：空收藏庫可一鍵載入標明「示範」的範例試用，可一鍵移除。

## 本機執行

```bash
# 任一靜態伺服器即可，例如：
python3 -m http.server 8000
# 或
npx serve .
```

然後開啟 <http://localhost:8000>。直接用 `file://` 開 `index.html` 大部分功能可用，
但 Service Worker / PWA 安裝需要 http(s)。

跑測試（Node 18+，無需安裝套件）：

```bash
npm test
```

## 部署到 GitHub Pages

1. 把本專案推上 GitHub（repo 可公開或私有；**你的收藏資料不在 repo 裡**，見下方隱私說明）。
2. 到 repo 的 **Settings → Pages → Build and deployment**，Source 選 **GitHub Actions**。
3. 本專案已附 `.github/workflows/pages.yml`，push 到 `main` 就會自動部署。
4. 部署完成後網址是 `https://<你的帳號>.github.io/<repo 名稱>/`，之後捷徑與書籤都用這個網址。

> 所有路徑都是相對路徑，部署在 GitHub Pages 的子路徑下也正常運作。

## 主要設定：後端模式（背景自動存入 + 跨裝置同步）

### 第一步：部署你自己的 Cloudflare Worker 後端（免費）

需要一個免費 [Cloudflare](https://dash.cloudflare.com/sign-up) 帳號與 Node.js。

```bash
cd worker
cp wrangler.toml.example wrangler.toml

# 登入 Cloudflare（會開啟瀏覽器授權）
npx wrangler login

# 建立 D1 資料庫，把輸出中的 database_id 貼進 wrangler.toml
npx wrangler d1 create saved-post-vault

# 建立資料表
npx wrangler d1 execute saved-post-vault --remote --file=./schema.sql

# 設定你的 API 密鑰（自己想一組夠長的隨機字串，例如用密碼管理器產生）
# 這組 Token 之後要填進 App 設定與 iOS 捷徑；不要寫進任何檔案、不要 commit、不要分享
npx wrangler secret put API_TOKEN

# 部署
npx wrangler deploy
```

部署成功會顯示 Worker 網址，形如 `https://saved-post-vault.<你的帳號>.workers.dev`。
用瀏覽器開 `https://saved-post-vault.<你的帳號>.workers.dev/health`，
看到 `{"ok":true,...}` 就代表後端活著。

後端 API（全部需要 `Authorization: Bearer <你的 Token>`，`/health` 除外）：

| 方法 | 路徑 | 說明 |
|---|---|---|
| GET | `/items` | 列出全部收藏 |
| POST | `/items` | 新增（body 至少 `{ "url": "...", "source": "ios-shortcut" }`；連結也可放在 `text` 裡）；同一篇重複送回傳 `duplicate: true`，不會重複新增。標題／筆記／作者留空時，後端會 best-effort 從貼文說明自動補主旨（抓不到也不影響存入；你自己填的標題／筆記不會被覆寫） |
| PUT | `/items/:id` | 更新欄位（標題、筆記、標籤、狀態…） |
| DELETE | `/items/:id` | 刪除 |
| POST | `/items/batch-delete` | 批次刪除（body `{ "ids": [...] }`，一次最多 200 篇） |
| GET/POST | `/categories` | 列出／新增自訂類別 |
| DELETE | `/categories/:name` | 刪除自訂類別（該類收藏變未分類） |
| POST | `/media/resolve` | 批次解析貼文媒體（body `{ "urls": [...] }`，一次最多 50 篇；只接受 instagram.com／threads.com／threads.net 連結） |
| POST | `/items/:id/reanalyze` | 重新抓取該篇並 AI 摘要／重點／自動分類（使用者已選分類不覆蓋） |
| POST | `/items/:id/upload` | 上傳截圖／影片／音訊到既有收藏分析（multipart，欄位 `file`；截圖上限 8MB、影片／音訊 25MB） |
| POST | `/upload` | 上傳截圖／影片／音訊建立或綁定收藏（multipart：`file`，可選 `url`／`title`／`collection`） |

Token 未設定時後端會直接拒絕所有請求（fail closed），不會變成公開資料庫。

### 第二步：在 App 填入後端設定

1. 開啟你部署好的網站，捲到「**跨裝置同步（選用後端）**」。
2. **API 網址**填 Worker 網址（不用加 `/items`），**API Token** 填剛才設定的密鑰。
3. 按「**儲存設定**」→「**測試連線**」，看到「連線成功」即可。
4. 之後每次開啟本頁會**自動同步**（拉取合併 + 推送本機較新的）；也可手動按
   「推送本機收藏到後端」／「從後端拉取合併」。合併規則：同一篇以更新時間較新者為準。
5. 其他裝置（電腦、平板）重複這一步填同一組網址與 Token，就能看到同一份收藏庫。

Token 只存在各裝置瀏覽器的 localStorage，不會進到 GitHub repo。
已知限制：同步是「合併」而非即時鏡像——在某台裝置刪除收藏會同步刪掉後端副本，
但其他裝置若還留著本機副本，下次同步可能把它推回來；多裝置刪除請在主要裝置操作。

### 免費 AI 分析（後端模式）

架構全部走免費額度，不需要訂閱費，也不需要 R2 或付費 API：

| 部分 | 服務 | 免費額度（個人使用） |
|---|---|---|
| 前端 PWA | GitHub Pages | 免費 |
| 後端 API | Cloudflare Workers | 每天 100,000 次請求 |
| 資料庫 | Cloudflare D1 | 5GB |
| AI（Whisper 轉錄、摘要分類、截圖看圖） | Cloudflare Workers AI | 每天 10,000 Neurons，個人收藏用量通常用不完；用完當天會降級為擷取式摘要，隔天重置 |

`worker/wrangler.toml` 已包含 `[ai] binding = "AI"`。既有資料庫升級：
部署新版 Worker 後會自動補上新欄位（additive，不影響既有收藏），
也可手動執行 `worker/migrations/0002_ai_fields.sql`。

流程：捷徑分享 → `POST /items` 立即存入回應 → 背景（`waitUntil`）抓
caption／作者／預覽圖／媒體 → 影片在 25MB 內用 Whisper 轉逐字稿 →
AI 產生摘要、重點、自動分類（固定五分類：釜山／心理／美食／料理／程式；
你已選的分類不會被改）。開啟 App 時自動同步，就能看到照片卡片與摘要。

誠實限制：

- **受眾限制／私人貼文不保證抓得到**。後端用未登入方式讀公開頁面；
  被平台要求登入時會標示「未抓取」，不會假裝成功。此時在詳情頁上傳
  截圖或影片，AI 一樣能擷取文字／轉錄並摘要分類。
- 影片太大（>25MB）不會下載轉錄，只用 caption 分析；上傳備援也以
  25MB 為上限，建議裁短或只錄重點片段。
- Workers AI 免費額度用完、模型忙碌或未啟用 AI binding 時，自動降級為
  擷取式摘要＋關鍵字分類，收藏本身永遠先存好。
- 預覽圖使用平台 CDN 網址，平台連結失效後圖片可能消失；上傳截圖會以
  壓縮後的小圖存在資料庫。
- 免後端模式仍可本機收藏、分類、搜尋與上傳截圖保存，但沒有 AI 分析。

### 選用：登入 session 備援抓取（受眾限制貼文）

匿名抓取遇到受眾限制（年齡／敏感內容）貼文時，平台常只回空殼頁面。
你可以另外準備一個**小號**（不要用主帳號），把它的登入 session cookie
設成 Worker secret `META_SESSION_COOKIE`；後端只在匿名抓不到時，才帶
這個 session 重抓一次（每則收藏最多一次主頁請求，必要時加一次 embed），
不會拿它做其他事。未設定時行為與純匿名抓取完全相同。

設定方式（二選一，值只填完整 Cookie header，形如
`sessionid=...; ds_user_id=...`，不要加 `Cookie:` 前綴；
若瀏覽器裡也有 `csrftoken` 可一併附上）：

```bash
cd worker
npx wrangler secret put META_SESSION_COOKIE
# 貼上 cookie 值後按 Enter；值只存在 Cloudflare，不會進 repo
```

或到 Cloudflare dashboard：Workers & Pages → `saved-post-vault` →
Settings → Variables and Secrets → Add → 類型選 Secret，
名稱填 `META_SESSION_COOKIE`，值貼上 cookie 後儲存並部署。

設定後開 `/health`，`sessionConfigured: true` 代表後端已讀到（只回布林，
不會回傳 cookie 內容）。要確認 session 是否真的登入成功，可帶
Bearer token 呼叫 `GET /session/check`（可加 `?url=<貼文連結>`）：
只回 HTTP 狀態、登入標記與 og 標籤等布林診斷，不回 cookie 或頁面內容。
若診斷顯示已登入但貼文仍抓不到文字，多半是小號未通過敏感內容確認、
年齡不足或需追蹤作者；先用小號在手機上開啟該貼文確認能看。

注意事項：

- **session 會過期**（幾週到幾個月）。過期或帳號被限制時，收藏會標示
  「登入 session 可能已過期或被平台限制」；重新登入小號取得新的 cookie，
  重跑上面的 `wrangler secret put`（或在 dashboard 編輯該 secret）即可更新，
  不需要改程式。
- 自動化抓取違反 Meta 條款，帳號有被限制或停用的風險；請用小號，
  且先在手機上用小號通過年齡／敏感內容確認。私人帳號或指定好友貼文，
  小號沒被核准追蹤一樣抓不到。
- cookie 等同登入憑證：不要寫進任何檔案、不要 commit、不要分享到聊天。

### 第三步：建立 iOS 捷徑（分享選單一鍵背景收藏）

1. 開啟「捷徑」App → 右上角「+」新增捷徑，命名為「**收藏到 Vault**」。
2. 點捷徑名稱旁的設定（或下方 ⓘ）→ 開啟「**在分享選單中顯示**」→
   「分享選單類型」勾選 **URL 與文字**（IG/Threads 有時把連結包在文字裡傳出，兩個都要勾）。
3. 加入動作「**從輸入取得 URL**」（Get URLs from Input），輸入選「捷徑輸入」
   ——這一步會從分享文字裡把連結抽出來。
4. 加入「**取得列表中的項目**」，取第 **1** 個項目。
5. 加入「**辭典**」（Dictionary），新增兩個「文字」項目：
   - 鍵 `url`，值選上一步的項目（點欄位插入變數）
   - 鍵 `source`，值填 `ios-shortcut`
6. 加入「**取得 URL 內容**」（Get Contents of URL）：
   - 網址：`https://saved-post-vault.<你的帳號>.workers.dev/items`
   - 方法：**POST**
   - 要求內文：**JSON**，選上一步的辭典
   - 標頭新增兩列：
     - `Authorization` ＝ `Bearer <你的 Token>`
     - `Content-Type` ＝ `application/json`
7. （建議）依結果顯示通知：
   - 加入「**取得辭典值**」，鍵填 `duplicate`，辭典選「URL 內容」
   - 加入「**如果**」：若上一步的值為 `true`，顯示通知「ℹ️ 已存在，沒有重複收藏」；
     否則顯示通知「✅ 已收藏到 Vault」
8. 完成。之後在 IG / Threads 貼文按「**分享 → 收藏到 Vault**」，
   貼文就在背景存進你的後端，只跳一則通知，不會離開 IG/Threads。
   回到本工具（任一裝置）就會看到它，狀態是「待看」，再補標籤／分類／回顧日期即可。

#### 選配：分享時先選分類

想在按收藏時先選分類，在辭典動作前加「**從選單選擇**」（Choose from Menu）
或「**從列表選擇**」，選項放你的分類（固定五類＋自訂類別，如 `Code`、`eyes`、
`理財`），再加一個「**AI自動分類**」選項；辭典多加一個文字項目：
鍵 `collection`，值選選單結果。送出的 JSON 例如：

```json
{
  "url": "https://www.threads.com/@author/post/XXXX",
  "source": "ios-shortcut",
  "collection": "理財"
}
```

- `collection` 填分類名稱（含自訂類別）→ 直接存到該分類，AI 不會覆蓋。
- `collection` 填 `AI自動分類`、`自動分類`、`未分類` 或不填 → 存為未分類，
  由 AI 自動分類（分不出來就保持未分類）。
- 同一篇重複收藏時：原收藏沒分類會補上這次選的；原已有分類不會被覆蓋。

> ⚠️ Token 寫在捷徑裡，請勿把這個捷徑分享給別人；若 Token 外洩，
> 重跑 `npx wrangler secret put API_TOKEN` 換一組新的，並更新 App 與捷徑裡的值。

## 備援：免後端模式

不想用後端、或後端還沒部署好時：

### iOS 捷徑（開啟網頁自動存入）

1. 同上建立捷徑，開啟「在分享選單中顯示」，類型勾 URL 與文字。
2. 「從輸入取得 URL」→「取得列表中的項目」第 1 個 →「**URL 編碼**」。
3. 「**文字**」動作，內容填
   `https://<你的帳號>.github.io/<repo 名稱>/?autosave=1&source=ios-shortcut&url=`
   後面接「URL 編碼」的結果。
4. 「**開啟 URL**」，網址選上一步文字。
5. 分享時會跳到本工具並**直接存入**，畫面顯示「已收藏」或「已存在」，
   網址參數會自動清除，重新整理不會重複新增。
   想先填標籤再存，把 `autosave=1&` 拿掉，就改成預填表單等你確認。

此模式資料只存在該裝置瀏覽器；換裝置靠「備份」匯出／匯入 JSON。

### Android / 電腦 Chrome（PWA 分享）

用 Chrome 開啟網站並安裝為應用程式後，本工具會出現在系統分享選單
（`share_target`）；從 IG/Threads 分享過來會自動存入並顯示結果。
iOS Safari 不支援此功能，所以 iPhone 請用上面的捷徑。

### 其他入口

- **Bookmarklet**：網站「快速收藏與說明」區有現成程式碼，存成書籤後在貼文頁點一下即收藏。
- **網址參數**：`?url=`、`?text=`、`?title=` 分享參數會直接存入收藏庫。

## 隱私與資料模型

- **GitHub repo 裡只有程式碼**，沒有你的任何收藏資料、Token 或帳號資訊。
- 免後端模式：資料只存在裝置瀏覽器的 localStorage；清除瀏覽器資料會遺失，
  請定期在「備份」匯出 JSON。
- 後端模式：資料存在**你自己** Cloudflare 帳號的 D1 資料庫，所有讀寫都要你的 Token；
  本專案作者無法存取。前端設定（網址 + Token）只存在各裝置的 localStorage。
- 本工具不登入、不爬取 Instagram / Threads，只處理你主動分享的連結。

每篇收藏的欄位：`url`、`platform`、`author`、`type`、`postId`、`title`、`notes`、
`tags`、`collection`、`status`、`priority`、`reviewDate`、時間欄位、`source`，
以及 AI 欄位 `previewUrl`、`aiSummary`、`keyPoints`、`transcript`、`caption`、
`fetchStatus`（pending／fetching／done／partial／failed／uploaded）、
`analysisStatus`、`mediaType`、`fetchError`。

## 為什麼不能自動匯入 IG / Threads 的「已收藏」清單？

Instagram 與 Threads 沒有提供讓一般使用者讀取自己收藏清單的官方 API，
未登入也讀不到私人收藏；用非官方方式登入抓取有違反平台條款與帳號被鎖的風險。
所以本工具採「**分享即收藏**」：你在 App 內按分享、工具負責存入、整理、提醒與搜尋。
若未來官方 API 開放讀取收藏，再加入自動同步（見路線圖）。

## 專案結構

```
index.html                  主頁面
styles.css                  樣式（手機優先、深色模式）
app.js                      UI 邏輯（localStorage、同步、分享存入）
lib/core.js                 純邏輯：連結解析/去重/搜尋/排序/分享參數/合併（可單元測試）
manifest.webmanifest        PWA（含 Android/桌面 share_target）
sw.js                       Service Worker（相對路徑，支援 Pages 子路徑）
icons/                      圖示（icon.svg、icon-192/512.png、apple-touch-icon.png）
worker/                     選用後端（Cloudflare Worker + D1）
  src/index.js              API：/items CRUD、背景 enrich、Workers AI 分析、上傳備援
  schema.sql                D1 資料表（v2，含 AI 欄位）
  migrations/               既有資料庫 additive migration
  wrangler.toml.example     部署設定範例（複製為 wrangler.toml 後填 database_id）
tests/                      Node 單元測試（核心邏輯 + Worker API，含假 D1）
.github/workflows/pages.yml GitHub Pages 自動部署
```

## 路線圖

- 官方 API 若開放讀取 IG/Threads 收藏，加入自動匯入。
- 標籤自動完成、批量編輯、依分類的統計圖。
- 回顧提醒推播（需後端排程 + Web Push）。
- 匯入其他工具（Notion / Raindrop 等）的 CSV。

## 授權

[MIT](LICENSE)
