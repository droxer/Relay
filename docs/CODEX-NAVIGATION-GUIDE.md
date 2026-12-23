# Codex Navigation Guide

Use this guide after `AGENTS.md`. The agent guide defines repository-wide
rules and invariants; this document answers three practical questions:

1. Where is the source of truth for a behavior?
2. Which neighboring surfaces must change with it?
3. What evidence belongs in the final review or PR diff packet?

Relay has no `CODEOWNERS` file. “Ownership” below means code ownership by
module and responsibility, not a named person or team.

## Fast Architecture Map

```text
web/
        |
        | HTTP / SSE under /api/v1
        v
backend/relay/api/                 request validation and authorization
        |
        +--> sessions/             session state transitions and continuity
        +--> domain packages       application operations (tasks, projects, agents, …)
        +--> daemon_registry/      dispatch, leases, cancellation, liveness
        +--> tasks/                routine promotion and scheduling
        +--> persistence/          authoritative events and projections
                    |
                    v
             configured database

backend daemon command queue
        |
        v
packages/relay-daemon/             execution-plane process
        |
        v
packages/relay-core/               CLI commands, prompts, renderers, protocol
        |
        v
BoxLite or explicitly local execution
```

The backend is the control plane and never runs an agent process. The daemon is
the execution plane. Session and task event logs are authoritative; snapshots,
relational columns, list summaries, and dashboard rows are projections.

## Source-of-Truth Ownership

| Concern | Start here | Check alongside it |
| --- | --- | --- |
| FastAPI construction, middleware, lifespan | `backend/relay/app.py`, `backend/relay/bootstrap/` | `backend/relay/core/settings.py`, `backend/relay/api/deps.py`, API tests |
| Public URL and response contract | `backend/relay/api/contract.py`, domain route in `backend/relay/api/` | `docs/api.md`, `web/src/api.ts`, `packages/relay-core/src/api-url.ts` |
| Authentication and record access | `backend/relay/security/request_auth.py`, `backend/relay/api/actors.py` | `security/auth.py` (account store mixins), auth API tests and daemon-token tests |
| Relay MCP protocol and tools | `backend/relay/mcp/` (`http.py`, `server.py`, `catalog.py`, `access.py`, `credentials.py`, `operations.py`) | `app.py` ASGI route/lifespan, `api/projects/mcp.py` compatibility/token routes, `persistence/account/mcp_tokens.py`, daemon `relay-mcp*.ts` transport; `docs/system-architecture.md` §4 and `docs/guides/project-manager.md` |
| Service Connections and work access | `backend/relay/connections/`, `persistence/connection/`, `api/connections/` | `core/connections.py`, Automation occurrence snapshots, registry delivery, core MCP launcher, Connections page and work pickers; `docs/guides/connections.md` |
| Project setup drafts | `backend/relay/api/projects/setup.py`, `projects/setup.py` | `api/projects/setup_task.py`, collaboration round preparation, setup and plan API tests |
| Chat provider coordination | `backend/relay/persistence/chat/coordination.py`, `persistence/chat/store.py` | `api/chat/integrations.py`, chat concurrency/coordination/query-bound tests; `docs/guides/chat-integrations.md` |
| Chat configuration and credentials | `backend/relay/persistence/chat/store.py`, `integrations.py`, `secrets.py`; pure `chat/rules.py` | migration `20261106_0117`, configuration concurrency/legacy/migration tests; `docs/guides/backend-operations.md` |
| Chat audit and conversation records | `backend/relay/persistence/chat/audit.py`, `conversations.py` | `persistence/chat/store.py`, `api/chat/gateway.py`, migration `20261106_0116`, chat record tests |
| Backend workload characterization | `backend/tests/benchmarks/control_plane.py` | Use disposable local PostgreSQL and save generated measurements outside the repository |
| Admin dashboard reads | `backend/relay/api/admin/dashboard.py`, `dashboard_cache.py`; `persistence/session/metrics.py`, `persistence/task/reporting/metrics.py` | dashboard/cache/token-metrics/request-latency tests; `docs/guides/backend-operations.md` |
| Session transitions | `backend/relay/sessions/controller.py` | `persistence/session/store.py`, session routes, linked task effects |
| Session continuity and handoff | `backend/relay/sessions/bridge.py`, `conversation.py`, `handoff.py` | core prompt tests and handoff tests |
| Session and Task storage contracts | `backend/relay/persistence/session/protocol.py`, `persistence/task/protocol.py` | Other store contracts remain in `persistence/protocols.py` |
| Task lists and dashboards | `backend/relay/persistence/task/reads.py`, `task/reporting/` | `persistence/task/visibility.py` filters deleted Tasks and orphaned Project references before pagination and aggregation |
| Project directory and roster queries | `backend/relay/persistence/project/reads.py` | `persistence/project/store.py` writes Project snapshots and roster rows |
| Task transitions and persistence | `backend/relay/persistence/task/store.py` | `api/tasks/`, `tasks/dispatch.py`, backlog/routine UI |
| Automation discovery and delivery | `backend/relay/automations/service.py`, `matcher.py`; `persistence/automation/discovery.py`, `store.py` | migrations `20261106_0118`/`0119`, bounds/migration/matcher tests; `docs/guides/automations.md` |
| Manual and scheduled Task dispatch | `backend/relay/tasks/dispatch.py`, `tasks/scheduler.py` | `tasks/run_request.py` builds shared fields, `tasks/workspace.py` resolves the recorded Thread and workspace together |
| Routine scheduling | `backend/relay/tasks/scheduler.py` | task store claim queries and scheduler tests |
| Project Workflows and Task assignment | `backend/relay/persistence/workflow/`, `api/projects/workflows.py`, `workflow_runs.py`, `projects/workflow.py` | `core/workflows.py`, Team adapters/defaults, Task scheduler and registry admission, migration `0129`, Project Workflows and Team library UI; `docs/guides/team-workflows.md`, ADR-025 |
| Custom Workflow execution | `backend/relay/collaboration/workflow/` for compilation, events, and results. `backend/relay/daemon_registry/workflow/` for staging, admission, recovery, and progression. | `tasks/workflow/dispatch.py`, `api/threads/workflow_decisions.py`, Workflow API and daemon tests |
| Logical Agent, Placement and Team rules | `backend/relay/agents/snapshots.py`, `agents/placement_rules.py`, `teams/snapshots.py` | `persistence/agent/`, `persistence/team/` and the policy module checks in `tests/unit/test_layering.py` |
| Agent routing and placement | `backend/relay/agents/routing.py` | agent routes, placement store, daemon registry scheduling |
| Daemon admission and dispatch | `backend/relay/daemon_registry/node_backend.py` | `registry.py` and its mixins (`admission.py`, `delivery.py`, `progression.py`, …), `scheduling.py`, daemon protocol tests |
| Run command construction and recovery | `backend/relay/daemon_registry/dispatch/preparation.py` builds commands, `dispatch/delivery.py` publishes them | `runs/reaper.py` drives recovery, `runs/delivery_recovery.py` handles staged and linked commands, `persistence/daemon/run_request_reads.py` reads persisted state |
| Daemon command delivery and heartbeat | `backend/relay/daemon_registry/dispatch/commands.py`, `leases.py` | `persistence/daemon/commands.py` stages and publishes commands, `command_leases.py` claims and renews them, and `command_outcomes.py` records outcomes |
| Daemon command execution | `packages/relay-daemon/src/run-supervisor.ts`, `run-execution.ts` | `index.ts` wiring/recovery, `backend-transport.ts`, `background-task.ts`, `guest-pool.ts`, daemon tests |
| Local agent execution and configuration | `packages/relay-daemon/src/local-runtime.ts`, `runtime-profile.ts` | `process-supervisor.ts`, `agent-inventory.ts`, installer/doctor tests |
| CLI argv and prompt construction | `packages/relay-core/src/commands.ts`, `prompts.ts` | renderers, handoff tests, daemon execution |
| Shared TypeScript domain contracts | `packages/relay-core/src/` | Python response shapes and `web/src/types.ts` |
| Web transport boundary | `web/src/api.ts` | backend route and `web/src/types.ts` |
| Web server-state cache | `web/src/hooks/useRelayData.ts`, `web/src/hooks/mutations/` | session SSE/detail hooks and cache merge helpers |
| Web session streaming | `web/src/hooks/useSessionEvents.ts` | `lib/sessionEvents.ts`, `sessionEventMerge.ts`, `sessionPollMerge.ts` |
| Issues, project boards, and routines | `web/src/components/IssuesPage.tsx`, `BacklogPage.tsx`, `RoutinesPage.tsx` | `lib/issueQueues.ts`, `backlog.ts`, `routine.ts`, task API contract |
| Managed computers | `backend/relay/persistence/daemon/managed_nodes.py`, `backend/relay/core/managed_node_policy.py` | managed-node routes and `packages/relay-supervisor/` |
| Database schema | table declarations under `backend/relay/persistence/` | `backend/migrations/versions/`, schema-drift tests |

Compatibility imports are not the place for new implementation. Put new
Python behavior in the nested packages above and keep a compatibility shim only
when an existing import still requires one.

## Request Lifecycles

### Browser read

```text
web hook -> web/src/api.ts -> FastAPI route -> actor/access helper
         -> persistence query/projection -> JSON cache -> component
```

For a list-latency change, inspect all of the following before editing:

- response completeness, pagination, and summary/detail contracts;
- database filtering, ordering, indexes, and transferred columns;
- frontend query keys, polling interval, and cache merge behavior;
- mutations that change a second aggregate, such as a session updating a task.

The browser task board opts into `GET /tasks?view=summary`; the unqualified
public `GET /tasks` contract still returns complete task records. The global
Issues page owns its paged query and carries the active filters, sort and
positions. It gets full-collection counts with the visible rows. Open Task
records request the snapshot projection, and Activity has its own reader.

### Session stream

```text
useSessionEvents -> GET /threads/{id}/events -> authorization header read
                 -> incremental event pages -> SSE batch/message
                 -> applySessionEventUnchecked -> per-Thread detail cache
```

The thread directory does not implicitly open a remembered thread. Only an
explicit thread URL hydrates detail or starts its SSE tail. `useSessionDetail`
reuses hydrated QueryClient entries and a bounded, account-scoped
`sessionStorage` cache (`lib/sessionDetailCache.ts`) across reloads in the same
tab. Persistence coalesces in a later task, keeps at most 200 recent events at
a turn boundary, and rejects an oversized turn before serialization. Stale
details still reconcile through the existing fallback intervals.
Once auth confirms the Account, a cold Thread link starts its initial snapshot
alongside the signed-in bundle using that Account's QueryClient. The initial
snapshot precedes the SSE subscription, and detail hydration and SSE recovery
share `lib/sessionSnapshotRequest.ts` for in-flight HTTP deduplication and
event-prefix revalidation. The browser requests a compact recent window
held separately from the session advanced by SSE. Earlier windows load as the
reader scrolls near the oldest visible messages or uses the load button. They
live under `thread-history` and combine with the selected `thread-detail` only
for transcript projection; they never enter the directory or the streamed event
array. Inactive detail/history entries expire after two minutes. Directory
records keep only summary fields, and pure output deltas do not invalidate the
directory. Older pages prepend without replaying their events into current
state. Returning to the
latest output restores the small mounted window while keeping those pages in
the cache. After a failure the button can retry the same page. The thread list
retains its parsed head page on `304`, including the cursor used to fetch older pages.
Transcript file chips use metadata and can reuse a body already in the cache.
Opening a file in the viewer starts its body request.

All signed-in surfaces use `lib/personalQueryCache.ts`, installed on each
Account's own QueryClient by `PersonalSpaceProvider`. The policy applies to
Task/Automation details, Project/Task file browsers, Skills and their files,
Agent/Team activity, tags, Connections, notifications/preferences, and Admin
queries (dashboard date ranges, agents, computers, settings, channels, waitlist).
Freshness follows each resource's update cadence (2–60 seconds, five minutes
for Connection provider metadata); inactive results stay cached for at most
ten minutes after their last observer leaves. Explicit query settings still
win: approvals keep their immediate revalidation and immutable artifacts keep
their existing lifetime. Mutations must update or invalidate affected keys.
Computer selectors share `NODES_QUERY_KEY` with the shell, and Channels shares
`CONTROL_PANEL_NODES_KEY` with Admin. Never add a second key for these same
response shapes merely because the consumer is a different page.

Collection queries use freshness windows matched to their poll budgets and
retain thread paging cursors with the cached rows. Idle Thread and Task lists
reconcile every 30 seconds. On unrelated pages, session and computer reads
back off to 60 seconds. Returning reconciles stale caches without forcing fresh
ones to reload. The shell gets the Home badge and Thread activity from the
Thread collection. Task and Automation lists select a Task summary scope.
An open Thread reads its own Task context and the linked Task's lifecycle
events. Home limits Task candidates per group in SQL and reads the fields its
panels need. Intake and Project totals cover the full collection. The Project
Dashboard gets counts and five attention rows. Project-scoped Task surfaces
share a query and ETag per Project and scope.
The Project directory, Workspace, Members, and Settings use the Thread
projection. The global Project list defers context and context suggestions
to the selected Project detail. A Project Tasks deep link starts its directory
entry and first board query from the URL alongside the Project index. The
board reuses the same query key, including URL filters and the saved layout.
Project file browsers share cached listings
and previews and offer manual retry on a 503. A Task's
Workflow timeline batches linked Threads' Workflow projections on entry and
refreshes only individual live or invalidated Threads. The Admin
Dashboard fetches a cached Agent count and gets ranked User names with
session metrics. Users loads 25 records and the Computers for those rows
in a single query. Waitlist bands share one paged query, and Channels
fetches its routing roster when the Agent
picker opens. Agent and Team Activities use a compact workspace projection and
allow the browser to revalidate it by ETag. They poll every 15 seconds when
idle and every 3 seconds for active runs and running or queued Tasks.
The notification bell polls only the unread count while closed. The inbox
shares its count with the bell cache. The inbox revalidates its in-memory
copy, including with the panel closed when desktop notifications are allowed.
Personal Computer inventory scopes runtime, run, queue and managed metadata
reads to the caller's Computers and includes a compact connection reading.
The signed-in browser discovers existing Computers through its session. The
admin fleet view includes owner labels and revalidates in memory. Managed
Computer history loads a recent page and fetches older records on request.
Skill detail loads the latest ten revisions and fetches older ones on request.
Task Activity polls its newest page while live and caches older pages until
invalidated.
`AuthenticatedApp` owns the Agent and Team roster polling timers,
while page observers reuse those queries. The Agent roster also carries
default-agent offers, so the shell shares one request and refreshes it after
an offer is answered. Empty,
settled message queues poll every 30 seconds. Empty queues during a run poll
every five seconds, and pending messages poll every second. Queue writes use the
acknowledged response to update the cache. Manual refresh refetches active readers only,
so cache metadata and unmounted detail queries do not become network work.

Mutation observers belong to individual actions under `web/src/hooks/mutations/`.
Their domain cache helpers are plain functions; callers must not initialize
unrelated mutations. Shared CSS lives in `styles/app.css`; feature paint loads
with its owner through `styles/features/`. Shared Drawer defaults remain in
`app.css`, before mobile overlays; form-specific paint belongs to its owner.
The explicitly later `relay-overrides` layer keeps native touch and responsive rules
authoritative across route-loading order.

Never replace a cache entry with an older snapshot after SSE has advanced it.
Use the merge helpers under `web/src/lib/sessionPollMerge.ts` and keep event
application monotonic and idempotent.

### Agent run

```text
agent route -> agent routing -> ServerDaemonNodeBackend
            -> durable run request/command -> daemon poll
            -> relay-core command and renderer -> daemon events
            -> registry finalization -> session/task event append -> SSE
```

Any apparent shortcut that executes an agent from the backend violates the
control-plane boundary.

### Relay MCP call

```text
runtime stdio -> Node bridge -> POST /api/v1/mcp -> Python SDK/catalog
             -> bearer/resource scope -> Task/Automation management or Project reads
             -> Project Bot writes or owner-reviewed proposal staging
managed run: runtime transport -> daemon-held command token -> same endpoint
```

Python owns the catalog and application dispatch. The Node bridge only forwards
protocol messages. `api/projects/mcp.py` retains token and compatibility JSON
routes; it is not the MCP protocol implementation. Service Connections use a
separate `/connection-tools` endpoint and work Grants. Check
`test_relay_mcp_api.py`, `test_relay_mcp_protocol.py` and
`test_relay_mcp_transport.py` under `backend/tests/api/`, plus the daemon's
`relay-mcp*.test.ts` tests, when changing this boundary.

## Change-Surface Checklist

| If you change... | Also inspect... |
| --- | --- |
| A REST response shape | `web/src/api.ts`, `web/src/types.ts`, relay-core types, API contract tests |
| A session event | Python materialization, TypeScript materialization, SSE application, import/export |
| A task event | task materialization, scheduler/dispatch queries, backlog and routine views |
| A database column or index | table metadata, next Alembic migration, schema-drift tests, downgrade |
| A query ordering or limit | completeness/pagination, stable tie-breaker, supporting index, adversarial test |
| A TanStack Query mutation | every aggregate changed server-side, optimistic rollback, SSE race safety |
| An agent name or executor | validation, routing, command, prompt, renderer, UI labels, tests |
| Daemon delivery semantics | leases, retries, idempotency, cancellation, shutdown, daemon/backend tests |
| Relay MCP tools or scopes | Python catalog and operations, compatibility JSON routes, reader/manager grants, token renewal/revocation, standalone and managed transport tests |
| Workspace paths | traversal protection, thread isolation, local/cloud parity, workspace tests |
| A public browser route | app router, History API state, canonical API prefix, ADR-012 |

## How to Navigate Efficiently

Use CodeGraph first for symbol structure when it is available:

1. `codegraph_context` for the concern or behavior.
2. `codegraph_explore` for the small related symbol set.
3. `codegraph_callers`, `codegraph_callees`, or `codegraph_impact` before a
   cross-cutting change.

Use `rg` for route strings, event names, error messages, configuration keys,
comments, and tests. Once a concrete file is known, read the narrow surrounding
range rather than scanning the entire repository.

Useful literal searches:

```bash
rg -n 'relay_event\(|relay_task_event\(' backend/relay backend/tests
rg -n '@router\.(get|post|put|patch|delete)' backend/relay/api
rg -n 'queryKey|invalidateQueries|setQueryData' web/src
rg -n 'RELAY_[A-Z0-9_]+' backend packages web docs
```

Do not search generated `dist/`, `.next/`, `node_modules/`, `.relay/`, or
`web/out/` unless the task specifically concerns an artifact produced there.

## Verification by Surface

Run the narrowest relevant test first, then the complete suites before handoff.

```bash
# Python backend
UV_CACHE_DIR=.uv-cache uv run --project backend --extra dev pytest backend/tests/path/to/test.py -q

# Compile TypeScript tests and run selected built tests
npx tsc -p packages/tsconfig.json
node --test dist/web/tests/status.test.js

# Production web type/build check
npm run build -w web

# Full repository suites
npm run test:py
npm run test:ts

# Database migration
make backend-migrate

# Repository hygiene
git diff --check
```

For large PostgreSQL indexes, use Alembic concurrent index operations inside
an autocommit block and call out the transaction boundary in deployment notes.

Use the owning test area:

- `backend/tests/api/` for HTTP authorization and response behavior;
- `backend/tests/unit/` for stores, controllers, migrations, and schedulers;
- `packages/*/tests/` for protocol, daemon, supervisor, and chat behavior;
- `web/tests/` for cache merges, domain utilities, rendering contracts, and
  source-level UI invariants;
- `backend/tests/unit/test_schema_drift.py` for migrated PostgreSQL schema
  versus SQLAlchemy metadata.

## Documentation Authority

- `AGENTS.md`: operational rules, invariants, commands, and tool guidance.
- `docs/CODEX-NAVIGATION-GUIDE.md`: current implementation ownership and
  change-surface navigation.
- `docs/api.md`: public HTTP and browser URL contract.
- `docs/local-development.md`: developer environment and service startup.
- `docs/adr/`: accepted durable decisions.
- `docs/system-architecture.md`: current architecture and approved design
  requirements. Verify implementation details against code.
- `docs/guides/`: current operational and feature contracts.
- `docs/proposals/`: unfinished designs; each status distinguishes shipped
  foundations from remaining work.

When documentation and executable code disagree, treat tests and current code
as implementation evidence, then update stale documentation in the same change.

## PR Diff Packet

Before review, provide a compact packet that lets another agent reconstruct the
change without rediscovering the repository:

```markdown
## Intent
- User-visible problem and expected behavior.

## Ownership / surfaces
- Primary modules changed.
- API, database, daemon, and frontend consumers affected.

## Invariants checked
- Control plane did not execute agents.
- Event logs remain authoritative.
- Authorization and user scoping are unchanged or explicitly tested.
- Summary/list optimization preserves completeness and detail access.

## Data and migration
- Schema/index changes and Alembic revision.
- Backfill, locking, downgrade, and deployment-order notes.

## Cache and concurrency
- Query keys invalidated or updated.
- SSE/poll/mutation race behavior.
- Idempotency, lease, or retry behavior where applicable.

## Verification
- Focused tests with exact commands and results.
- Full Python and TypeScript results.
- Build/typecheck and `git diff --check` result.

## Residual risk
- Untested environment dependencies, scale assumptions, or rollout metrics.
```

Keep the packet evidence-based. Do not claim a latency, throughput, or memory
improvement without a measurement or a concrete reduction in bounded work,
transferred data, or round trips.
