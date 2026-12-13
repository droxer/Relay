# Relay

<p align="center">
  <img src="assets/brand/relay-logo.svg" alt="Relay 标志" width="380">
</p>

<p align="center"><strong>Relay——AI 团队的控制平面</strong></p>

<p align="center">
  <a href="README.md">English</a> ·
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="README.zh-TW.md">繁體中文</a>
</p>

在个人或托管电脑上运行 AI 智能体，通过桌面或手机跟进工作。你可以发起对话、指派任务，或让多个智能体按工作流协作，并支持智能体间的直接委派与运行时故障后的自动移交。Relay 支持 Codex、Claude Code、Pi、OpenCode、Google Antigravity CLI 和 [Grok Build](#使用-grok-build)。

后端负责协调工作。Relay 守护进程可以在个人电脑上直接运行智能体，也可以在托管云电脑或 BoxLite 沙箱中运行。[电脑与运行时配置](packages/relay-daemon/README.md)

<p align="center">
  <img src="docs/images/relay-threads-zh-CN.png" alt="Relay 桌面对话：实时查看智能体工作与团队交接" width="960">
</p>

## 功能特性

### 首页、会话与文件

- **首页。** 集中查看待回答的问题、待批准的请求和待审阅的结果，以及正在运行或已就绪的工作、临近的截止日期、阻塞项、项目进度和个人用量。
- **活动与会话。** 浏览各电脑和项目的会话、任务运行与自动化运行。跟进实时输出，重开历史会话或修改标题。可以用 `@` 提及智能体、附加图片、将后续消息加入队列并编辑，或向受支持的运行发送即时指令。可以把建议的下一步创建为任务。[实时活动](docs/api.md#live-thread-activity) · [消息队列](CONTEXT.md#thread-message-queue) · [图片附件](docs/api.md#thread-image-attachments)
- **人工干预与恢复。** 回答结构化问题并批准工作流步骤。可以逐一允许或拒绝工具请求，也可以对 Relay 管理的工具请求选择自动允许。可以停止或重新运行，继续受支持的运行时会话，交接给其他智能体，或确认失去联系的运行已经退出。[任务工具权限](docs/api.md#task-tool-permissions) · [会话工具权限](docs/api.md#thread-tool-permissions) · [运行与恢复](docs/api.md#thread-execution-and-deferred-deletion)
- **工作区与产物。** 浏览项目文件，打开会话、任务和自动化运行生成的交付物。可以预览语法高亮的源代码、Markdown、HTML、PDF、Office 文件、图片、音频、视频、笔记本、表格、JSON、差异、Mermaid 图、ZIP 内容和字体。后续工作和重试可继续使用原工作区，任务审阅会链接到记录中的产物版本。[工作区与产物](docs/api.md#task-workspace-and-artifact-continuity) · [任务审阅](docs/api.md#task-review)

### 任务、项目与自动化

- **任务与待分流工作。** 在可筛选的列表或看板中整理独立任务和项目任务。可以指派智能体或工作流，设置优先级、截止日期和标签，添加私有附件，并指定项目先决任务。你可以手动启动任务，也可以让 Relay 在有空余容量时派发已就绪的任务。[任务生命周期](docs/guides/task-lifecycle.md) · [任务附件](docs/api.md#task-attachments)
- **任务审阅与历史。** 查看任务由谁创建、修改和运行。核对验收标准、智能体报告和留存的证据。可以验收结果、要求修改，或在启动前设为自动验收。取消或重新打开任务时可以继续查看历史记录。[任务审阅](docs/api.md#task-review) · [任务流转与验收](docs/api.md#task-flow-and-acceptance)
- **项目。** 在持久工作区保存项目简介、智能体名单、任务、自动化和讨论。可以新建工作区或关联现有目录，置顶讨论，审阅智能体起草的初始设置和上下文建议。可以请项目负责人汇报进度、制定含先决任务的计划，或拟定变更供你应用。归档后仍可查看项目历史。[项目](docs/api.md#projects) · [智能体起草项目设置](docs/api.md#project-brief-agent-drafted-setup-and-context-suggestions) · [项目负责人](docs/guides/project-manager.md)
- **自动化。** 可以手动触发智能体或工作流，按带时区的计划（包括 cron 或单次运行）触发，也可以用任务事件、运行事件或经过身份验证的 Webhook 触发。可以组合触发条件、预览计划、暂停或恢复自动化，并查看每次运行及其输出。反复失败时，Relay 可以暂停自动化。[自动化指南](docs/guides/automations.md)

### 智能体、工作流与技能

- **智能体。** 接受就绪运行时提供的默认智能体，或创建自己的智能体。可以选择电脑、运行时、模型策略和角色，设置资历级别和指令，查看可用状态与活动，并配置允许接收委派工作的同伴智能体。[智能体](docs/guides/agents.md) · [委派权限](docs/api.md#agent-delegation-permissions)
- **直接委派与故障自动移交。** 无需预先创建工作流，智能体即可在同一台电脑和同一工作区内将限定范围的子工作直接委派给其他符合条件的智能体，待其完成后收回结果并核查验收。当守护进程确认运行时失败后，Relay 可以自动将下一轮移交给其他符合条件的智能体（优先切换不同运行时），并附带失败信息与此前输出继续推进。项目内的委派与移交始终限定在已启用的项目成员名单内。[委派与移交](docs/guides/automations.md#delivery-and-recovery) · [领域词汇表](CONTEXT.md#language)
- **自定义工作流。** 为项目或单台电脑上的独立工作创建可复用的步骤。为每一步指定智能体、指令、验收标准和可选的人工审批。评审要求修改时，可以按设置的次数上限重复步骤。受支持的 BoxLite 电脑还能在隔离的工作区副本中执行并行阶段和独立评审。[工作流指南](docs/guides/team-workflows.md)
- **工作流运行。** 可以直接启动项目工作流，也可以将工作流指派给任务和自动化。在运行记录中查看流程图、批准步骤和重试失败步骤。已保存的旧版团队和预定义工作流指派仍可通过兼容流程运行。[工作流运行](docs/guides/team-workflows.md#execution) · [旧版团队兼容](docs/guides/team-workflows.md#unified-entry-and-compatibility)
- **技能。** 浏览公开技能、发布私有或公开技能、上传技能包或从 GitHub 导入。可以预览技能文件并导出 ZIP 包。版本历史保留每次发布的内容，你可以将某个版本设为稳定版，并把稳定版、最新版或指定版本分配给智能体、项目或其他受支持的范围。[技能指南](docs/guides/skills.md)

### 集成

- **连接。** 配置服务提供方后，可以授权 Codex 或 Claude 为特定会话、任务或自动化读取外部数据。选择要读取议题的 GitHub 仓库，或选择 Gmail、Outlook 收件箱，并指定是否允许读取邮件正文。可以连接多个账户，也可以在设置中撤销访问权限。[连接指南](docs/guides/connections.md)
- **GitHub 议题导入。** 预览并选择议题，创建带来源链接和标签的 Relay 任务。支持公开仓库，也可以用已授权的 GitHub 连接导入私有仓库的议题。[议题导入指南](docs/guides/github-connection.md)
- **Relay MCP。** 为智能体和兼容客户端提供有权限范围的工具，可用于读取项目上下文、处理任务和自动化，以及执行项目负责人操作。[Relay MCP](#relay-mcp)
- **HTTP API 与频道。** 可以使用版本化 API、交互式 OpenAPI 文档和可恢复的会话事件流。可选的频道 API 通过独立运行的客户端接入 Discord、Telegram 和 Lark。[HTTP API](docs/api.md) · [聊天集成 API](docs/guides/chat-integrations.md)

### 电脑、账户与管理

- **个人电脑。** 可以通过浏览器或手动方式登记 macOS、Linux 和 Windows 电脑。查看运行时就绪状态、模型、上报的订阅用量和运行容量，重新检测或禁用运行时，检查诊断信息，并通过 `relay update` 更新已安装的客户端。[电脑设置](docs/api.md#personal-computer-installation) · [疑难排查](docs/local-development.md#personal-computer-setup-troubleshooting)
- **托管执行。** 可以配置托管云电脑，也可以用 BoxLite 隔离执行环境。守护进程可以重连、续订命令租约并补发未送达的运行报告。管理员可以查看电脑运行状况和配置记录，恢复失败的配置操作。[云电脑](docs/guides/deployment.md#cloud-computers-on-fly-machines) · [守护进程交付与恢复](docs/guides/node-heartbeats.md)
- **账户与管理控制台。** 使用用户名或邮箱登录。管理员可以管理用户、邮件邀请、可选的公开候补名单、密码重置、组织限额和用户限额，并查看电脑与智能体清单以及按日期筛选的活动和令牌用量。[账户与入门](docs/guides/accounts.md) · [管理报表](docs/guides/backend-operations.md#grouped-dashboard-token-metrics)
- **设置与网页应用。** 更新个人资料或密码，管理和合并标签，选择通知类型并开启桌面通知。支持快捷键和命令面板、浅色和深色主题或跟随系统，以及英语、简体中文和繁体中文。可以在桌面或手机上将 Relay 安装为网页应用。[个人设置](docs/api.md#personal-account-settings) · [标签](docs/api.md#personal-tag-catalog) · [通知](docs/api.md#notification-inbox) · [应用安装](docs/guides/pwa.md)

### 自托管与运维

- **部署。** 可以由后端提供静态网页应用，也可以单独托管前端。仓库提供 Railway 和 Cloudflare 部署脚本、Vercel 前端部署方案，以及负责调度和维护的独立后台进程。[部署](deploy/README.md) · [Vercel 方案](docs/guides/deployment.md) · [后台作业](docs/guides/background-jobs.md)
- **数据与维护。** 支持 PostgreSQL 迁移和数据库备份，可以查看存储用量和后端日志，也可以使用 R2 存放产物快照和技能包。[数据库迁移](backend/migrations/README.md) · [后端运维](docs/guides/backend-operations.md) · [R2 存储](docs/guides/deployment-cloudflare.md#6-r2-for-artifact-snapshots-and-skill-bundles-optional)

## Relay MCP

通过 Relay MCP，你可以在 Codex、Claude Code、OpenCode、Pi，以及其他支持 MCP Streamable HTTP 的客户端里处理 Relay 工作。智能体可执行的操作取决于计算机或项目授权。

- **记录后续工作。** 让已启用的项目智能体查看待办和审阅证据，把发现的问题登记为任务。它也可以更新自己创建的任务。
- **安排定期工作。** 让已注册计算机上的智能体创建一个独立自动化，每晚运行测试。
- **协调项目工作。** 询问项目负责人哪些任务受阻、接下来该做什么。负责人可以管理项目任务和自动化、启动或停止任务运行、创建工作流，也可以拟定一批任务变更，由项目所有者审阅和应用。

使用 **Streamable HTTP** 连接 `https://api.get-relay.cc/api/v1/mcp`，并发送 `Authorization: Bearer <Relay MCP token>` 请求头。自托管时，在你的后端地址后加上 `/api/v1/mcp`。

直接连接的客户端可读取获授权的项目，并可根据令牌授权管理独立任务和自动化。项目负责人在 Relay 管理的运行中使用其角色权限。注册计算机后，Relay 也可以为受支持的本地智能体运行时自动配置 MCP。

[接入与权限指南](docs/guides/project-manager.md#local-agent-runtimes) · [MCP 令牌 API](docs/api.md#relay-mcp-bearer-token-api)

## 界面预览

<p align="center">
  <img src="docs/images/relay-home-zh-CN.png" alt="Relay 桌面首页：待处理队列与正在运行的工作" width="960">
</p>

<p align="center">
  <img src="docs/images/relay-home-mobile-zh-CN.png" alt="手机上的 Relay 首页" width="250">
  <img src="docs/images/relay-threads-mobile-zh-CN.png" alt="手机上的 Relay 智能体对话" width="250">
  <img src="docs/images/relay-issues-mobile-zh-CN.png" alt="手机上的 Relay 任务列表" width="250">
</p>

桌面和手机截图使用深色主题和演示数据。[截图生成方法](docs/local-development.md#readme-snapshots)

## 快速开始

你需要 Node.js 22.19+、npm、Python 3.14、uv 和 PostgreSQL。以下步骤在个人电脑上使用已安装的智能体运行时。BoxLite 配置和 Web 开发服务器的用法见[本地开发指南](docs/local-development.md)。

以下命令均在仓库根目录执行。

### 1. 安装与配置

```bash
npm install
cp backend/.env.example backend/.env
npm run build -w web
```

### 2. 初始化数据库和管理员账户

创建 `backend/.env` 中 `RELAY_DATABASE_URL` 指定的 PostgreSQL 角色和数据库。示例使用 `localhost:5432` 上的角色 `relay` 和数据库 `relay`。运行迁移后，创建第一个管理员账户并设置密码。

```bash
make backend-migrate
script/init_users.sh --email 'admin@example.com' --password 'choose-a-strong-password'
```

### 3. 启动 Relay 并运行智能体

```bash
make backend
```

1. 打开 <http://127.0.0.1:8790>，用 `admin` 或你填写的电子邮箱登录。
2. 在电脑上安装并配置受支持的智能体运行时。在 Relay 中打开**电脑 → 连接电脑**，运行适用于该系统的安装命令，选择工作区目录，然后在浏览器中确认。
3. 运行时就绪后，接受创建默认智能体的提示，或自行创建一个智能体。打开**新会话**，选择智能体并发送消息。[首次运行指南](docs/guides/accounts.md#first-run)

### 使用 Google Antigravity

在已连接到 Relay 的个人计算机上安装 1.5.0 或更高版本的 Google Antigravity CLI（`agy`）。运行 `agy` 登录，然后运行 `agy models` 确认配置。在 Relay 中打开该计算机，选择**重新检测运行时**。创建智能体时选择 **Google Antigravity**。

### 使用 Grok Build

1. 在已连接到 Relay 的个人计算机上[安装 Grok Build CLI](https://github.com/xai-org/grok-build#installing-the-released-binary)。
2. 使用运行 Relay Daemon 的账户执行 `grok login`，或在 Daemon 的环境中设置 `XAI_API_KEY`。运行 `grok models` 检查是否能列出模型。
3. 在 Relay 中打开该计算机，选择**重新检测运行时**，然后在创建智能体时选择 **Grok Build**。

Grok Build 需要 Daemon 0.1.39 或更高版本。在已连接的计算机上运行 `relay update` 即可更新 Daemon。

## 了解更多

- [文档](docs/README.zh-CN.md) · [本地开发](docs/local-development.md) · [参与贡献](CONTRIBUTING.md)
- [领域术语](CONTEXT.md) · [系统架构](docs/system-architecture.md)

## 许可证

[Apache-2.0](LICENSE)。第三方组件和素材仍遵循各自的许可证。
