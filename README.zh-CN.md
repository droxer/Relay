# Relay

<p align="center">
  <img src="assets/brand/relay-logo.svg" alt="Relay 标志" width="380">
</p>

<p align="center"><strong>Relay — 让工作继续。</strong></p>

<p align="center">
  <a href="README.md">English</a> ·
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="README.zh-TW.md">繁體中文</a>
</p>

**你离开电脑，AI 接着干。**

用 Relay 把任务交给 AI 团队，随时用手机或电脑查看进度、审阅结果。智能体可以在云端主机或本地电脑上协作。每一步由谁执行、何时需要你批准，都由你决定。

Relay 支持 Codex、Claude Code、Pi、OpenCode、Google Antigravity CLI 和 [Grok Build](#使用-grok-build)。 [电脑与运行时配置](packages/relay-daemon/README.md)

<p align="center">
  <img src="docs/images/relay-threads-zh-CN.png" alt="Relay 桌面对话：实时查看智能体工作与团队交接" width="960">
</p>

## 从收到缺陷报告到验收修复

假设用户反馈，导出空报表时应用会崩溃。打开对应项目，把下面的任务交给智能体。

> 请先写一个测试，复现导出空报表时的崩溃，再修复问题。把代码改动和修复前后的测试结果发给我。

1. **请另一个智能体复核。** 让同一工作区里的另一个智能体检查只有表头的报表能否正常导出。
2. **在手机上验收。** 打开任务，对比测试结果，查看代码改动。你可以验收修复，也可以说明哪里还需要修改。
3. **持续检查。** 设置[自动化](docs/guides/automations.md)，每晚运行回归测试。如果团队每次修复都要经过同样的审查步骤，可以把它们保存为[工作流](docs/guides/team-workflows.md)。

## 选择智能体的运行环境

Relay 后端负责调度任务、记录结果。守护进程在你选择的设备上运行智能体。执行任务的设备需要保持在线，你可以关闭浏览器，稍后再回来查看。

- **云端主机。** 如果 Relay 后端也部署在云端，合上笔记本后，云端主机仍能继续执行任务。自行部署 Relay 时，请参阅[云端主机配置指南](docs/guides/deployment.md#cloud-computers-on-fly-machines)。
- **本地电脑。** [连接 macOS、Linux 或 Windows 电脑](docs/api.md#personal-computer-installation)，沿用已有的项目目录和开发工具。任务运行期间，请让电脑保持唤醒。

已有 Relay 账号？查看[首次运行指南](docs/guides/accounts.md#first-run)。想自行部署 Relay？跳到[快速开始](#快速开始)。

## 功能特性

### 安排项目任务，自动处理重复工作

- **任务与待分流工作。** 在可筛选的列表或看板中整理独立任务和项目任务。可以指派智能体或工作流，设置优先级、截止日期和标签，添加私有附件，并指定项目先决任务。你可以手动启动任务，也可以让 Relay 在有空余容量时派发已就绪的任务。[任务生命周期](docs/guides/task-lifecycle.md) · [任务附件](docs/api.md#task-attachments)
- **任务审阅与历史。** 查看任务由谁创建、修改和运行。核对验收标准、智能体报告和留存的证据。可以验收结果、要求修改，或在启动前设为自动验收。取消或重新打开任务时可以继续查看历史记录。[任务审阅](docs/api.md#task-review) · [任务流转与验收](docs/api.md#task-flow-and-acceptance)
- **项目。** 在持久工作区保存项目简介、智能体名单、任务、自动化和讨论。可以新建工作区或关联现有目录，置顶讨论，审阅智能体起草的初始设置和上下文建议，并可在项目概览中创建可选的私有项目机器人来汇报进度、制定含先决任务的计划或拟定批量任务变更供你应用。归档后仍可查看项目历史。[项目](docs/api.md#projects) · [智能体起草项目设置](docs/api.md#project-brief-agent-drafted-setup-and-context-suggestions) · [项目机器人](#项目机器人)
- **自动化。** 可以手动触发智能体或工作流，按带时区的计划（包括 cron 或单次运行）触发，也可以用任务事件、运行事件或经过身份验证的 Webhook 触发。可以组合触发条件、预览计划、暂停或恢复自动化，并查看每次运行及其输出。反复失败时，Relay 可以暂停自动化。[自动化指南](docs/guides/automations.md)

### 组建 AI 团队，安排分工

- **智能体。** 接受就绪运行时提供的默认智能体，或创建自己的智能体。可以选择电脑、运行时、模型策略和角色，设置资历级别和指令，查看可用状态与活动，并配置允许接收委派工作的同伴智能体。[智能体](docs/guides/agents.md) · [委派权限](docs/api.md#agent-delegation-permissions)
- **直接委派与故障自动移交。** 无需预先创建工作流，智能体即可在同一台电脑和同一工作区内将限定范围的子工作直接委派给其他符合条件的智能体，待其完成后收回结果并核查验收。当守护进程确认运行时失败后，Relay 可以自动将下一轮移交给其他符合条件的智能体（优先切换不同运行时），并附带失败信息与此前输出继续推进。项目内的委派与移交始终限定在已启用的项目成员名单内。[委派与移交](docs/guides/automations.md#delivery-and-recovery) · [领域词汇表](GLOSSARY.md#language)
- **自定义工作流。** 为项目或单台电脑上的独立工作创建可复用的步骤。为每一步指定智能体、指令、验收标准和可选的人工审批。评审要求修改时，可以按设置的次数上限重复步骤。受支持的 BoxLite 电脑还能在隔离的工作区副本中执行并行阶段和独立评审。[工作流指南](docs/guides/team-workflows.md)
- **工作流运行。** 可以直接启动项目工作流，也可以将工作流指派给任务和自动化。在运行记录中查看流程图、批准步骤和重试失败步骤。已保存的旧版团队和预定义工作流指派仍可通过兼容流程运行。[工作流运行](docs/guides/team-workflows.md#execution) · [旧版团队兼容](docs/guides/team-workflows.md#unified-entry-and-compatibility)
- **技能。** 浏览公开技能、发布私有或公开技能、上传技能包或从 GitHub 导入。可以预览技能文件并导出 ZIP 包。版本历史保留每次发布的内容，你可以将某个版本设为稳定版，并把稳定版、最新版或指定版本分配给智能体、项目或其他受支持的范围。[技能指南](docs/guides/skills.md)

### 跟进进度，处理审批与审阅

- **首页。** 集中查看待回答的问题、待批准的请求和待审阅的结果，以及正在运行或已就绪的工作、临近的截止日期、阻塞项、项目进度和个人用量。
- **活动与会话。** 浏览各电脑和项目的会话、任务运行与自动化运行。跟进实时输出，重开历史会话或修改标题。可以用 `@` 提及智能体、附加图片、将后续消息加入队列并编辑，或向受支持的运行发送即时指令。可以把建议的下一步创建为任务。[实时活动](docs/api.md#live-thread-activity) · [消息队列](GLOSSARY.md#thread-message-queue) · [图片附件](docs/api.md#thread-image-attachments)
- **人工干预与恢复。** 回答结构化问题并批准工作流步骤。可以逐一允许或拒绝工具请求，也可以对 Relay 管理的工具请求选择自动允许。可以停止或重新运行，继续受支持的运行时会话，交接给其他智能体，或确认失去联系的运行已经退出。[任务工具权限](docs/api.md#task-tool-permissions) · [会话工具权限](docs/api.md#thread-tool-permissions) · [运行与恢复](docs/api.md#thread-execution-and-deferred-deletion)
- **工作区与产物。** 浏览项目文件，打开会话、任务和自动化运行生成的交付物。可以预览语法高亮的源代码、Markdown、HTML、PDF、Office 文件、图片、音频、视频、笔记本、表格、JSON、差异、Mermaid 图、ZIP 内容和字体。后续工作和重试可继续使用原工作区，任务审阅会链接到记录中的产物版本。[工作区与产物](docs/api.md#task-workspace-and-artifact-continuity) · [任务审阅](docs/api.md#task-review)

### 连接开发工具和聊天应用

- **连接。** 配置服务提供方后，可以授权 Codex 或 Claude 为特定会话、任务或自动化读取外部数据。选择要读取议题的 GitHub 仓库，或选择 Gmail 收件箱，并指定是否允许读取邮件正文。可以连接多个账户，也可以在设置中撤销访问权限。[连接指南](docs/guides/connections.md)
- **GitHub 议题导入。** 预览并选择议题，创建带来源链接和标签的 Relay 任务。支持公开仓库，也可以用已授权的 GitHub 连接导入私有仓库的议题。[议题导入指南](docs/guides/github-connection.md)
- **Relay MCP。** 为智能体和兼容客户端提供有权限范围的工具，可用于读取项目上下文、处理任务和自动化，以及执行项目机器人操作。[Relay MCP](#relay-mcp)
- **HTTP API 与频道。** 可以使用版本化 API、交互式 OpenAPI 文档和可恢复的会话事件流。内置频道支持通过飞书和 Telegram 私聊与按项目单独启用的项目机器人交互；可选的网关 API 支持通过独立运行的客户端接入 Discord 和 Lark。[频道](#频道) · [HTTP API](docs/api.md) · [频道配置指南](docs/guides/chat-integrations.md)

### 管理云端主机、本地电脑和账户

- **托管执行。** 可以配置托管云电脑，也可以用 BoxLite 隔离执行环境。守护进程可以重连、续订命令租约并补发未送达的运行报告。管理员可以查看电脑运行状况和配置记录，恢复失败的配置操作。[云电脑](docs/guides/deployment.md#cloud-computers-on-fly-machines) · [守护进程交付与恢复](docs/guides/node-heartbeats.md)
- **个人电脑。** 可以通过浏览器或手动方式登记 macOS、Linux 和 Windows 电脑。查看运行时就绪状态、模型、上报的订阅用量和运行容量，重新检测或禁用运行时，检查诊断信息，并通过 `relay update` 更新已安装的客户端。[电脑设置](docs/api.md#personal-computer-installation) · [疑难排查](docs/local-development.md#personal-computer-setup-troubleshooting)
- **账户与管理控制台。** 使用用户名或邮箱登录。管理员可以管理用户、邮件邀请、可选的公开候补名单、密码重置、组织限额和用户限额，并查看电脑与智能体清单以及按日期筛选的活动和令牌用量。[账户与入门](docs/guides/accounts.md) · [管理报表](docs/guides/backend-operations.md#grouped-dashboard-token-metrics)
- **设置与网页应用。** 更新个人资料或密码，管理和合并标签，选择通知类型并开启桌面通知。支持快捷键和命令面板、浅色和深色主题或跟随系统，以及英语、简体中文和繁体中文。可以在桌面或手机上将 Relay 安装为网页应用。[个人设置](docs/api.md#personal-account-settings) · [标签](docs/api.md#personal-tag-catalog) · [通知](docs/api.md#notification-inbox) · [应用安装](docs/guides/pwa.md)

### 自托管与运维

- **部署。** 可以由后端提供静态网页应用，也可以单独托管前端。仓库提供 Railway 和 Cloudflare 部署脚本、Vercel 前端部署方案，以及负责调度和维护的独立后台进程。[部署](deploy/README.md) · [Vercel 方案](docs/guides/deployment.md) · [后台作业](docs/guides/background-jobs.md)
- **数据与维护。** 支持 PostgreSQL 迁移和数据库备份，可以查看存储用量和后端日志，也可以使用 R2 存放产物快照和技能包。[数据库迁移](backend/migrations/README.md) · [后端运维](docs/guides/backend-operations.md) · [R2 存储](docs/guides/deployment-cloudflare.md#6-r2-for-artifact-snapshots-and-skill-bundles-optional)

## Relay MCP

通过 Relay MCP，你可以在 Codex、Claude Code、OpenCode、Pi，以及其他支持 MCP Streamable HTTP 的客户端里处理 Relay 工作。智能体可执行的操作取决于计算机或项目授权。

- **记录后续工作。** 让已启用的项目智能体查看待办和审阅证据，把发现的问题登记为任务。它也可以更新自己创建的任务。
- **安排定期工作。** 让已注册计算机上的智能体创建一个独立自动化，每晚运行测试。
- **协调项目工作。** 询问项目机器人哪些任务受阻、接下来该做什么。项目机器人可以管理项目任务和自动化、启动或停止任务运行、创建工作流，也可以拟定一批任务变更，由项目所有者审阅和应用。

使用 **Streamable HTTP** 连接 `https://api.get-relay.cc/api/v1/mcp`，并发送 `Authorization: Bearer <Relay MCP token>` 请求头。自托管时，在你的后端地址后加上 `/api/v1/mcp`。

直接连接的客户端可读取获授权的项目，并可根据令牌授权管理独立任务和自动化。项目机器人在 Relay 管理的运行中使用其角色权限。注册计算机后，Relay 也可以为受支持的本地智能体运行时自动配置 MCP。

[接入与权限指南](docs/guides/project-manager.md#local-agent-runtimes) · [MCP 令牌 API](docs/api.md#relay-mcp-bearer-token-api)

## 项目机器人

**项目机器人（Project Bot）**是在项目概览中创建的可选私有智能体，用于统筹该项目的日常工作。它的资料与会话记录仅归属于当前项目，不会出现在账号全局智能体列表中。

- **能做什么。** 通过项目概览中的**讨论**或在项目会话里 `@名称` 提及它，即可总结近期进展与阻塞项、管理项目任务与自动化、启动或停止任务运行、保存可复用工作流，并通过 Relay MCP 拟定批量任务提案。
- **职责边界。** 项目机器人只负责协调，不直接承接任务、自动化或工作流步骤的执行（具体执行仍由项目内的其他智能体完成）。批量任务提案仍需项目所有者审阅并点击应用，任务验收与异常运行对账也由人把关。
- **创建与管理。** 打开项目概览并选择**创建项目机器人**，设置名称、智能体运行时、角色、可选模型与资历级别及机器人图标。后续可通过**编辑机器人**在不丢失身份与历史的情况下修改配置，或**删除机器人**（原有任务与讨论历史会保留）。
- **接入聊天渠道。** 可在项目机器人设置中独立启用已激活的[飞书或 Telegram 频道](#频道)，直接在聊天软件私聊中与它对话。

[项目机器人指南](docs/guides/project-manager.md)

## 频道

通过频道（Channels），你可以在**飞书**或 **Telegram** 私聊中直接给项目机器人发消息并收到回复，无需切换应用。

- **当前支持的渠道。** 内置频道支持**飞书（Feishu）**和 **Telegram** 私聊文本消息（忽略群聊和附件）。Discord 和 Lark 并非内置渠道，仅通过可选网关 API 配合独立运行的外部客户端接入。
- **配置入口。** 在 Relay 中打开**资源 → 频道**创建和管理个人渠道（每位登录用户仅管理自己的渠道），然后在对应**项目机器人**的设置中分别选择**飞书**或 **Telegram** 渠道（每个机器人默认关闭）。自托管实例默认关闭频道功能，需要配置后端 `RELAY_CHANNELS_ENABLED=1`、`RELAY_CHAT_SECRET_KEY`（Fernet 密钥），并在构建前端时设置 `NEXT_PUBLIC_RELAY_CHANNELS_ENABLED=1`。
- **必要权限。**
  - **飞书：** 在[飞书开放平台](https://open.feishu.cn/)创建企业自建应用并启用机器人，授予接收单聊消息和以应用身份发送消息的权限，采用 HTTP 回调订阅 `im.message.receive_v1`（Encrypt Key 留空），并将应用发布给目标用户。
  - **Telegram：** 通过 `@BotFather`（`/newbot`）创建机器人并获取 Bot Token。Telegram 每个机器人仅支持一个 Webhook，请为每个频道使用独立机器人。
  - **Relay 权限范围：** 已关联的聊天账号将拥有项目所有者的项目机器人权限（包括管理项目任务和启动执行），请只关联你本人或可信账号。

### 基本接入步骤

1. 在飞书开放平台或 Telegram（`@BotFather`）创建机器人并准备凭据（飞书需要 App ID、App Secret、Verification Token；Telegram 需要 Bot Token）。
2. 在 Relay 中打开**资源 → 频道**，创建**飞书**或 **Telegram** 频道，填写公网 HTTPS 后端地址和凭据。飞书需将 Relay 显示的回调地址填入应用事件订阅；Telegram 点击**注册 Webhook**。
3. 私聊机器人发送 `/link`，在 10 分钟内将机器人回复粘贴到 Relay 的**关联账号**中，随后点击**检查配置**并**激活**。
4. 打开项目的**项目机器人**设置，在**飞书**或 **Telegram** 下选择已激活的频道并保存。

### 使用示例：从发送消息到收到回复

假设你的项目机器人名为 `Atlas`，且已为其启用飞书或 Telegram 频道：

1. **发送私聊消息**给机器人（频道仅绑定一个机器人时直接发文本即可；绑定多个机器人时用 `@名称` 指定）：
   ```text
   @Atlas 哪些任务阻塞了发布？
   ```
2. **Relay 路由并执行。** Relay 会将消息写入你与 `Atlas` 专属的项目会话（在**讨论**列表中标明来源频道）并开始运行。
3. **按需在聊天中响应审批。** 若 `Atlas` 在 5 分钟回复窗口内请求工具权限或提问，Relay 会在聊天中发送预览及 `/allow`、`/deny`、`/answer` 或 `/pick` 指令，直接复制对应指令回复即可。
4. **收到回复。** 在 5 分钟回复窗口内，`Atlas` 会直接将摘要回复到你的飞书或 Telegram 私聊中（例如列出受阻任务及下一步建议）。较长回复会拆分为最多 3 条编号消息，完整对话与工作区文件保留在 Relay 中。

[频道配置指南](docs/guides/chat-integrations.md) · [项目机器人指南](docs/guides/project-manager.md) · [HTTP API](docs/api.md)

## 界面预览

在首页查看正在运行和等待你审核的任务。用手机打开对话，跟进智能体之间的交接，或在任务列表中查看各项目的进度。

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

下面的步骤会在本机启动 Relay 后端。若要配置云端主机，请参阅[云端部署指南](docs/guides/deployment.md#cloud-computers-on-fly-machines)。云端主机需要能通过公网地址访问后端。

你需要 Node.js 22.19+、npm、Python 3.14、uv 和 PostgreSQL。BoxLite 配置和 Web 开发服务器的用法见[本地开发指南](docs/local-development.md)。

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
2. 选择运行时已就绪的云端主机，或连接本地电脑。如果选择本地执行，请先安装并配置受支持的智能体运行时。在 Relay 中打开**电脑 → 连接电脑**，运行适用于该系统的安装命令，选择工作区目录，然后在浏览器中确认。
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
- [领域术语](GLOSSARY.md) · [系统架构](docs/system-architecture.md)

## 许可证

[Apache-2.0](LICENSE)。第三方组件和素材仍遵循各自的许可证。
