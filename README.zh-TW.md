# Relay

<p align="center">
  <img src="assets/brand/relay-logo.svg" alt="Relay 標誌" width="380">
</p>

<p align="center"><strong>Relay — 讓工作持續推進。</strong></p>

<p align="center">
  <a href="README.md">English</a> ·
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="README.zh-TW.md">繁體中文</a>
</p>

**即使你暫時離開，智慧體也能繼續工作。**

Relay 幫你向 AI 團隊分配工作，並透過手機或電腦審閱結果。智慧體在連線的本機或雲端電腦上執行，Relay 負責協調工作並保留紀錄。

Relay 支援 Codex、Claude Code、Pi、OpenCode、Google Antigravity CLI 和 Grok Build。[電腦與執行時設定](packages/relay-daemon/README.md)

<p align="center">
  <img src="docs/images/relay-threads.png" alt="Relay 桌面對話中的智慧體工作與交接" width="960">
</p>

## 你可以做什麼

- **用任務管理工作。** 建立任務，設定優先順序、到期日、附件和前置條件。指派智慧體或工作流程，在清單或看板中追蹤進度並審閱結果。[任務生命週期](docs/guides/task-lifecycle.md)
- **組織專案。** 在一個工作區中管理任務、智慧體、討論和自動化。使用專案機器人總結進度、找出阻礙並協調工作。[專案](docs/api.md#projects) · [專案機器人](docs/guides/project-manager.md)
- **組建 AI 團隊。** 為不同角色設定智慧體，讓它們委派工作。建立包含多個步驟、審閱和核准關卡的可重複使用工作流程。[智慧體](docs/guides/agents.md) · [工作流程](docs/guides/team-workflows.md)
- **自動處理重複工作。** 依排程、事件或 webhook 執行智慧體或工作流程，並查看每次執行及其結果。[自動化](docs/guides/automations.md)
- **隨時追蹤並掌控工作。** 查看即時對話、傳送後續訊息、回答問題，並核准或拒絕請求。在手機或電腦上審閱檔案、產出和任務歷史。[對話](docs/api.md#live-thread-activity) · [任務審閱](docs/api.md#task-review)
- **連接常用工具。** 匯入 GitHub 議題，讓智慧體在授權範圍內存取支援的連線，透過相容客戶端使用 Relay MCP，或透過飛書或 Telegram 與專案機器人聊天。[連線](docs/guides/connections.md) · [Relay MCP](docs/guides/project-manager.md#local-agent-runtimes) · [頻道](docs/guides/chat-integrations.md)
- **選擇執行環境。** 連接個人電腦或使用雲端電腦。智慧體在選定的工作區中工作，Relay 負責協調執行。[電腦設定](docs/api.md#personal-computer-installation) · [雲端電腦](docs/guides/deployment.md#cloud-computers-on-fly-machines)

前往 **[get-relay.cc](https://get-relay.cc)** 使用 Relay。已有帳號可參閱[首次執行指南](docs/guides/accounts.md#first-run)；自行部署請參考[本機開發](docs/local-development.md)和[部署指南](deploy/README.md)。

## 瞭解更多

[文件](docs/README.zh-TW.md) · [參與貢獻](CONTRIBUTING.md) · [領域詞彙表](GLOSSARY.md) · [架構](docs/system-architecture.md)

## 授權

[Apache-2.0](LICENSE)。第三方元件與資源保留各自的授權。
