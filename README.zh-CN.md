# Relay

<p align="center">
  <img src="assets/brand/relay-logo.svg" alt="Relay 标志" width="380">
</p>

<p align="center"><strong>Relay — 让工作持续推进。</strong></p>

<p align="center">
  <a href="README.md">English</a> ·
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="README.zh-TW.md">繁體中文</a>
</p>

**即使你暂时离开，智能体也能继续工作。**

Relay 帮你向 AI 团队分配工作，并通过手机或电脑审阅结果。智能体在连接的本地电脑或云端电脑上运行，Relay 负责协调工作并保留记录。

Relay 支持 Codex、Claude Code、Pi、OpenCode、Google Antigravity CLI 和 Grok Build。[电脑与运行时配置](packages/relay-daemon/README.md)

<p align="center">
  <img src="docs/images/relay-threads.png" alt="Relay 桌面会话中的智能体工作与交接" width="960">
</p>

## 你可以做什么

- **用任务管理工作。** 创建任务，设置优先级、截止日期、附件和前置条件。分配智能体或工作流，在列表或看板中跟踪进度并审阅结果。[任务生命周期](docs/guides/task-lifecycle.md)
- **组织项目。** 在一个工作区中管理任务、智能体、讨论和自动化。使用项目机器人总结进度、发现阻碍并协调工作。[项目](docs/api.md#projects) · [项目机器人](docs/guides/project-manager.md)
- **组建 AI 团队。** 为不同角色配置智能体，让它们委派工作。创建包含多个步骤、审阅和审批节点的可复用工作流。[智能体](docs/guides/agents.md) · [工作流](docs/guides/team-workflows.md)
- **自动处理重复工作。** 按计划、事件或 webhook 运行智能体或工作流，并查看每次运行及其结果。[自动化](docs/guides/automations.md)
- **随时跟进并掌控工作。** 查看实时会话、发送后续消息、回答问题，并批准或拒绝请求。在手机或电脑上审阅文件、产物和任务历史。[会话](docs/api.md#live-thread-activity) · [任务审阅](docs/api.md#task-review)
- **连接常用工具。** 导入 GitHub 议题，让智能体在授权范围内访问支持的连接，通过兼容客户端使用 Relay MCP，或通过飞书或 Telegram 与项目机器人聊天。[连接](docs/guides/connections.md) · [Relay MCP](docs/guides/project-manager.md#local-agent-runtimes) · [频道](docs/guides/chat-integrations.md)
- **选择运行环境。** 连接个人电脑或使用云端电脑。智能体在选定的工作区中工作，Relay 负责协调运行。[电脑设置](docs/api.md#personal-computer-installation) · [云端电脑](docs/guides/deployment.md#cloud-computers-on-fly-machines)

访问 **[get-relay.cc](https://get-relay.cc)** 使用 Relay。已有账号可查看[首次运行指南](docs/guides/accounts.md#first-run)；自行部署请参考[本地开发](docs/local-development.md)和[部署指南](deploy/README.md)。

## 了解更多

[文档](docs/README.zh-CN.md) · [参与贡献](CONTRIBUTING.md) · [领域词汇表](GLOSSARY.md) · [架构](docs/system-architecture.md)

## 许可证

[Apache-2.0](LICENSE)。第三方组件和资源保留各自的许可证。
