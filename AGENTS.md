# Relay Agent Guide

Start here. Read the guides that match the task before editing. Combine all
matching technical and feature guides for changes that cross boundaries.
If the scope expands, read the additional guides before touching that area.
Follow the linked guides as repository instructions. Leave unrelated guides
unloaded.

## Required disciplines

- **Follow [TECHNICAL-DESIGN.md](TECHNICAL-DESIGN.md) for every feature.**
  Read it before planning or implementing changes and apply it during review.
- **Follow [UI-DESIGN.md](UI-DESIGN.md) for every user-facing feature.** Read it
  before proposing a design and use its checklist during review.
- **Preview every UI change before implementation.** Show the user a
  [design preview](docs/agents/web/ui.md#design-preview) and wait for
  approval before editing the product UI.
- **Every daemon-affecting change must bump the relay-daemon release version.**
  Follow the [release checklist](docs/agents/daemon/overview.md#release-checklist).
  Increment `version` in `packages/relay-daemon/package.json` and sync
  `package-lock.json` in the same change. This includes fixes, refactors,
  shared runtime changes in `packages/relay-core/` and installer bundle changes,
  even when capabilities and protocol versions stay unchanged.

## Global rules

- Preserve existing work. Inspect the working tree before editing and keep
  unrelated changes out of the diff you deliver.
- Keep new backend runtime code in Python unless a migration requires a
  TypeScript compatibility shim. Respect module boundaries.
- The backend queues work. Only daemons execute agents. Never mock or seed
  data in the server.
- Keep session and task event logs authoritative. Preserve ownership checks,
  workspace isolation and the privacy of daemon credentials.
- Use [GLOSSARY.md](GLOSSARY.md) for product vocabulary in code, UI, tests,
  issues and docs. Avoid listed synonyms. Check new terms against the glossary
  and update it in the same change when the domain model changes.
- Use CodeGraph first for structural questions and literal search for strings.
  For library, framework, SDK, API, CLI or cloud service questions, use Context7.
  Read [tool instructions](docs/agents/tools.md) for scope and exceptions.

## External Action Boundaries

Use networked tools read-only by default. Search, inspect and draft within
scope. Obtain explicit authorization before posting, publishing, pushing,
merging, starting paid jobs, dispatching remote agents, modifying third-party
resources or changing credentials. When authorization is unclear, keep drafts
local. Preserve user configuration and private state.

## Repository map

| Area | Responsibility |
| --- | --- |
| `backend/` | Python/FastAPI control plane, CLI in `backend/relay/cli.py` |
| `packages/relay-core/` | Shared protocol, commands and runtime helpers |
| `packages/relay-daemon/` | Execution plane, CLI in `src/cli.ts` |
| `packages/relay-supervisor/` | Managed Computer lifecycle |
| `web/` | Next.js web client |

Use npm workspaces with Node.js 22.19+ and Python 3.14 with uv.
Treat `dist/`, `web/out/`, `web/.next/`, `node_modules/`, `.oci/` and `.relay/`
as generated output or private state.

## Technical guides

| When working on | Read |
| --- | --- |
| Cross-module changes, ownership, API or event consumers | [Architecture](docs/agents/architecture.md) |
| Domain changes and architectural decisions | [Domain and ADRs](docs/agents/domain.md) |
| Local setup, commands, builds, migrations and devbox | [Development](docs/agents/development.md) |
| Python, FastAPI, admin, layering or module size | [Backend](docs/agents/backend/overview.md) |
| Stores, event reducers, snapshots, indexes or migrations | [Persistence](docs/agents/backend/persistence.md) |
| Accounts, authorization, ownership, invitations or passwords | [Authentication](docs/agents/backend/authentication.md) |
| Dispatch, execution reservations, recovery or collaboration | [Execution](docs/agents/backend/execution.md) |
| Daemon, relay-core, CLI output, preflight or installer inputs | [Daemon and releases](docs/agents/daemon/overview.md) |
| Registration, node credentials, liveness, leases or wire changes | [Daemon protocol](docs/agents/daemon/protocol.md) |
| BoxLite, workspace paths, mounts or artifacts | [Sandbox](docs/agents/daemon/sandbox.md) |
| Web entry, routes, requests or mutations | [Web](docs/agents/web/overview.md) |
| Pages, styles, touch, Home or onboarding | [Web](docs/agents/web/overview.md) and [UI](docs/agents/web/ui.md) |
| Caching, SSE, history, polling or loading performance | [Web performance](docs/agents/web/performance.md) |
| Supervisor, cloud Computers, Railway or Cloudflare | [Deployment](docs/agents/deployment.md) |

## Feature guides

| When working on | Read |
| --- | --- |
| Threads, waits, suggestions, permissions or live messages | [Threads](docs/agents/features/threads.md) |
| Backlog, dependencies, GitHub imports or scheduling | [Tasks](docs/agents/features/tasks.md) |
| Automations, routines, triggers or delivery | [Automations](docs/agents/features/automations.md) |
| Computer limits, access or connection status | [Computers](docs/agents/features/computers.md) |
| Logical Agents, runtimes, models, Placements or Teams | [Agents](docs/agents/features/agents.md) |
| Project setup, membership, Workflows or files | [Projects](docs/agents/features/projects.md) |
| Notifications, watcher or outdated clients | [Notifications](docs/agents/features/notifications.md) |
| Channels, chat, Service Connections or Relay MCP | [Integrations](docs/agents/features/integrations.md) |

For example, changing the daemon's handling of live messages requires the
Daemon and Threads guides. Include the protocol guide for wire changes and
the execution guide for backend dispatch changes.

## Workflow and handoff

- Track issues and specs in [GitHub Issues](docs/agents/issue-tracker.md)
  for `droxer/Relay`. Use the five [triage labels](docs/agents/triage-labels.md).
- Before handoff read [verification](docs/agents/verification.md). For behavior
  changes add or update focused tests and run `npm test`. Run the additional
  web and phone checks when applicable. Review the diff and report test
  results and remaining risks.
- For daemon changes verify the increase and lockfile match in the diff.
  Report the previous and new release versions.
- For PR review prepare the [review packet](docs/agents/review.md).

## Maintaining this guide

Keep global rules and routing here. Put implementation details and new
domain rules in the owning guide. Link new guides directly from this file
and update routes when responsibilities move. Keep this file within 150
lines and 10 KiB. Run the same guide checks as CI with
`python3 -m unittest discover -s .github/scripts -p 'test_agent_guides.py'`.
