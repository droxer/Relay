# Storage and migrations

| Concern | Start here | Check alongside it |
| --- | --- | --- |
| Session and Task storage contracts | `backend/relay/persistence/session/protocol.py`, `persistence/task/protocol.py` | Other store contracts remain in `persistence/protocols.py` |
| Database schema | table declarations under `backend/relay/persistence/` | `backend/migrations/versions/`, schema-drift tests |

- **Event log is authoritative.** All session/task state changes go through the Python `SessionStore.append_event` / `TaskStore.append_event`. Database snapshots and materialized fields are derived. Never mutate snapshot fields directly outside the store's replay.
- **Immutability.** Session/task mutations return new objects (`mergeAgentState`, spread updates). Existing pattern; preserve it.

- **Streamed output never rewrites the session snapshot.** Event types with no reducer that arrive at stream rate (`agent.output`, `agent.output.batch`, `agent.collaboration`) are listed in `SNAPSHOT_NEUTRAL_SESSION_EVENTS` (`backend/relay/persistence/session/reducer.py`); the database store appends them with a bare version bump. Never give one of them a reducer — move it out of the set first. Likewise keep `daemon_nodes.updated_at`/`last_seen_at` and `sessions.version` out of every index so those writes stay HOT, and add an index to a hot table (`tasks`, `sessions`, `daemon_nodes`) only for a query that reads it. Table sizes and inline blob bytes: `uv run --project backend relay storage-report`.

- `backend/relay/persistence/` — event-sourced stores, one subpackage per
  aggregate, each with its store in `store.py`: `session/`, `task/`,
  `daemon/` (plus `managed_nodes.py`), `agent/` (plus `placements.py`),
  `team/`, `project/`, `skill/` (plus `objects.py`), `automation/`,
  `notification/`, `org/` (`settings.py`, `admin_tokens.py`), `account/`
  (`profile_images.py`, `waitlist.py`), and `blob/`. The package root keeps
  only what every store shares: `engine.py` (engines, `store_transaction`,
  `after_store_commit`), `events.py` (event constructors), `db_time.py`,
  `sql.py`/`schema.py`/`tables/`,
  `listeners.py`, `resource_lock.py`, and the store Protocols in
  `protocols.py`. Only code that reads or writes storage belongs here: a
  pure rule a store applies lives in its domain package as a layering-test
  policy module (`tasks/flow.py`, `tasks/claims.py`, `tasks/execution.py`,
  `skills/rules.py`, `chat/rules.py`) or in `core/` (`daemon_records.py`, `validation.py`,
  `token_usage.py`, `workspace_artifacts.py`), and operator tooling — backups, the storage
  report, blob and handle backfills — lives in `backend/relay/ops/`, which
  only the CLI and migrations import. Reducers live with their aggregate
  (`session/reducer.py`, `task/reducer.py`). The three largest database
  stores are assembled from one mixin per concern in their package —
  `daemon/` (nodes, command queue, leases, outcomes, run requests, workspace responses,
  maintenance, plus `rows.py`/`rules.py`), `session/` (lifecycle, events,
  deletion, artifacts, attachments, reads, metrics), `task/` (writes, dispatch,
  routines, links, reads, plus `events.py`/`rules.py`) — each with a `state.py` declaring
  the shared engine and tables. Import from the defining module; there is
  no re-export facade. Every
  aggregate (accounts, sessions, tasks, daemon nodes, agents, teams,
  placements, chat integrations) is database-only; tests build them on
  sqlite through `backend/tests/store_fixtures.py`. Retired file-backed
  stores are no longer imported at startup or through the CLI.
  `listeners.py` is the one change-hint plumbing every store fires after a
  commit. Every table is declared once in `persistence/tables/`
  (importing only SQLAlchemy, `sql.py`, and `core`), and `schema.py`
  aggregates them, so no store imports another to build the schema.
  Reducers never mutate nested collections of the snapshot they are given
  (`tests/unit/test_reducer_isolation.py`).

- `backend/relay/migrations_runtime/startup.py` — idempotent record repairs
  run at boot (`RELAY_STARTUP_REPAIRS=0` skips them); schema changes belong
  in Alembic. `abandoned_sessions.py` settles a thread an older flow opened
  and never dispatched (still `running`, no agent run, no run reservation,
  idle a week — `sessions/abandoned.py`) with a `session.status` cancel
  whose `reason` is `never_dispatched`. A session is born `running`, so
  clients judge a live run by the derived `execution` phase, never
  `status` alone.
- Database migrations live under `backend/migrations/` (Alembic); run with
  `make backend-migrate`.

## Data Layout

Accounts, users, departments, login sessions, session/task events,
snapshots, artifacts, links, token usage, the daemon registry (nodes, commands,
runs, run requests), agents, teams, placements, and chat integrations live in
the configured database.

Retired file-backed state under `.relay/` is no longer read or imported.
Installations must migrate that state with an earlier release before upgrading.
`RELAY_STORAGE`, `RELAY_AUTH_STORE`, `RELAY_DAEMON_STORE`, and
`RELAY_CHAT_STORE` are retired and only log a warning when set.

For large PostgreSQL indexes, use Alembic concurrent index operations inside
an autocommit block and call out the transaction boundary in deployment notes.
