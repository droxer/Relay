# Relay

<p align="center">
  <img src="assets/brand/relay-logo.svg" alt="Relay 標誌" width="380">
</p>

<p align="center"><strong>Relay — 讓工作繼續。</strong></p>

<p align="center">
  <a href="README.md">English</a> ·
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="README.zh-TW.md">繁體中文</a>
</p>

**你離開電腦，AI 接著做。**

用 Relay 把任務交給 AI 團隊，隨時用手機或電腦追蹤進度、審閱成果。智慧體可以在雲端主機或本機協作。每個步驟由誰執行、何時需要你核准，都由你決定。

Relay 支援 Codex、Claude Code、Pi、OpenCode、Google Antigravity CLI 和 [Grok Build](#使用-grok-build)。 [電腦與執行時設定](packages/relay-daemon/README.md)

<p align="center">
  <img src="docs/images/relay-threads-zh-TW.png" alt="Relay 桌面對話：即時檢視智慧體工作與團隊交接" width="960">
</p>

## 從收到錯誤回報到驗收修正

假設使用者回報，匯出空白報表時應用程式會當機。開啟對應的專案，把以下任務交給智慧體。

> 請先寫一個測試，重現匯出空白報表時的當機問題，再修正錯誤。請附上程式碼變更和修正前後的測試結果。

1. **請另一個智慧體複查。** 讓同一工作區裡的另一個智慧體檢查只有欄位名稱的報表能否正常匯出。
2. **在手機上驗收。** 開啟任務，比較測試結果並查看程式碼變更。你可以驗收，也可以說明哪裡還需要修改。
3. **持續檢查。** 設定[自動化](docs/guides/automations.md)，每晚執行迴歸測試。如果團隊每次修正都要經過相同的審查步驟，可以將它們存成[工作流程](docs/guides/team-workflows.md)。

## 選擇智慧體的執行環境

Relay 後端負責安排任務、記錄結果。常駐程式在你選擇的裝置上執行智慧體。執行任務的裝置需要保持連線，你可以關閉瀏覽器，稍後再回來查看。

- **雲端主機。** 如果 Relay 後端也部署在雲端，闔上筆電後，雲端主機仍能繼續執行任務。自行部署 Relay 時，請參閱[雲端主機設定指南](docs/guides/deployment.md#cloud-computers-on-fly-machines)。
- **本機。** [連接 macOS、Linux 或 Windows 電腦](docs/api.md#personal-computer-installation)，沿用現有的專案資料夾和開發工具。任務執行期間，請讓電腦保持喚醒。

已有 Relay 帳號？請參閱[首次執行指南](docs/guides/accounts.md#first-run)。想自行部署 Relay？請前往[快速開始](#快速開始)。

## 功能特色

### 安排專案任務，自動處理重複工作

- **任務與待分類工作。** 在可篩選的清單或看板中整理獨立任務和專案任務。可以指派智慧體或工作流程，設定優先順序、截止日期和標籤，加入私人附件，並指定專案先決任務。你可以手動啟動任務，也可以讓 Relay 在有空餘容量時派送已就緒的任務。[任務生命週期](docs/guides/task-lifecycle.md) · [任務附件](docs/api.md#task-attachments)
- **任務審閱與歷史。** 查看任務由誰建立、修改和執行。核對驗收條件、智慧體報告和留存的證據。可以驗收結果、要求修改，或在啟動前設為自動驗收。取消或重新開啟任務時可以繼續查看歷史記錄。[任務審閱](docs/api.md#task-review) · [任務流轉與驗收](docs/api.md#task-flow-and-acceptance)
- **專案。** 在持久工作區儲存專案簡介、智慧體名單、任務、自動化與討論。可以建立工作區或連結現有目錄，釘選討論，審閱智慧體草擬的初始設定和上下文建議，並可在專案概覽中建立選用的私有專案機器人來回報進度、擬定包含先決任務的計畫或準備批次任務變更供你套用。封存後仍可查看專案歷史。[專案](docs/api.md#projects) · [智慧體草擬專案設定](docs/api.md#project-brief-agent-drafted-setup-and-context-suggestions) · [專案機器人](#專案機器人)
- **自動化。** 可以手動觸發智慧體或工作流程，依含時區的排程（包括 cron 或單次執行）觸發，也可以透過任務事件、執行事件或經過驗證的 Webhook 觸發。可以組合觸發條件、預覽排程、暫停或恢復自動化，並檢視各次執行與輸出。反覆失敗時，Relay 可以暫停自動化。[自動化指南](docs/guides/automations.md)

### 組建 AI 團隊，安排分工

- **智慧體。** 接受就緒執行時提供的預設智慧體，或建立自己的智慧體。可以選擇電腦、執行時、模型策略與角色，設定資歷級別和指令，查看可用狀態與活動，並設定允許接收委派工作的同伴智慧體。[智慧體](docs/guides/agents.md) · [委派權限](docs/api.md#agent-delegation-permissions)
- **直接委派與故障自動移交。** 無需預先建立工作流程，智慧體即可在同一台電腦與同一工作區內將限定範圍的子工作直接委派給其他符合條件的智慧體，待其完成後收回結果並核查驗收。當常駐程式確認執行時失敗後，Relay 可以自動將下一輪移交給其他符合條件的智慧體（優先切換不同執行時），並附帶失敗資訊與先前輸出繼續推進。專案內的委派與移交始終限定在已啟用的專案成員名單內。[委派與移交](docs/guides/automations.md#delivery-and-recovery) · [領域詞彙表](GLOSSARY.md#language)
- **自訂工作流程。** 為專案或單台電腦上的獨立工作建立可重複使用的步驟。為每一步指定智慧體、指令、驗收條件和選用的人工核准。審查要求修改時，可以依設定的次數上限重複步驟。支援的 BoxLite 電腦還能在隔離的工作區副本中執行平行階段與獨立審查。[工作流程指南](docs/guides/team-workflows.md)
- **工作流程執行。** 可以直接啟動專案工作流程，也可以將工作流程指派給任務和自動化。在執行記錄中查看流程圖、核准步驟並重試失敗的步驟。已儲存的舊版團隊與預先定義工作流程指派仍可透過相容流程執行。[工作流程執行](docs/guides/team-workflows.md#execution) · [舊版團隊相容性](docs/guides/team-workflows.md#unified-entry-and-compatibility)
- **技能。** 瀏覽公開技能、發佈私人或公開技能、上傳技能套件或從 GitHub 匯入。可以預覽技能檔案並匯出 ZIP 套件。版本歷史保留每次發佈的內容，你可以將某個版本設為穩定版，並將穩定版、最新版或指定版本指派給智慧體、專案或其他支援的範圍。[技能指南](docs/guides/skills.md)

### 追蹤進度、處理核准與審閱

- **首頁。** 集中查看待回答的問題、待核准的請求和待審閱的結果，以及正在執行或已就緒的工作、即將到期的任務、阻礙事項、專案進度和個人用量。
- **活動與會話。** 瀏覽各電腦與專案的會話、任務執行和自動化執行。追蹤即時輸出，重開歷史會話或修改標題。可以用 `@` 提及智慧體、附加圖片、將後續訊息加入佇列並編輯，或向支援的執行傳送即時指令。可以將建議的下一步建立為任務。[即時活動](docs/api.md#live-thread-activity) · [訊息佇列](GLOSSARY.md#thread-message-queue) · [圖片附件](docs/api.md#thread-image-attachments)
- **人工介入與復原。** 回答結構化問題並核准工作流程步驟。可以逐一允許或拒絕工具請求，也可以對 Relay 管理的工具請求選擇自動允許。可以停止或重新執行，繼續支援的執行時會話，交接給其他智慧體，或確認失去連線的執行已結束。[任務工具權限](docs/api.md#task-tool-permissions) · [會話工具權限](docs/api.md#thread-tool-permissions) · [執行與復原](docs/api.md#thread-execution-and-deferred-deletion)
- **工作區與產出。** 瀏覽專案檔案，開啟會話、任務和自動化執行產生的交付成果。可以預覽語法醒目提示的原始碼、Markdown、HTML、PDF、Office 檔案、圖片、音訊、影片、筆記本、表格、JSON、差異、Mermaid 圖、ZIP 內容和字型。後續工作和重試可以繼續使用原工作區，任務審閱會連結到記錄中的產出版本。[工作區與產出](docs/api.md#task-workspace-and-artifact-continuity) · [任務審閱](docs/api.md#task-review)

### 連接開發工具和通訊軟體

- **連線。** 設定服務提供者後，可以授權 Codex 或 Claude 為特定會話、任務或自動化讀取外部資料。選擇要讀取 Issue 的 GitHub 儲存庫，或選擇 Gmail 收件匣，並指定是否允許讀取郵件本文。可以連線多個帳戶，也可以在設定中撤銷存取權限。[連線指南](docs/guides/connections.md)
- **GitHub Issue 匯入。** 預覽並選擇 Issue，建立附有來源連結和標籤的 Relay 任務。支援公開儲存庫，也可以透過已授權的 GitHub 連線匯入私人儲存庫的 Issue。[Issue 匯入指南](docs/guides/github-connection.md)
- **Relay MCP。** 為智慧體和相容用戶端提供有權限範圍的工具，可用於讀取專案上下文、處理任務和自動化，以及執行專案機器人操作。[Relay MCP](#relay-mcp)
- **HTTP API 與頻道。** 可以使用版本化的 API、互動式 OpenAPI 文件和可恢復的會話事件串流。內建頻道支援透過飛書和 Telegram 私訊與依專案個別啟用的專案機器人互動；選用的閘道 API 支援透過獨立執行的用戶端接入 Discord 和 Lark。[頻道](#頻道) · [HTTP API](docs/api.md) · [頻道設定指南](docs/guides/chat-integrations.md)

### 管理雲端主機、本機和帳戶

- **受管理的執行環境。** 可以配置受管理的雲端電腦，也可以用 BoxLite 隔離執行環境。常駐程式可以重新連線、續訂命令租約並補送未送達的執行報告。管理員可以查看電腦狀態和配置記錄，恢復失敗的配置作業。[雲端電腦](docs/guides/deployment.md#cloud-computers-on-fly-machines) · [常駐程式交付與復原](docs/guides/node-heartbeats.md)
- **個人電腦。** 可以透過瀏覽器或手動方式登錄 macOS、Linux 和 Windows 電腦。查看執行時就緒狀態、模型、回報的訂閱用量和執行容量，重新偵測或停用執行時，查看診斷資訊，並透過 `relay update` 更新已安裝的用戶端。[電腦設定](docs/api.md#personal-computer-installation) · [疑難排解](docs/local-development.md#personal-computer-setup-troubleshooting)
- **帳戶與管理主控台。** 使用使用者名稱或電子郵件登入。管理員可以管理使用者、電子郵件邀請、選用的公開等候名單、密碼重設、組織限額與個別使用者限額，並查看電腦與智慧體清單，以及按日期篩選的活動和令牌用量。[帳戶與入門](docs/guides/accounts.md) · [管理報表](docs/guides/backend-operations.md#grouped-dashboard-token-metrics)
- **設定與網頁應用程式。** 更新個人資料或密碼，管理及合併標籤，選擇通知類型並開啟桌面通知。支援鍵盤快捷鍵和命令面板、淺色和深色主題或跟隨系統，以及英文、簡體中文和繁體中文。可以在桌面或手機上將 Relay 安裝為網頁應用程式。[個人設定](docs/api.md#personal-account-settings) · [標籤](docs/api.md#personal-tag-catalog) · [通知](docs/api.md#notification-inbox) · [應用程式安裝](docs/guides/pwa.md)

### 自行託管與維運

- **部署。** 可以由後端提供靜態網頁應用程式，也可以獨立託管前端。儲存庫提供 Railway 和 Cloudflare 部署指令碼、Vercel 前端部署方案，以及負責排程和維護的獨立背景處理程序。[部署](deploy/README.md) · [Vercel 方案](docs/guides/deployment.md) · [背景工作](docs/guides/background-jobs.md)
- **資料與維護。** 支援 PostgreSQL 遷移和資料庫備份，可以查看儲存用量和後端日誌，也可以使用 R2 儲存產出快照與技能套件。[資料庫遷移](backend/migrations/README.md) · [後端維運](docs/guides/backend-operations.md) · [R2 儲存](docs/guides/deployment-cloudflare.md#6-r2-for-artifact-snapshots-and-skill-bundles-optional)

## Relay MCP

透過 Relay MCP，你可以在 Codex、Claude Code、OpenCode、Pi，以及其他支援 MCP Streamable HTTP 的用戶端處理 Relay 工作。智慧體可執行的操作取決於電腦或專案授權。

- **記錄後續工作。** 請已啟用的專案智慧體查看待辦清單與審閱證據，把發現的問題登記為任務。它也可以更新自己建立的任務。
- **安排定期工作。** 請已註冊電腦上的智慧體建立一個獨立自動化，每晚執行測試。
- **協調專案工作。** 詢問專案機器人哪些任務受阻、接下來該做什麼。專案機器人可以管理專案任務與自動化、啟動或停止任務執行、建立工作流程，也可以擬定一批任務變更，由專案擁有者審閱和套用。

使用 **Streamable HTTP** 連線至 `https://api.get-relay.cc/api/v1/mcp`，並傳送 `Authorization: Bearer <Relay MCP token>` 標頭。自託管時，在你的後端位址後加上 `/api/v1/mcp`。

直接連線的用戶端可讀取獲授權的專案，並可依令牌授權管理獨立任務與自動化。專案機器人在 Relay 管理的執行中使用其角色權限。註冊電腦後，Relay 也可以為受支援的本機智慧體執行時自動設定 MCP。

[連線與權限指南](docs/guides/project-manager.md#local-agent-runtimes) · [MCP 令牌 API](docs/api.md#relay-mcp-bearer-token-api)

## 專案機器人

**專案機器人（Project Bot）**是在專案概覽中建立的選用私有智慧體，用於統籌該專案的日常工作。它的資料與會話記錄僅歸屬於目前專案，不會出現在帳號全域智慧體清單中。

- **能做什麼。** 透過專案概覽中的**討論**或在專案會話中 `@名稱` 提及它，即可總結近期進度與阻礙事項、管理專案任務與自動化、啟動或停止任務執行、儲存可重複使用的工作流程，並透過 Relay MCP 擬定批次任務提案。
- **職責邊界。** 專案機器人僅負責協調，不直接承接任務、自動化或工作流程步驟的執行（具體執行仍由專案內的其他智慧體完成）。批次任務提案仍需專案擁有者審閱並套用，任務驗收與異常執行對帳也由人把關。
- **建立與管理。** 開啟專案概覽並選擇**建立專案機器人**，設定名稱、智慧體執行時、角色、選用模型與資歷級別及機器人圖示。後續可透過**編輯機器人**在不遺失身分與歷史的情況下更新設定，或**刪除機器人**（既有任務與討論歷史會保留）。
- **接入聊天頻道。** 可在專案機器人設定中個別啟用已啟用的[飛書或 Telegram 頻道](#頻道)，直接在聊天軟體私訊中與它對話。

[專案機器人指南](docs/guides/project-manager.md)

## 頻道

透過頻道（Channels），你可以在**飛書**或 **Telegram** 私訊中直接傳訊息給專案機器人並收到回覆，無需切換應用程式。

- **目前支援的頻道。** 內建頻道支援**飛書（Feishu）**和 **Telegram** 私訊文字訊息（忽略群組與附件）。Discord 和 Lark 並非內建頻道，僅透過選用閘道 API 搭配獨立執行的外部用戶端接入。
- **設定入口。** 在 Relay 中開啟**資源 → 頻道**建立並管理個人頻道（每位登入使用者僅管理自己的頻道），再到對應**專案機器人**的設定中分別選擇**飛書**或 **Telegram** 頻道（每個機器人預設關閉）。自行託管執行個體預設關閉頻道功能，需要設定後端 `RELAY_CHANNELS_ENABLED=1`、`RELAY_CHAT_SECRET_KEY`（Fernet 金鑰），並在建置前端時設定 `NEXT_PUBLIC_RELAY_CHANNELS_ENABLED=1`。
- **必要權限。**
  - **飛書：** 在[飛書開放平台](https://open.feishu.cn/)建立企業自建應用程式並啟用機器人，授予接收私訊與以應用程式身分傳送訊息的權限，以 HTTP 回呼訂閱 `im.message.receive_v1`（Encrypt Key 留空），並將應用程式發布給目標使用者。
  - **Telegram：** 透過 `@BotFather`（`/newbot`）建立機器人並取得 Bot Token。Telegram 每個機器人僅支援一個 Webhook，請為每個頻道使用獨立機器人。
  - **Relay 權限範圍：** 已連結的聊天帳號將擁有專案擁有者的專案機器人權限（包含管理專案任務與啟動執行），請僅連結你本人或可信帳號。

### 基本接入步驟

1. 在飛書開放平台或 Telegram（`@BotFather`）建立機器人並準備憑證（飛書需要 App ID、App Secret、Verification Token；Telegram 需要 Bot Token）。
2. 在 Relay 中開啟**資源 → 頻道**，建立**飛書**或 **Telegram** 頻道，填入公開 HTTPS 後端位址與憑證。飛書需將 Relay 顯示的回呼網址貼到應用程式事件訂閱；Telegram 點選**註冊 Webhook**。
3. 私訊機器人傳送 `/link`，在 10 分鐘內將機器人回覆貼到 Relay 的**連結帳號**中，接著點選**檢查設定**並**啟用**。
4. 開啟專案的**專案機器人**設定，在**飛書**或 **Telegram** 下選擇已啟用的頻道並儲存。

### 使用範例：從傳送訊息到收到回覆

假設你的專案機器人名為 `Atlas`，且已為其啟用飛書或 Telegram 頻道：

1. **傳送私訊**給機器人（頻道僅綁定一個機器人時直接傳文字即可；綁定多個機器人時用 `@名稱` 指定）：
   ```text
   @Atlas 哪些任務阻礙了發布？
   ```
2. **Relay 路由並執行。** Relay 會將訊息寫入你與 `Atlas` 專屬的專案會話（在**討論**清單中標明來源頻道）並開始執行。
3. **視需要在聊天中回覆核准。** 若 `Atlas` 在 5 分鐘回覆視窗內請求工具權限或提問，Relay 會在聊天中傳送預覽與 `/allow`、`/deny`、`/answer` 或 `/pick` 指令，直接複製對應指令回覆即可。
4. **收到回覆。** 在 5 分鐘回覆視窗內，`Atlas` 會直接將摘要回覆到你的飛書或 Telegram 私訊中（例如列出受阻任務與建議下一步）。較長回覆會拆分為最多 3 則編號訊息，完整對話與工作區檔案保留在 Relay 中。

[頻道設定指南](docs/guides/chat-integrations.md) · [專案機器人指南](docs/guides/project-manager.md) · [HTTP API](docs/api.md)

## 介面預覽

在首頁查看執行中和等待你審核的任務。用手機開啟對話，追蹤智慧體之間的交接，或在任務清單中查看各專案的進度。

<p align="center">
  <img src="docs/images/relay-home-zh-TW.png" alt="Relay 桌面首頁：待處理佇列與正在執行的工作" width="960">
</p>

<p align="center">
  <img src="docs/images/relay-home-mobile-zh-TW.png" alt="手機上的 Relay 首頁" width="250">
  <img src="docs/images/relay-threads-mobile-zh-TW.png" alt="手機上的 Relay 智慧體對話" width="250">
  <img src="docs/images/relay-issues-mobile-zh-TW.png" alt="手機上的 Relay 任務清單" width="250">
</p>

桌面和手機截圖使用深色主題與示範資料。[截圖產生方式](docs/local-development.md#readme-snapshots)

## 快速開始

以下步驟會在本機啟動 Relay 後端。若要設定雲端主機，請參閱[雲端部署指南](docs/guides/deployment.md#cloud-computers-on-fly-machines)。雲端主機需要能透過公開網址存取後端。

你需要 Node.js 22.19+、npm、Python 3.14、uv 和 PostgreSQL。BoxLite 設定與 Web 開發伺服器的用法請參閱[本機開發指南](docs/local-development.md)。

以下命令均在儲存庫根目錄執行。

### 1. 安裝與設定

```bash
npm install
cp backend/.env.example backend/.env
npm run build -w web
```

### 2. 初始化資料庫與管理員帳戶

建立 `backend/.env` 中 `RELAY_DATABASE_URL` 指定的 PostgreSQL 角色與資料庫。範例使用 `localhost:5432` 上的角色 `relay` 和資料庫 `relay`。執行遷移後，建立第一個管理員帳戶並設定密碼。

```bash
make backend-migrate
script/init_users.sh --email 'admin@example.com' --password 'choose-a-strong-password'
```

### 3. 啟動 Relay 並執行智慧體

```bash
make backend
```

1. 開啟 <http://127.0.0.1:8790>，用 `admin` 或你填寫的電子郵件地址登入。
2. 選擇執行環境已就緒的雲端主機，或連接本機。若選擇在本機執行，請先安裝並設定支援的智慧體執行環境。在 Relay 中開啟**電腦 → 連線電腦**，執行適用於該系統的安裝命令，選擇工作區目錄，再到瀏覽器確認。
3. 執行時就緒後，接受建立預設智慧體的提示，或自行建立一個智慧體。開啟**新會話**，選擇智慧體並傳送訊息。[首次執行指南](docs/guides/accounts.md#first-run)

### 使用 Google Antigravity

在已連線至 Relay 的個人電腦上安裝 1.5.0 或更新版本的 Google Antigravity CLI（`agy`）。執行 `agy` 登入，再執行 `agy models` 確認設定。在 Relay 中開啟該電腦，選擇**重新檢測執行時**。建立智慧體時選擇 **Google Antigravity**。

### 使用 Grok Build

1. 在已連線至 Relay 的個人電腦上[安裝 Grok Build CLI](https://github.com/xai-org/grok-build#installing-the-released-binary)。
2. 使用執行 Relay Daemon 的帳號執行 `grok login`，或在 Daemon 的環境中設定 `XAI_API_KEY`。執行 `grok models` 檢查是否能列出模型。
3. 在 Relay 中開啟該電腦，選擇**重新檢測執行時**，然後在建立智慧體時選擇 **Grok Build**。

Grok Build 需要 Daemon 0.1.39 或更新版本。在已連線的電腦上執行 `relay update` 即可更新 Daemon。

## 瞭解更多

- [文件](docs/README.zh-TW.md) · [本機開發](docs/local-development.md) · [參與貢獻](CONTRIBUTING.md)
- [領域術語](GLOSSARY.md) · [系統架構](docs/system-architecture.md)

## 授權

[Apache-2.0](LICENSE)。第三方元件與素材仍遵循各自的授權條款。
