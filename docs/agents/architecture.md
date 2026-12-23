# Architecture and cross-module changes

Relay is a local-first orchestration system split into a backend (control
plane) and daemons (execution plane). The backend owns sessions, tasks, and
the daemon registry and never executes agents; each daemon registers with the
backend, owns its sandbox (BoxLite VM or none), and runs the Codex, Claude Code,
Pi, OpenCode, Google Antigravity, and Grok Build CLIs. The backend stack is
Python/FastAPI. The daemon, web client, and shared agent runtime remain TypeScript during the
migration.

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

## Documentation Authority

- `AGENTS.md` and the guides under `docs/agents/` define rules and map implementation ownership.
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
