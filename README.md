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

Relay helps you assign work to an AI team and review results from your phone or desktop. Agents run on a connected local computer or cloud Computer, while Relay coordinates their work and keeps its history.

Relay supports Codex, Claude Code, Pi, OpenCode, Google Antigravity CLI, and Grok Build. [Computer and runtime setup](packages/relay-daemon/README.md)

<p align="center">
  <img src="docs/images/relay-threads.png" alt="Relay desktop thread with streamed agent work and a team handoff" width="960">
</p>

## What you can do

- **Turn work into Tasks.** Create Tasks with priorities, due dates, attachments, and prerequisites. Assign an Agent or Workflow, track progress on a list or Kanban board, and review the result. [Task lifecycle](docs/guides/task-lifecycle.md)
- **Keep Projects organized.** Bring your Tasks, Agents, discussions, and Automations together in one workspace. Use a Project Bot to summarize progress, identify blockers, and coordinate work. [Projects](docs/api.md#projects) · [Project Bot](docs/guides/project-manager.md)
- **Build an AI team.** Configure Agents for different roles and let them delegate work. Create reusable Workflows with multiple steps, reviews, and approval gates. [Agents](docs/guides/agents.md) · [Workflows](docs/guides/team-workflows.md)
- **Automate recurring work.** Run an Agent or Workflow on a schedule, in response to an event, or through a webhook. Review each run and its output. [Automations](docs/guides/automations.md)
- **Follow along and stay in control.** Watch live Threads, send follow-ups, answer questions, and approve or deny requests. Review files, artifacts, and task history from your phone or desktop. [Threads](docs/api.md#live-thread-activity) · [Task review](docs/api.md#task-review)
- **Connect the tools you use.** Import GitHub issues, give Agents scoped access to supported Connections, use Relay MCP with compatible clients, or chat with a Project Bot through Feishu or Telegram. [Connections](docs/guides/connections.md) · [Relay MCP](docs/guides/project-manager.md#local-agent-runtimes) · [Channels](docs/guides/chat-integrations.md)
- **Choose where Agents run.** Connect a personal Computer or use a cloud Computer. Your Agents work in the selected workspace while Relay coordinates their runs. [Computer setup](docs/api.md#personal-computer-installation) · [Cloud Computers](docs/guides/deployment.md#cloud-computers-on-fly-machines)

Try Relay at **[get-relay.cc](https://get-relay.cc)**. For an existing account, see the [first-run guide](docs/guides/accounts.md#first-run). To host Relay yourself, see [local development](docs/local-development.md) and [deployment](deploy/README.md).

## Learn more

[Documentation](docs/README.md) · [Contributing](CONTRIBUTING.md) · [Domain glossary](GLOSSARY.md) · [Architecture](docs/system-architecture.md)

## License

[Apache-2.0](LICENSE). Third-party components and assets retain their own licenses.
