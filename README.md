# Relay

<p align="center">
  <img src="assets/brand/relay-logo.svg" alt="Relay logo" width="380">
</p>

<p align="center"><strong>Relay — Keep work moving.</strong></p>

<p align="center">
  <a href="README.md">English</a> ·
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="README.zh-TW.md">繁體中文</a>
</p>

**Step away. Your agents keep working.**

Relay lets you assign work to an AI team and review the results from your phone or desktop. Agents can work together on a cloud host or a local computer. You choose who handles each step and when they need your approval.

Relay supports Codex, Claude Code, Pi, OpenCode, the Google Antigravity CLI, and [Grok Build](#use-grok-build). [Computer and runtime setup](packages/relay-daemon/README.md)

<p align="center">
  <img src="docs/images/relay-threads.png" alt="Relay desktop thread with streamed agent work and a team handoff" width="960">
</p>

## From bug report to reviewed fix

Suppose a user reports that exporting an empty report crashes the app. Open the Project and give an Agent this Task.

> Write a test that reproduces the crash when exporting an empty report. Fix it, then show me the diff and the test output before and after the fix.

1. **Get a second opinion.** Ask another Agent in the same workspace to check whether a report with only column headers still exports correctly.
2. **Review from your phone.** Open the Task, compare the test results, and inspect the changes. Accept the fix or ask for another pass.
3. **Keep checking.** Schedule a nightly regression test with an [Automation](docs/guides/automations.md). If your team uses the same review steps for every fix, save them as a [Workflow](docs/guides/team-workflows.md).

## Choose where agents run

Relay coordinates tasks and records results. A daemon runs the agents in the workspace on the Computer you choose. That Computer needs to stay online while the agents work. You can close the browser and come back later.

- **Cloud host.** With Relay hosted independently of your laptop, a cloud Computer can keep working after you shut the laptop down. For self-hosted Relay, see [Cloud Computers on Fly Machines](docs/guides/deployment.md#cloud-computers-on-fly-machines).
- **Local computer.** [Connect a Mac, Linux, or Windows computer](docs/api.md#personal-computer-installation) to use an existing project directory and installed tools. Keep it awake while tasks run.

Already have a Relay account? Follow the [first-run guide](docs/guides/accounts.md#first-run). To run Relay yourself, jump to [Quick start](#quick-start).

## Features

### Plan tasks and automate repeat work

- **Tasks and intake.** Triage standalone and Project Tasks in filtered lists or on a Kanban board. Assign an Agent or Workflow, set priority and due date, add tags and private attachments, and specify Project prerequisites. Start work yourself or let Relay dispatch Ready Tasks when capacity opens. [Task lifecycle](docs/guides/task-lifecycle.md) · [Task attachments](docs/api.md#task-attachments)
- **Task review and history.** Track who created, changed, and ran a Task. Review acceptance criteria, Agent reports, and captured evidence. Accept the result, request changes, or set automatic acceptance before work starts. Cancel or reopen work with its history intact. [Task review](docs/api.md#task-review) · [Task flow and acceptance](docs/api.md#task-flow-and-acceptance)
- **Projects.** Keep a brief, an Agent roster, Tasks, Automations, and discussions in one persistent workspace. Create a workspace or link an existing directory. Pin discussions, review Agent-drafted setup and context suggestions, and optionally create a private Project Bot on the dashboard to summarize progress, plan work with prerequisites, or prepare changes for you to apply. Archive Projects and return to their history. [Projects](docs/api.md#projects) · [Agent-drafted setup](docs/api.md#project-brief-agent-drafted-setup-and-context-suggestions) · [Project Bot](docs/guides/project-manager.md)
- **Automations.** Run an Agent or Workflow manually, on a timezone-aware schedule (including cron or one-off runs), on Task or run events, or from an authenticated webhook. Combine triggers, preview schedules, pause or resume a definition, and inspect individual occurrences and their outputs. Relay can pause an Automation after repeated failures. [Automations guide](docs/guides/automations.md)

### Build your AI team and assign roles

- **Agents.** Accept the default Agent offered for a ready runtime or create your own. Choose its Computer, runtime, model policy, role, seniority, and instructions, inspect availability and activity, and configure which peers can receive delegated work. [Agents](docs/guides/agents.md) · [Delegation permissions](docs/api.md#agent-delegation-permissions)
- **Direct Delegation and Automatic Handoff.** Without creating a Workflow, an Agent can delegate bounded work to another eligible Agent on the same Computer and workspace, yield while the delegate runs, and verify the returned result before finishing. After a confirmed runtime failure, Relay can automatically hand off the next turn to another eligible Agent—preferring a different Agent Runtime when available—with failure details and prior output in its handoff context. Project runs stay within the enabled Project roster. [Delegation and handoff](docs/guides/automations.md#delivery-and-recovery) · [Domain glossary](GLOSSARY.md#language)
- **Custom Workflows.** Build reusable steps for a Project or for standalone work on one Computer. Give each step an Agent, instructions, acceptance criteria, and an optional human approval gate. Use bounded review loops to repeat work after a change request. Supported BoxLite Computers also run parallel stages and independent reviews in isolated workspace copies. [Workflows guide](docs/guides/team-workflows.md)
- **Workflow execution.** Start Project Workflows directly or assign Workflows to Tasks and Automations. Follow the run graph, approve steps, and retry failed steps from the recorded run. Saved Team and predefined assignments can still run through the compatibility paths. [Workflow execution](docs/guides/team-workflows.md#execution) · [Legacy Team compatibility](docs/guides/team-workflows.md#unified-entry-and-compatibility)
- **Skills.** Browse public Skills, publish privately or publicly, upload a bundle or import Skills from GitHub, preview files, and export ZIP bundles. Keep immutable version history, promote a stable version, and assign Skills with a stable, latest, or exact revision to Agents, Projects, and other supported scopes. [Skills guide](docs/guides/skills.md)

### Review work and respond to requests

- **Home.** See questions, approvals, and reviews that need you alongside active runs, ready work, upcoming due dates, blockers, Project progress, and personal usage stats.
- **Activity and Threads.** Browse chats, Task runs, and Automation runs across Computers and Projects. Follow live output, reopen past transcripts, and rename chats. Mention an Agent, attach images, queue and edit follow-ups, or steer a supported live run. Turn suggested next steps into Tasks. [Live activity](docs/api.md#live-thread-activity) · [Message queue](GLOSSARY.md#thread-message-queue) · [Image attachments](docs/api.md#thread-image-attachments)
- **Human control and recovery.** Answer structured questions and approve Workflow steps. Allow or deny individual tool requests, or choose **Allow automatically** for Relay-managed approvals. Stop a run, rerun it, resume a supported runtime session, hand it off, or reconcile a lost execution. [Task tool permissions](docs/api.md#task-tool-permissions) · [Thread tool permissions](docs/api.md#thread-tool-permissions) · [Execution and recovery](docs/api.md#thread-execution-and-deferred-deletion)
- **Workspaces and artifacts.** Browse Project files and open deliverables from Threads, Tasks, and Automation runs. Preview syntax-highlighted source, Markdown, HTML, PDFs, Office files, images, audio, video, notebooks, tables, JSON, diffs, Mermaid diagrams, ZIP entries, and fonts. Follow-ups and retries reuse their workspace, and Task reviews link to the recorded artifact versions. [Workspaces and artifacts](docs/api.md#task-workspace-and-artifact-continuity) · [Task review](docs/api.md#task-review)

### Connect your tools and chat apps

- **Connections.** When a provider is configured, grant Codex or Claude read access for a specific Thread, Task, or Automation. Choose GitHub repositories for issue reads or a Gmail inbox for message lists and permitted message bodies. Connect multiple accounts and revoke access from Settings. [Connections guide](docs/guides/connections.md)
- **GitHub issue import.** Preview and select issues to create Relay Tasks with source links and tags. Import from public repositories or use an authorized GitHub Connection for private repositories. [Issue import guide](docs/guides/github-connection.md)
- **Relay MCP.** Give Agents and compatible clients scoped tools for Project context, Tasks, Automations, and Project Bot operations. [Relay MCP](#relay-mcp)
- **HTTP API and Channels.** Use the versioned API, interactive OpenAPI docs, and resumable Thread event streams. Built-in Channels support Feishu and Telegram direct messages with individually enabled Project Bots. Optional gateway APIs support Discord and Lark through a separately operated client. [Channels](#channels) · [HTTP API](docs/api.md) · [Chat integration guide](docs/guides/chat-integrations.md)

### Manage cloud hosts, local computers, and accounts

- **Managed execution.** Provision managed cloud Computers or use BoxLite for isolated execution. Daemons reconnect, renew command leases, and replay undelivered reports. Administrators can inspect fleet health and provisioning history and recover failed provisioning. [Cloud Computers](docs/guides/deployment.md#cloud-computers-on-fly-machines) · [Daemon delivery and recovery](docs/guides/node-heartbeats.md)
- **Personal Computers.** Enroll macOS, Linux, or Windows computers from the browser or with manual setup. Inspect runtime readiness, models, reported subscription usage, and run capacity. Refresh or disable runtimes, check diagnostics, and update the installed client with `relay update`. [Computer setup](docs/api.md#personal-computer-installation) · [Troubleshooting](docs/local-development.md#personal-computer-setup-troubleshooting)
- **Accounts and Admin console.** Sign in with a username or email. Manage users, email invitations, an optional public waitlist, password resets, and organization and per-user limits. Review Computer and Agent inventory and date-filtered activity and token usage. [Accounts and onboarding](docs/guides/accounts.md) · [Admin reporting](docs/guides/backend-operations.md#grouped-dashboard-token-metrics)
- **Settings and web app.** Change your profile or password, manage and merge tags, and choose notification types and optional desktop alerts. Use keyboard shortcuts and the command palette, choose a light, dark, or system theme, and switch between English, Simplified Chinese, and Traditional Chinese. Install Relay as a web app on desktop or mobile. [Personal settings](docs/api.md#personal-account-settings) · [Tags](docs/api.md#personal-tag-catalog) · [Notifications](docs/api.md#notification-inbox) · [App installation](docs/guides/pwa.md)

### Self-hosting and operations

- **Deployment.** Serve the static web app from the backend or host it separately. The repository includes Railway and Cloudflare deployment scripts, an alternative Vercel web deployment, and a separate background worker for scheduled work and maintenance. [Deployment](deploy/README.md) · [Vercel option](docs/guides/deployment.md) · [Background jobs](docs/guides/background-jobs.md)
- **Data and maintenance.** Run PostgreSQL migrations, back up the database, inspect storage and backend logs, and optionally use R2 for artifact snapshots and Skill bundles. [Database migrations](backend/migrations/README.md) · [Backend operations](docs/guides/backend-operations.md) · [R2 storage](docs/guides/deployment-cloudflare.md#6-r2-for-artifact-snapshots-and-skill-bundles-optional)

## Relay MCP

Relay MCP brings Relay work into Codex, Claude Code, OpenCode, Pi, and other clients that support MCP Streamable HTTP. What an agent can do depends on its Computer or Project permissions.

- **Capture follow-up work.** Ask an enabled Project Agent to check the backlog, read review evidence, and file a Task for a bug it found. It can update Tasks it created.
- **Automate recurring work.** Ask an agent on an enrolled Computer to create a standalone Automation that runs tests every night.
- **Coordinate a Project.** Ask the Project Bot which Tasks are blocked and what to tackle next. The bot can manage Project Tasks and Automations, start or stop Task runs, create Workflows, and prepare a batch of Task changes for the owner to review and apply.

Connect with **Streamable HTTP** at `https://api.get-relay.cc/api/v1/mcp` and send `Authorization: Bearer <Relay MCP token>`. For self-hosted Relay, use your backend origin with `/api/v1/mcp`.

Direct client tokens can read authorized Projects and may also grant standalone Task and Automation management. Project Bot actions use the bot’s permissions in a Relay-managed run. Relay can configure supported local Agent Runtimes when you enroll a Computer.

[Setup and permissions](docs/guides/project-manager.md#local-agent-runtimes) · [MCP token API](docs/api.md#relay-mcp-bearer-token-api)

## Project Bot

A **Project Bot** is an optional private Logical Agent created on a Project dashboard to coordinate that Project's work. Its profile and history belong only to that Project, and it stays separate from your account Agent list.

- **What it does.** Participates in Project Conversations (from **Discuss** or by `@Name` mention), summarizes recent progress and blockers, manages Project Tasks and Automations, starts or stops Task execution, saves reusable Workflows, and stages batch Task proposals through Relay MCP.
- **Clear boundaries.** A Project Bot coordinates work and never executes Tasks, Automations, or Workflow steps itself; your other Project Agents do the execution. You still review and apply batch proposals, accept Task reviews, and reconcile runs.
- **Setup and lifecycle.** Open a Project dashboard and choose **Create Project Bot** to pick a name, Agent Runtime, role, optional model and level, and robot icon. Use **Edit bot** to update its profile without losing its identity or history, or **Delete bot** to remove it while keeping existing Tasks and discussions.
- **Chat access.** Each Project Bot can enable an active [Feishu or Telegram Channel](#channels) independently so you can message it from private chat.

[Project Bot guide](docs/guides/project-manager.md)

## Channels

Channels let you message your Project Bots from a private chat in **Feishu** or **Telegram** and receive replies without leaving your messaging app.

- **Supported channels.** Built-in Channels support **Feishu** and **Telegram** direct messages (private text chats only; groups and attachments are ignored). Discord and Lark are not built-in channels; they require a separately operated external client using the optional gateway APIs.
- **Configuration entry.** Open **Resources → Channels** in Relay to add and manage your own Feishu or Telegram channels (each signed-in User manages only their own channels). Then open each **Project Bot**'s settings to select a channel under **Feishu** or **Telegram** (every bot starts off). Self-hosted deployments keep Channels disabled by default until you set `RELAY_CHANNELS_ENABLED=1`, `RELAY_CHAT_SECRET_KEY` (a Fernet key), and build the web app with `NEXT_PUBLIC_RELAY_CHANNELS_ENABLED=1`.
- **Required permissions.**
  - **Feishu:** Create a custom app on the [Feishu Open Platform](https://open.feishu.cn/), enable its bot, grant permissions to receive private messages and send messages as the app, subscribe to `im.message.receive_v1` over HTTP callbacks (with Encrypt Key empty), and publish the app to intended users.
  - **Telegram:** Create a bot with `@BotFather` (`/newbot`) to get a bot token. Use one bot per channel because Telegram allows one webhook per bot.
  - **Relay permissions:** A linked chat account acts with the owner's Project Bot permissions, including managing Project Tasks and starting execution. Link only your own account or trusted senders.

### Connect a channel

1. Create your Feishu app or Telegram bot and collect its credentials (Feishu: App ID, App Secret, Verification Token; Telegram: bot token).
2. In Relay, open **Resources → Channels** and create a **Feishu** or **Telegram** channel with your public HTTPS backend origin and credentials. For Feishu, paste Relay's callback URL into the app's event subscription settings; for Telegram, select **Register webhook**.
3. Send `/link` privately to the bot, paste the reply into **Link account** in Relay within 10 minutes, then select **Check setup** and **Activate**.
4. Open a Project's **Project Bot** settings, choose the active channel under **Feishu** or **Telegram**, and save.

### Example: from message to reply

Suppose your Project Bot is named `Atlas` and you enabled your Telegram or Feishu channel for it:

1. **Send a private message** to your bot (plain text works when one bot uses the channel; mention the bot by name when several bots share a channel):
   ```text
   @Atlas What is blocking launch?
   ```
2. **Relay runs the request.** Relay appends your message to a Project Conversation for you and `Atlas` (labeled with the channel in **Discussions**) and starts the run.
3. **Handle prompts if needed.** If `Atlas` asks for a tool permission or input within the 5-minute reply window, Relay sends a preview with `/allow`, `/deny`, `/answer`, or `/pick` commands so you can reply directly in chat.
4. **Receive the reply.** Within the 5-minute reply window, `Atlas` posts the summary back to your Feishu or Telegram chat (for example, listing blocked Tasks and suggested next steps). Long replies split into up to three numbered messages, and the full transcript and files stay in Relay.

[Channels setup guide](docs/guides/chat-integrations.md) · [Project Bot guide](docs/guides/project-manager.md) · [HTTP API](docs/api.md)

## Screenshots

Home shows which Tasks are running and which need your review. On your phone, open a Thread to follow a handoff or check Tasks across Projects.

<p align="center">
  <img src="docs/images/relay-home.png" alt="Relay desktop Home with an attention queue and running work" width="960">
</p>

<p align="center">
  <img src="docs/images/relay-home-mobile.png" alt="Relay Home on a phone" width="250">
  <img src="docs/images/relay-threads-mobile.png" alt="Relay agent conversation on a phone" width="250">
  <img src="docs/images/relay-issues-mobile.png" alt="Relay task list on a phone" width="250">
</p>

Desktop and mobile screenshots use demo data in the dark theme. [Screenshot capture instructions](docs/local-development.md#readme-snapshots)

## Quick start

These steps start a self-hosted Relay backend on your machine. To provision cloud hosts, follow the [cloud deployment guide](docs/guides/deployment.md#cloud-computers-on-fly-machines). Cloud hosts need a publicly reachable backend URL.

You need Node.js 22.19+, npm, Python 3.14, uv, and PostgreSQL. For BoxLite setup and the development web server, see [Local development](docs/local-development.md).

Run the following commands from the repository root.

### 1. Install and configure

```bash
npm install
cp backend/.env.example backend/.env
npm run build -w web
```

### 2. Prepare the database and admin account

Create the PostgreSQL role and database specified by `RELAY_DATABASE_URL` in `backend/.env`. The example uses role `relay` and database `relay` on `localhost:5432`. Apply the migrations and create the first admin account with a password you choose.

```bash
make backend-migrate
script/init_users.sh --email 'admin@example.com' --password 'choose-a-strong-password'
```

### 3. Start Relay and run an Agent

```bash
make backend
```

1. Open <http://127.0.0.1:8790> and sign in as `admin` or with the email you supplied.
2. Choose an available cloud Computer with a ready runtime, or connect a local computer. For local execution, install and configure a supported Agent Runtime. In Relay, open **Computers → Connect computer**, run the installer command for your OS, choose a workspace directory, and confirm in your browser.
3. Once the runtime is ready, accept its default Agent offer or create an Agent. Open **New chat**, choose the Agent, and send a message. [First-run guide](docs/guides/accounts.md#first-run)

### Use Google Antigravity

On a personal computer connected to Relay, install Google Antigravity CLI (`agy`) 1.5.0 or later. Run `agy` to sign in, then run `agy models` to check your setup. In Relay, open that computer and select **Refresh runtimes**. Choose **Google Antigravity** when you create an agent.

### Use Grok Build

1. [Install the Grok Build CLI](https://github.com/xai-org/grok-build#installing-the-released-binary) on your connected personal Computer.
2. Run `grok login` as the user who runs the Relay Daemon, or make `XAI_API_KEY` available to the Daemon. Run `grok models` to check that the CLI can list models.
3. In Relay, open that Computer, select **Refresh runtimes**, and choose **Grok Build** when creating an Agent.

Grok Build support requires Daemon 0.1.39 or later. Run `relay update` on an already connected Computer to update its Daemon.

## Learn more

- [Documentation](docs/README.md) · [Local development](docs/local-development.md) · [Contributing](CONTRIBUTING.md)
- [Domain glossary](GLOSSARY.md) · [Architecture](docs/system-architecture.md)

## License

[Apache-2.0](LICENSE). Third-party components and assets retain their own licenses.
