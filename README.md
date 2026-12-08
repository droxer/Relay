# Relay

<p align="center">
  <img src="assets/brand/relay-logo.svg" alt="Relay logo" width="380">
</p>

<p align="center"><strong>Relay — The control plane for your AI workforce</strong></p>

<p align="center">
  <a href="README.md">English</a> ·
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="README.zh-TW.md">繁體中文</a>
</p>

Run AI agents on your own computers, coordinate them as teams, and follow their work from your desktop or phone. Relay supports Codex, [Claude Code](https://github.com/anthropics/claude-code), Pi, OpenCode, and the Google Antigravity CLI.

The backend coordinates work; daemons execute it on personal or managed computers, directly on the host or inside a [BoxLite](https://github.com/boxlite-ai/boxlite) sandbox.

<p align="center">
  <img src="docs/images/relay-threads.png" alt="Relay desktop thread with streamed agent work and a team handoff" width="960">
</p>

## Features

- **Home and threads** — See what needs your attention, follow live agent output, answer questions, and review results.
- **Tasks and projects** — Assign work, track priorities and due dates, and keep shared context, files, and run history together.
- **Agents and teams** — Choose runtimes, models, roles, and versioned skills. Work Solo, Build → Review, Pipeline, or Lead-led.
- **Automations** — Trigger work on a schedule, from task or run events, through a webhook, or with Run now.
- **Connections** — Give work scoped read access to GitHub issues.
- **Relay MCP** — Let agents read Project context and manage Tasks and Automations with scoped permissions.
- **Computers and administration** — Manage execution hosts, runtime readiness, users, activity, and token usage.
- **Desktop and mobile** — Use responsive views in the browser or [install Relay as an app](docs/guides/pwa.md).

## Relay MCP

Relay MCP brings Relay work into Codex, Claude Code, OpenCode, Pi, and other clients that support MCP Streamable HTTP. What an agent can do depends on its Computer or Project permissions.

- **Capture follow-up work.** Ask an enabled Project Agent to check the backlog, read review evidence, and file a Task for a bug it found. It can update Tasks it created.
- **Automate recurring work.** Ask an agent on an enrolled Computer to create a standalone Automation that runs tests every night.
- **Coordinate a Project.** Ask the Project Lead which Tasks are blocked and what to tackle next. The Lead can manage Project Tasks and Automations, start or stop Task runs, and prepare a batch of Task changes for the owner to review and apply.

Connect with **Streamable HTTP** at `https://api.get-relay.cc/api/v1/mcp` and send `Authorization: Bearer <Relay MCP token>`. For self-hosted Relay, use your backend origin with `/api/v1/mcp`.

Direct client tokens can read authorized Projects and may also grant standalone Task and Automation management. Project Lead actions use the Lead’s permissions in a Relay-managed run. Relay can configure supported local Agent Runtimes when you enroll a Computer.

[Setup and permissions](docs/guides/project-manager.md#local-agent-runtimes) · [MCP token API](docs/api.md#relay-mcp-bearer-token-api)

## Screenshots

<p align="center">
  <img src="docs/images/relay-home.png" alt="Relay desktop Home with an attention queue and running work" width="960">
</p>

<p align="center">
  <img src="docs/images/relay-home-mobile.png" alt="Relay Home on a phone" width="250">
  <img src="docs/images/relay-threads-mobile.png" alt="Relay agent conversation on a phone" width="250">
  <img src="docs/images/relay-issues-mobile.png" alt="Relay task list on a phone" width="250">
</p>

Current UI, dark theme, demo data. Regenerate with [`capture.mjs`](script/readme-snapshots/capture.mjs); add `--mobile` for phone views.

## Quick start

You need Node.js 22.19+, npm, Python 3.14, [uv](https://docs.astral.sh/uv/), and PostgreSQL. For the default BoxLite sandbox, you also need Docker, hardware virtualization, and credentials for the agents you plan to use.

Run the following commands from the repository root.

### 1. Install and configure

```bash
npm install
npm run build
```

Copy the environment examples and add your agent credentials (details in [Local Development](docs/local-development.md)):

```bash
cp backend/.env.example backend/.env
cp web/.env.example web/.env.local
cp packages/.env.example packages/.env
```

### 2. Prepare the database and admin account

Relay stores sessions, tasks, events, and artifacts in PostgreSQL. Create the role and database specified by `RELAY_DATABASE_URL` in `backend/.env`. The example uses role `relay` and database `relay` on `localhost:5432`. Then apply the migrations:

```bash
make backend-migrate
```

Create the first admin account (there is no default password):

```bash
script/init_users.sh --email 'admin@example.com' --password 'choose-a-strong-password'
```

### 3. Start the services

Start each service in its own terminal:

```bash
make backend                     # control plane on 127.0.0.1:8790
make daemon SANDBOX_ID=node_dev  # execution node connected to the backend
make web                         # web UI on 127.0.0.1:5000
```

Open <http://127.0.0.1:5000> and sign in as `admin`.

Tests, database migrations, the supervisor, pre-commit hooks, and shutdown commands are covered in [Local Development](docs/local-development.md).

### Use Google Antigravity

On a personal computer connected to Relay, install Google Antigravity CLI (`agy`) 1.5.0 or later. Run `agy` to sign in, then run `agy models` to check your setup. In Relay, open that computer and select **Refresh runtimes**. Choose **Google Antigravity** when you create an agent.

## Learn more

[Documentation](docs/README.md) · [Local development](docs/local-development.md) · [Deployment](deploy/README.md) · [Contributing](CONTRIBUTING.md)

## License

[Apache-2.0](LICENSE). Third-party components and assets retain their own licenses.
