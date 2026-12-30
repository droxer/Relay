# Local Development

This guide covers the local Relay developer workflow: prerequisites, setup,
service commands, data layout, and test organization.

## Prerequisites

- Node.js 22.19 or newer
- npm
- Python 3.14 (`uv python install 3.14`)
- uv
- PostgreSQL — sessions, tasks, events, and artifacts always live in the
  database; see [Backend Database Migrations](#backend-database-migrations)
- Docker with the local daemon running
- Hardware virtualization for BoxLite
- API keys for the agents you plan to run

## Technology Stack

| Layer | Technology |
|---|---|
| Backend | [FastAPI](https://github.com/fastapi/fastapi), [SQLAlchemy](https://github.com/sqlalchemy/sqlalchemy), [Pydantic](https://github.com/pydantic/pydantic), [Alembic](https://github.com/sqlalchemy/alembic), [uv](https://github.com/astral-sh/uv) |
| Web | [Next.js](https://github.com/vercel/next.js), [React](https://github.com/facebook/react), [Tailwind CSS](https://github.com/tailwindlabs/tailwindcss), [TanStack Query](https://github.com/TanStack/query), [Zustand](https://github.com/pmndrs/zustand) |
| Sandboxing | [BoxLite](https://github.com/boxlite-ai/boxlite) |
| Agents | Codex, [Claude Code](https://github.com/anthropics/claude-code), Pi, [OpenCode](https://opencode.ai), [Google Antigravity CLI](https://antigravity.google/docs/cli/) |

## Environment Files

Relay uses project-local env files at each runtime boundary:

- `backend/.env`: Python backend settings, migration database URL, and optional
  task scheduler tuning (`RELAY_TASK_SCHEDULER_ENABLED`,
  `RELAY_TASK_SCHEDULER_INTERVAL_SECONDS`, `RELAY_TASK_SCHEDULER_MAX_DISPATCHES`,
  `RELAY_TASK_SCHEDULER_TIMEZONE`). Chat channels stay unmounted unless
  `RELAY_CHANNELS_ENABLED=1` is set here and the web UI is built with
  `NEXT_PUBLIC_RELAY_CHANNELS_ENABLED=1`.
- `web/.env.local`: Next.js development proxy settings.
- `packages/relay-core/.env`: shared TypeScript runtime and agent credential
  defaults.
- `packages/relay-daemon/.env`: daemon connection, sandbox, workspace, and
  optional agent credential overrides.
- `packages/.env`: repository-wide fallback values.

Create backend settings from the example:

```bash
cp backend/.env.example backend/.env
```

Create web settings from the example:

```bash
cp web/.env.example web/.env.local
```

Create package settings from the example. `packages/.env` is the only one the
Quick start needs: `relay-core` loads it on import, before any package-local
file, so credentials placed there reach the core runtime, the daemon, and the
supervisor alike.

```bash
cp packages/.env.example packages/.env
```

Add a package-local file only to override that fallback for one package — for
example a different `OPENAI_BASE_URL` for the daemon than for the supervisor:

```bash
cp packages/relay-core/.env.example packages/relay-core/.env
cp packages/relay-daemon/.env.example packages/relay-daemon/.env
```

For BoxLite guests, set agent credentials in `packages/.env`, or in a
package-local `.env` file to override them for that package. Local computers
use the installed CLI's own login and configuration:

```bash
ANTHROPIC_API_KEY=...
OPENAI_API_KEY=...
OPENAI_BASE_URL=...       # optional compatible endpoint
OPENAI_MODEL=...          # optional
PI_API_KEY=...            # optional override
PI_BASE_URL=...           # optional override
PI_MODEL=...              # optional override
```

Local computers (`--sandbox none`) run the user's installed agent CLI from
`PATH`, using its existing login, provider, model, and configuration. Log in and
configure Codex, Claude, Pi, or OpenCode directly with that CLI before connecting
the computer. Relay does not generate local agent credentials or provider config,
translate Relay credential aliases, select a model/provider, or install shared
skills into the user's agent directories. Native launch-environment settings,
including custom `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, and `PI_CODING_AGENT_DIR`,
remain available. Relay's automatically loaded `.env` values do
not override these local runtime settings.

Local execution defaults to `--local-permission-policy native`: Relay does not
add Codex's approval/sandbox bypass, Claude's `bypassPermissions`, or OpenCode's
`--auto`. Relay forwards supported tool permission requests through its
permission broker and the CLI's own sandbox policy applies.
For an explicitly trusted computer, pass `--local-permission-policy trusted`
(or set `RELAY_LOCAL_PERMISSION_POLICY=trusted`) to opt into those flags.
`--allow-host-agent-execution` remains required independently. BoxLite keeps its
existing unattended execution policy inside the guest. Pi has no additional
permission override in either policy.

For local Claude/Codex tasks with assigned Relay skills, materialized skill paths
are included in the task instructions instead of replacing the CLI's auth/config
home. Local Pi uses explicit skill-path options. The user's native
skills and runtime configuration otherwise remain under that runtime's control.

BoxLite guests are provisioned separately from the environment variables above:

- Claude requires the configured Anthropic API key.
- Codex requires an API key and uses the native provider when `OPENAI_BASE_URL`
  is empty; a custom endpoint selects Relay's `dashscope` provider.
- Pi receives generated auth and model files for the selected provider.

Provider keys and aliases are stripped from subprocess inheritance, then only
the selected runtime's native launch credentials (local) or provisioned
credentials (BoxLite) are injected. Readiness is offline and does not verify
provider-side key revocation or endpoint availability. A remote daemon using
`--sandbox none` likewise expects its host's native runtimes to be configured.

Grok Build on a personal Computer needs `grok login` or an `XAI_API_KEY`
available to the daemon. After signing in, refresh the Computer's runtimes in
Relay. When setting up a Grok Build Agent, open **More options** and choose a
**Model** from the Computer's catalog, or leave it blank to use Grok's default.
**Send now** cancels the active prompt and sends the follow-up in the same ACP
session. This also works under the trusted local permission policy.

Precedence, widest to narrowest: shell environment values always win, then a
package-local `.env`/`.env.local`, then the `packages/.env` fallback. A key
already set by a wider source is never overwritten by a narrower one.

Do not put long-lived secrets into prompts, events, artifacts, or memory.

## Setup

Install Node dependencies:

```bash
npm install
```

Run the active test suite:

```bash
npm test
```

`npm test` runs suites sequentially. Node, Vitest, pytest and Playwright use
at most two test workers per invocation by default. Test builds also limit
Next.js page workers and Rayon threads to two each. Separate invocations,
CI jobs and browser processes can use additional CPU.

Run only the TypeScript tests:

```bash
npm run test:ts
```

Run only the Python backend tests:

```bash
npm run test:py
```

`test:py` uses `UV_CACHE_DIR=.uv-cache` so dependency downloads and builds stay
inside the repository workspace. The backend suite runs in parallel through
pytest-xdist — `-n 2 --dist loadfile` from `backend/pyproject.toml`, two
workers with each file's tests kept on one worker. Add `-n0` for a serial
run when debugging a failure that only reproduces under load, for example
`npm run test:py -- -n0 backend/tests/api/test_auth.py`.

Backend tests use real password hashing with 1,000 PBKDF2 rounds to avoid
repeating the production CPU cost for every account fixture. Tests marked
`production_password_hash` retain the production cost and verify its work
factor, salts, and password checks. To run all tests at the production cost:

```bash
npm run test:py -- --full-password-cost
```

To find slow tests, use `npm run test:py -- --durations=20`. For a focused
run, pass a test path, for example
`npm run test:py -- backend/tests/api/test_auth.py -q`.

Test-created shared database engines are disposed after each test, so pools
and their SQL compilation caches do not accumulate across the suite. Stores
within a test still share their engine and database as they do in the app.

Production and test stores use the same bounded database reads: team views
fetch members in batches of up to 500 IDs through one connection checkout,
and account lookup joins the User in one query. These paths reduce database
round trips while retaining deleted-record filtering and roster order.
Schema verification also keeps its reflection queries on one connection per
store, avoiding repeated pool checkouts and PostgreSQL liveness pings during
app startup.

### Personal-computer setup troubleshooting

An online computer can still lack the capabilities required for team dispatch.
If a current daemon reports a `work-results` upgrade error after a backend
restart, apply database migrations (`make backend-migrate`) and restart the
backend with the current code. Migration `20260924_0080` makes daemon capabilities
durable. Existing computers populate the new field on their next full
registration (normally within five idle minutes); restarting the daemon when it
has no active work triggers registration immediately. Older daemons that do not
advertise `work-results` still need to be upgraded.

Use the installation command from **Connect this computer** and enter the node
token when prompted. Successful setup prints **Connected to Relay**; the service
runs in the background without a PATH change or another manual daemon command.
Re-running setup for the same computer replaces its service definition.
`relay update` runs the installer only when the selected Computer has an older
client than its backend offers. An upgrade uses the saved credentials and runtime
profile. It pauses admission
of new work through the restart and refuses while runs are in flight unless
given `--force`. If the daemon cannot acknowledge the pause, the update aborts
safely. The updater waits for the replacement daemon to register with Relay
before reporting success. If startup or registration fails, it restores the
previous service and releases the pause. Run the install command from Relay
to reconnect a Computer whose credential was rejected.

For troubleshooting, append `--verbose` to that installation command to print the
log location, service stop command, and CLI location. This re-runs setup and
restarts the service, so use it when no work is running on that computer.

Setup saves a private `~/.relay/daemon-nodes/<id>/runtime-profile.json`. It
preserves selected native configuration directories, PATH, proxy and certificate
settings; the daemon loads it through `--runtime-profile <absolute-path>`.
Preflight uses the same selected environment. Agent discovery honors the active
Codex/Claude/Pi/OpenCode configuration directories, including custom homes.

Prefer each CLI's saved login for background services. If a runtime needs native
environment credentials, place the required key/value pairs in a private JSON
file owned by your user (`chmod 600`) and append
`--runtime-env-file /absolute/path/runtime-env.json` to setup. The profile stores
only the file reference, not copies of these credentials. Only supported runtime
variables are accepted; arbitrary shell variables and `NODE_OPTIONS` are rejected.
Setup checks for launch-time provider credentials before opening the browser for
approval. If your CLIs use saved logins, omit any unused credential variables
from the installer’s environment.
The reference is loaded at daemon startup; restart the service after rotating it.
Do not put this file in the agent workspace or commit it to a repository.

The installer also accepts `--local-permission-policy native|trusted` and saves
the choice in service arguments. Reinstall existing services to receive profiles;
existing manual local launches now use `native` unless explicitly configured.

`--doctor` checks the issued node token through a read-only authentication
endpoint and performs local CLI preflight. It does not register a node, renew its
heartbeat, generate a token, or overwrite saved credentials. The running daemon
owns registration. Diagnostics may still write local logs and invoke CLI health
commands; CLI-owned side effects are controlled by that runtime.

New or reinstalled services restart after failures, but stay stopped after a
clean exit, including when the backend reports the computer was deleted. Existing
service definitions receive this policy on the next setup run. Login startup is
still enabled; a deleted registration exits cleanly if launched again at login.

On macOS, `relay stop`, setup, and service removal wait for launchd to unload
the old service.
The wait allows the default 10-second shutdown grace (or the positive
`RELAY_DAEMON_SHUTDOWN_GRACE_MS` value in the invoking environment), plus 30
seconds for cleanup. `relay stop` reports success only after the label is gone;
if unloading cannot be confirmed within that deadline, it reports failure. Setup
starts the replacement only after the old label is gone.

## Pre-commit hooks

Relay uses [pre-commit](https://pre-commit.com/) to run lightweight checks before
every commit. The configuration lives in `.pre-commit-config.yaml`.

Install the Git hooks once after cloning (this also syncs the backend dev
environment):

```bash
make pre-commit-install
```

Run all hooks against the entire repository:

```bash
make pre-commit-run
```

By default the hooks run:

- `trailing-whitespace`, `end-of-file-fixer`, and syntax checks for YAML, TOML,
  JSON, and Python AST.
- `check-added-large-files`, `check-merge-conflict`, `detect-private-key`, and
  `mixed-line-ending`.
- A check that `backend/uv.lock` is in sync with `backend/pyproject.toml`.
- TypeScript type checks for workspace packages (`packages/tsconfig.json`) and
  the web app (`web/tsconfig.json`) when matching `.ts` or `.tsx` files change.

## Backend Database Migrations

See the canonical
[`backend/migrations/README.md`](../backend/migrations/README.md) for applying
Alembic migrations, storage settings, and importing legacy session files.

## BoxLite Devbox

Build and export the BoxLite devbox image:

```bash
make devbox-oci
```

You only need to rebuild and export the devbox image when `dockerfile` changes.
This convenience target performs both steps:

```bash
make run-fresh
```

To mount a specific host workspace into the Relay devbox:

```bash
make daemon WORKSPACE=/path/to/workspace
```

The host workspace mounts into the BoxLite guest at `/workspace`
(`GUEST_WORKSPACE`). The guest `agent` user's UID/GID is aligned to the host
owner so generated files keep sane ownership.

## Running Services

Start the Python backend:

```bash
make backend
```

The backend loads `backend/.env` and listens on `BACKEND_PORT`, defaulting to
`8790`. It also starts the background task scheduler by default, which promotes
due routines and dispatches assigned tasks to ready daemon nodes. Disable or
tune it with `RELAY_TASK_SCHEDULER_ENABLED`, `RELAY_TASK_SCHEDULER_INTERVAL_SECONDS`,
and `RELAY_TASK_SCHEDULER_MAX_DISPATCHES`. Event/webhook automations use the same
scheduler and daemon dispatch path. `RELAY_AUTOMATION_MAX_RUNS_PER_HOUR` defaults
to 6 per automation, `RELAY_AUTOMATION_OUTBOX_BATCH` to 200 rows per tick, and
`RELAY_AUTOMATION_WEBHOOK_RATE_LIMIT` to 60 authenticated calls per minute per
automation, and `RELAY_AUTOMATION_WEBHOOK_FAILURE_LIMIT` to 20 rejected tokens
per minute per caller IP, so bad tokens cannot use up an automation's budget.
Webhook rate limiting is per backend process; multiple replicas also need an
edge limiter. `RELAY_AUTOMATION_TRIGGERS_ENABLED` (default on) set to 0 limits new
triggers to schedules. Disabling the task scheduler stops recording task and run events
for automations (nothing would drain them), and leaves webhook events queued
until it resumes (or retention removes them). Override the port with:

```bash
make backend BACKEND_PORT=9000
```

For a separate Procrastinate background process, see
[Background jobs](guides/background-jobs.md). Point `RELAY_DATABASE_URL` at
PostgreSQL, set `RELAY_BACKGROUND_MODE=external` in `backend/.env`, apply the Relay migrations,
and start `make backend-worker` alongside `make backend`. The worker command
initializes the queue schema if needed before starting. External mode stops the API's
periodic consumers while keeping automation event production enabled;
`RELAY_TASK_SCHEDULER_ENABLED=0` still disables task scheduling globally.

Failed task dispatches block immediately and require an explicit manual retry.
Use **Retry** on the blocked task card/row, or **Run** on its routine. The manual
start endpoint reopens the existing blocked task/occurrence only when no active
dispatch claim or run request owns it; repeated starts do not duplicate runs.
There is no automatic retry count, backoff, or retry timer. The failure reason
remains on the task. The scheduler still promotes future routine occurrences
and starts newly assigned work when a daemon becomes available.

Start a daemon connected to the backend:

```bash
make daemon
```

The daemon reads `packages/relay-daemon/.env`. If no `RELAY_SANDBOX_ID` is set
there, pass one for a single run:

```bash
make daemon SANDBOX_ID=sbx_local
```

Run the web UI in dev mode:

```bash
make web
```

The web dev server reads `web/.env.local`; set `RELAY_BACKEND_URL` there to
change the backend proxy target. The exported UI at `/` includes chat,
backlog, routines, MCP, skills, channels, and the admin page. You can also
override the backend URL for one run:

```bash
make web RELAY_BACKEND_URL=http://127.0.0.1:9000
```

Reconcile managed computers (only needed when testing managed-node
provisioning):

```bash
make supervisor
```

Remote daemons use the same outbound HTTP(S) protocol as local daemons:
enrollment or token-authenticated registration, heartbeats, command polling,
and run events. The backend URL must be reachable from the remote machine.
No inbound connection to the daemon is needed for this protocol.

The legacy `--provider command` supervisor option is an optional remote
bootstrap adapter. Its template must idempotently ensure the daemon is
running (for example, through the remote machine's service manager), and
must pass the remote workspace and backend URL explicitly. A bootstrap
process exiting does not mean the remote daemon disconnected: the supervisor
uses HTTP heartbeat state and allows 15 minutes for registration before
retrying bootstrap. Supervisor shutdown leaves remote daemons running.
The default managed provider remains `local-process`, which can also run on
a cloud host; it owns local process cleanup while daemon communication uses
HTTP. Managed instances that never become ready time out after 15 minutes.

BoxLite downloads a small guest bootstrap image independently of Docker. If
the host needs an outbound proxy for OCI registries, put the proxy URL in the
supervisor's local environment file so only managed daemon children inherit
it:

```dotenv
# packages/relay-supervisor/.env.local
RELAY_BOXLITE_PROXY_URL=http://127.0.0.1:7890
```

Relay maps this scoped setting to the standard HTTP/HTTPS proxy variables for
managed daemons and keeps loopback backend traffic in `NO_PROXY`. It does not
proxy the supervisor's own backend requests.

Stop Relay and BoxLite processes:

```bash
make stop
```

## Local API And Web UI

Start the local server mode:

```bash
make serve
# or choose a port:
make serve PORT=9000
```

By default, `make serve` listens on `127.0.0.1:8787`. It reads real state from
the configured database and `.relay/`; it does not seed, mock, or display dummy
work.

Canonical route groups:

```text
GET  /api
     /api/v1/auth/...
     /api/v1/threads/...
     /api/v1/tasks/...
     /api/v1/agents/...
     /api/v1/teams/...
     /api/v1/sandboxes/...
     /api/v1/daemon-nodes/...
     /api/v1/admin/...
     /api/v1/internal/chat/...
GET  /api/openapi.json
GET  /api/docs
GET  /api/redoc
```

The complete operation contract is in [HTTP API and Web URL Contract](api.md).
The backend serves the exported web UI from `web/out` on the canonical clean
paths. In development, `make web` starts Next.js and proxies `/api/:path*` and
`/profile-images/:path*` to the backend. Use the backlog and routine pages to
manage assigned work and recurring schedules; the backend scheduler dispatches
due routines and assigned tasks when daemon nodes are ready.

### Admin authentication

The administration API (`/api/v1/admin/*`) requires an admin session. For local
development, initialize the first admin explicitly with the helper script:

```bash
script/init_users.sh --email 'admin@example.com' --password 'choose-a-strong-password'
```

By default this creates user `admin` with the `admin` role and binds it to
user `admin` in department `administration`. A password and an email must be
supplied with `--password` (or `RELAY_INITIAL_ADMIN_PASSWORD`) and `--email`
(or `RELAY_INITIAL_ADMIN_EMAIL`); there is no built-in password. Pass
`--username`, `--role`, `--user-id`, `--department-id`, or `--department-name`
to customize the initial user.

### Demo data for UI snapshots

Create a regular demo user once so screenshots and manual UI checks stay
isolated from administrator data:

```bash
script/init_users.sh \
  --username demo \
  --email 'demo@example.com' \
  --password 'choose-a-local-test-password' \
  --role user \
  --user-id demo \
  --department-id product \
  --department-name Product
```

With the web UI running on port `5000`, seed the demo user's computers,
agents, teams, tasks, and threads through the public API:

```bash
RELAY_DEMO_PASSWORD='choose-a-local-test-password' python3 script/seed_demo.py
```

The seed is idempotent and can be run again before a snapshot to refresh the
demo computer's ready state. Set `RELAY_DEMO_BASE_URL` or
`RELAY_DEMO_USERNAME` when testing another local instance or account.

### README snapshots

The product snapshots in `README.md`, `README.zh-CN.md`, and
`README.zh-TW.md` are generated, not hand-captured. The script loads the
static web export and answers every API call from the demo data in
`script/readme-snapshots/fixtures.mjs`, so it needs no backend, database,
daemon, or agent credentials — and it can show states a seeded backend cannot,
such as a run in flight:

```bash
npm run build -w web
node script/readme-snapshots/capture.mjs
node script/readme-snapshots/capture.mjs --mobile
```

It writes `docs/images/relay-<surface>.png`, plus the `-zh-CN` and `-zh-TW`
variants. The desktop run captures Home and Threads at 2880×1800. The phone
run captures Home, Threads and Tasks at 780×1688. Pass `--only <surface>` to refresh one snapshot,
or `--draft --out <dir>` for a quick 1x pass while editing fixtures. The run
fails if a page throws, renders an error boundary, never reaches its ready
selector, or requests an API path the fixtures do not answer. It uses the
Chromium that Playwright installs (`npx playwright install chromium`).

The Traditional Chinese snapshots show their own sample tasks and
conversations; the English and Simplified Chinese ones keep the English sample
data. The translations live in `script/readme-snapshots/sample-copy-zh-TW.mjs`
and are keyed by the English string, so one entry translates every place that
string appears — a task title, a thread goal, a line of an agent's answer.

For a token-gated bootstrap instead, set `RELAY_ADMIN_TOKEN` and create the
first admin explicitly:

```bash
curl -X POST http://127.0.0.1:8790/api/v1/auth/bootstrap \
  -H "Content-Type: application/json" \
  -d '{"token":"$RELAY_ADMIN_TOKEN","username":"admin","password":"secret123"}'
```

After bootstrap, log in to receive an `httpOnly` session cookie:

```bash
curl -X POST http://127.0.0.1:8790/api/v1/auth/login \
  -c cookies.txt -H "Content-Type: application/json" \
  -d '{"username":"admin","password":"secret123"}'
```

Then use the cookie for control-panel requests:

```bash
curl -b cookies.txt http://127.0.0.1:8790/api/v1/admin/daemon-nodes
```

## Data Layout

Session/task events, snapshots, artifacts, links, and token usage live in the
configured PostgreSQL database, as do daemon nodes and their command queue,
agents, teams, agent placements, and chat integrations. The event log is the
source of truth; snapshots are materialized views rebuilt from events. The
daemon host's private state directory (never mounted into an agent sandbox)
holds tokens and logs:

```text
~/.relay/daemon-nodes/<sandbox-id>/credentials/<user>.token  # daemon auth token
~/.relay/daemon-nodes/<sandbox-id>/logs/service.log          # service output (macOS/Windows)
~/.relay/daemon-nodes/<sandbox-id>/logs/<sandbox-id>.log     # daemon events and agent output
~/.relay/daemon-nodes/<sandbox-id>/logs/<run-id>.log         # one run's events and output
```

Use `relay logs` for the last 100 lines of service output, or `relay logs -f`
(`--follow`) to stream until Ctrl+C. Add `--computer <id>` when several computers
are installed; use `relay-dev` for a computer connected to a local backend.
Follow mode waits for the first log file to appear. Linux reads the systemd user
journal; macOS and Windows read `service.log`. Lifecycle messages, warnings, and
errors appear there alongside rendered agent output. Supervisors can disable
agent output echo with `RELAY_DAEMON_ECHO_AGENT_OUTPUT=0`.

Daemon and per-run `.log` files contain plain text with UTC timestamps, levels,
run context, and readable details. Existing `.jsonl` files are left in place as
historical logs; new entries go to `.log` files.

Accounts live in the configured database like every other store;
`RELAY_STORAGE` and `RELAY_AUTH_STORE` are retired and only log a warning when
set. Retired file-backed state under `.relay/` is no longer read or imported.
Installations with unmigrated account, thread, daemon, agent, team, placement,
chat, managed-node, or profile-image files must migrate them using an earlier
release before upgrading. Existing source files are left untouched.

## Relay MCP development

Relay MCP is hosted by the Python backend at `POST /api/v1/mcp`; starting
`make backend` starts its SDK lifespan too. There is no additional MCP service
or port. Build the TypeScript packages with `make build-packages` before testing
the Node stdio bridge. Python is required on the backend only.

Apply migrations through `20261106_0115` (MCP token digests; Connections uses
0114), then deploy the backend before installing a rebuilt Computer bridge that
requires the hosted endpoint. A local Computer running with `SANDBOX_MODE=none`
reconciles Relay MCP into its ready Agent Runtimes after registration. Restart
already open runtime sessions to load the configuration. Computers advertise
`project-manager-mcp` and `project-reader-mcp` for the corresponding run access.

Inspect `mcp-status.json` in the daemon's private state directory or run
`relay-daemon doctor` for ready, retrying, blocked or stale setup. Configuration
conflicts preserve user edits; revoked or unknown standalone credentials require
explicit reconnection. Keep tokens outside Project workspaces. See
[installation and recovery](guides/project-manager.md#local-agent-runtimes)
before changing runtime configuration or credential files.

The bridge requires an HTTPS backend, except loopback HTTP for local development.
Isolated runtimes need a backend reachable through their configured transport.
Service Connections have their own credentials, runtime restrictions and
[deployment setup](guides/connections.md#deployment-setup).

Focused backend verification (real Node interop checks require built packages):

```bash
uv run --project backend --extra dev pytest backend/tests/api/test_relay_mcp_api.py backend/tests/api/test_relay_mcp_protocol.py backend/tests/api/test_relay_mcp_transport.py -q
```

## Source Map

```text
backend/relay/cli.py                          relay binary entrypoint
backend/relay/app.py                          FastAPI backend application (create_app)
backend/relay/bootstrap/                      store wiring, background runtime, HTTP middleware
backend/relay/core/                           models, settings, env, ids, logging, storage config
backend/relay/persistence/                    event-sourced session/task/daemon/agent/team/
                                              project stores; tables/ declares every table
backend/relay/security/auth.py                account store, assembled from auth_accounts/
                                              auth_users/auth_departments/auth_sessions mixins
backend/relay/security/request_auth.py        login-session and admin checks for a request
backend/relay/sessions/controller.py          session mutation controller
backend/relay/sessions/bridge.py              session continuity and handoff
backend/relay/daemon_registry/node_backend.py daemon admission and run dispatch
backend/relay/daemon_registry/registry.py     daemon registry (mixins: nodes, commands,
                                              admission, delivery, progression, events, reaper)
backend/relay/tasks/scheduler.py              routine promotion and assigned-task dispatch
backend/relay/mcp/                            hosted MCP protocol, catalog, scopes and Project dispatch
backend/relay/api/projects/mcp.py             MCP token routes and compatibility JSON adapters
backend/relay/persistence/account/mcp_tokens.py digest-only MCP credential store
backend/relay/chat/integrations.py            chat integration glue
backend/relay/{accounts,agents,teams,projects, domain use cases, one package per aggregate
  tasks,skills,computer,execution,realtime}/
backend/relay/api/                            HTTP routes, one subpackage per domain (threads,
                                              tasks, projects, agents, computers, accounts,
                                              admin, chat, web); shared plumbing at the root
backend/migrations/                           Alembic backend storage migrations
packages/relay-core/src/index.ts              shared protocol and agent runtime exports
packages/relay-core/src/daemon-protocol.ts    TypeScript backend protocol types
packages/relay-core/src/commands.ts           agent command builders
packages/relay-core/src/prompts.ts            agent prompt builders
packages/relay-core/src/renderers.ts          stream-json and JSONL renderers
packages/relay-core/src/token-usage.ts        TokenUsage type and normalizeTokenUsage
packages/relay-daemon/src/cli.ts              daemon binary entrypoint
packages/relay-daemon/src/index.ts            daemon runtime
packages/relay-daemon/src/relay-mcp*.ts        MCP stdio/HTTP transport, run proxy and installation
packages/relay-daemon/src/box.ts              BoxLite VM setup
packages/relay-daemon/src/execution.ts        BoxLite execution manager
packages/relay-daemon/src/sandbox-session.ts  sandbox session lifecycle and agent preflight
web/src/components/BacklogPage.tsx            web task backlog view
web/src/components/RoutinesPage.tsx           web recurring routines view
web/                                          Next.js web frontend
```

Keep backend runtime code in `backend/relay/` (`core/`, `persistence/`,
`security/`, `sessions/`, `daemon_registry/`, `tasks/`, `chat/`, `services/`,
and `api/`), TypeScript protocol/client exports in `packages/relay-core/src/`,
daemon execution code in `packages/relay-daemon/`, and frontend code in
`web/`.

## Testing

```bash
npm run build
npm run test:ts
npm run test:py
npm test
```

Test coverage is organized as:

- `backend/tests/`: Python event stores, artifacts, controller behavior, linked
  task updates, daemon registry behavior, task scheduler/routine promotion, and
  HTTP API routes.
- `packages/relay-core/tests/handoff.test.ts`: prompt contracts, Codex verdict
  parsing, command generation, stream renderers, and BoxLite helpers.
- `packages/relay-daemon/tests/daemon.test.ts`: daemon registration, command
  polling, and agent execution.
- `web/tests/status.test.ts`: web status derivation for daemon nodes and
  conversations.
- `web/tests/backlog.test.ts`: backlog filtering, sorting, and display helpers.
- `web/tests/agentStream.test.ts`, `web/tests/messageBlock.test.ts`,
  `web/tests/tokenUsage.test.ts`, `web/tests/manageAgents.test.ts`: web
  component and utility unit tests.

Use focused tests for behavior changes, then run the relevant layer before the
full `npm test`.

## Implementation Notes

- The backend is the control plane and must not execute agent CLIs in-process.
  The background `TaskScheduler` only promotes due routines and dispatches
  already-assigned tasks through daemon commands.
- Durable state is append-only; add events instead of mutating history.
- Snapshots are derived from event logs.
- Keep API state real: no seeded demo tasks, fake agent runs, or dummy
  artifacts.
- Agent execution belongs in the daemon and shared TypeScript runtime.
- Claude uses `--output-format stream-json`; Codex uses `exec --json`; render
  both through stream renderers instead of printing raw JSON.
- Pi versions differ: use `-P` only when `pi --help` advertises `-P` or
  `--print-streaming`; otherwise fall back to `-p`.


### Concurrent Agent Runtime scheduling

`RELAY_DAEMON_MAX_CONCURRENT_RUNS` bounds simultaneous runs on a Computer
(default five), independently of Logical Agent identity or Agent Runtime
kind. One daemon can run two Codex and two Claude Tasks at the same time
when they have separate workspaces.
One Logical Agent can also execute several Tasks in separate workspaces.
Each run keeps its own command, Thread, output, and cancellation identity.
The same Task and concurrent turns of the same Thread remain exclusive.

For a background service, set `RELAY_DAEMON_MAX_CONCURRENT_RUNS` in the
environment of the setup command or in the private JSON file supplied with
`--runtime-env-file`. Setup saves the setting in the runtime profile or
keeps the file reference. Restart the daemon after editing the file.

BoxLite resources can be bounded separately from admitted runs:

- `RELAY_DAEMON_MAX_GUESTS` caps resident guests, including booting guests and
  guests whose retirement is unconfirmed. It defaults to the run limit.
- `RELAY_DAEMON_MAX_CONCURRENT_BOOTS` caps unresolved guest boot operations.
  It defaults to the guest limit. A boot timeout does not free this budget
  until the underlying native operation settles.

For example, five admitted runs, three resident guests, and one boot at a time
can reduce startup spikes. Runs waiting for a guest still occupy run capacity
and can be cancelled; discovery shares the boot budget. Host-process execution
has no guest pool. All three limits require positive integers. Both guest
settings are preserved by background-service setup in the same way as the run
limit; restart the daemon after changes. Keep the default run limit until
measurements on the target Computer justify increasing it.

Runs sharing a Project directory or another physical workspace remain serial.
The backend leaves known workspace contenders undelivered so an independent
workspace can use a free slot. It bounds active run requests to twice the
Computer's capacity to accommodate waiters; this queue bound does not raise
execution capacity. A database dispatch claim atomically reserves execution
capacity across backend replicas, including commands staged but not yet
published. If another run takes the last slot during Task dispatch, the
Task stays queued for the scheduler. Direct Thread requests can return
`capacity_exhausted` and can be retried when a slot opens.

The daemon's physical-path locks remain authoritative for aliases and access
from multiple daemons. This scheduling behavior does not isolate concurrent
writes to one Project directory or bypass reservations with unconfirmed exits.

### Diagnosing cancellation without discarding exit evidence

A connected computer can still have an unconfirmed agent exit. Check daemon
logs for termination-request failures, overdue cancellation, process-group
cleanup, and output-drain warnings. The daemon watches exit concurrently with
output collection. It retries stop requests and escalates cancellation after
five seconds. The BoxLite guest supervisor owns a separate process group and
stays alive until its executing members have stopped; a stop timeout is never
terminal evidence. Host process cleanup follows the same reservation rule.

Private `executions/` records under the daemon state directory retain command,
run, thread, and lease identities before work starts. On restart, unresolved
identities are logged and their starts are fenced against duplicate execution.
They are removed only after terminal evidence reaches the durable outbox.
Output and terminal events already in `terminal-events/` replay after reconnect.
A journal entry alone does not establish whether a process is alive or dead and
is not sufficient to finish a pending deletion. Do not delete private journal
or outbox files to unblock work.

This supervision covers the owned process group. Workloads that deliberately
create another session need separate reconciliation; neither a heartbeat nor
silence can certify that those processes stopped. Deploy the updated daemon
for new executions; an agent already running under an older daemon does not
acquire the new supervisor retroactively.


## Relay client release version

Run `relay --version` (also `relay -v` or `relay version`) to inspect the
installed client release; `relay-dev` supports the same commands.
`relay-daemon --version` reports the daemon release without connecting to the
backend. These commands report the package they run, so restart after updating
to have the running daemon register the new version.

`packages/relay-daemon/package.json` is the release version source. When cutting
a client release, update that package's version and matching workspace dependency
and lockfile entries, then run `npm run build:computer`. The CLI, daemon
registration's `clientVersion`, and bundle manifest all read that package version.
Release versions are independent of `DAEMON_NODE_PROTOCOL_VERSION` and capability
names; bumping a release does not change protocol compatibility or the
capability-based Outdated Client check.
