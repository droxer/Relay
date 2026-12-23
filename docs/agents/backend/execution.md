# Run dispatch and recovery

| Concern | Start here | Check alongside it |
| --- | --- | --- |
| Custom Workflow execution | `backend/relay/collaboration/workflow/` for compilation, events, and results. `backend/relay/daemon_registry/workflow/` for staging, admission, recovery, and progression. | `tasks/workflow/dispatch.py`, `api/threads/workflow_decisions.py`, Workflow API and daemon tests |
| Daemon admission and dispatch | `backend/relay/daemon_registry/node_backend.py` | `registry.py` and its mixins (`admission.py`, `delivery.py`, `progression.py`, …), `scheduling.py`, daemon protocol tests |
| Run command construction and recovery | `backend/relay/daemon_registry/dispatch/preparation.py` builds commands, `dispatch/delivery.py` publishes them | `runs/reaper.py` drives recovery, `runs/delivery_recovery.py` handles staged and linked commands, `persistence/daemon/run_request_reads.py` reads persisted state |

### Agent run

```text
agent route -> agent routing -> ServerDaemonNodeBackend
            -> durable run request/command -> daemon poll
            -> relay-core command and renderer -> daemon events
            -> registry finalization -> session/task event append -> SSE
```

Any apparent shortcut that executes an agent from the backend violates the
control-plane boundary.

- **A delivered execution reservation releases only on daemon exit evidence or a recorded human assertion.** The assertion paths are the reconcile endpoint (`POST /threads/{id}/execution/reconcile`) and thread deletion itself once the execution requires recovery (`canReportGone`); both append `session.execution_reconciled` with the actor, so the log never reads as observed exit. A dead computer's run becomes reportable (`execution_lost`, `execution_interrupted`, or a stop past its grace) but never self-releases. Every overdue deletion must have a way out — a person's action or automatic progress; `backend/tests/unit/test_execution_escape.py` sweeps the execution-status inputs to enforce it, so extend its axes with any new phase, status, or recovery reason.

- `backend/relay/daemon_registry/` — `DaemonNodeRegistry` (`registry.py`)
  is assembled from one mixin per concern, grouped by subpackage:
  `nodes/` (`registration.py`, `liveness.py`, `admin.py`), `dispatch/`
  (`commands.py` queues and polls commands, `leases.py` handles heartbeats
  and renewals, `admission.py`, `follow_up.py`, and `delivery.py` with its
  pure `run_state.py`/`run_start.py`), and `runs/` (`progression.py` with its pure
  `finalization.py`, `transitions.py`, `failure.py`, `completion.py`,
  `events.py`, `delivery_events.py`, `permissions.py`, `reaper.py`,
  plus `artifacts.py` and `run_cursor.py`).
  `state.py` declares their shared state, `config.py` the tunables (read
  as `config.NAME` so tests can patch them), `records.py` the pure record
  helpers, `scheduling.py` run capacity, `credentials.py` token checks,
  `locks.py` the two lock levels (global before node; taking the global
  lock under a node lock raises `LockOrderError`). `node_backend.py`
  (`ServerDaemonNodeBackend`, run dispatch) sits above the registry and is
  assembled from the `intake/` mixins (`idempotency.py`, `validation.py`,
  `ownership.py`, `intent.py`), which share its layer.
- `backend/relay/collaboration/` — `service.py` (`CollaborationConductor`:
  turns a message, recovery, or legacy run into one round manifest),
  `manifest.py` (pure manifest/work-graph compilation), `styles.py` (team
  styles and slot filling), and the pure round policy in `work.py`
  (work-report acceptance, findings repair, consultations, lead plans) and
  `policy.py` (`next_work_transition`, runtime-failure repair, the repair
  budgets). The daemon registry applies these transitions; it should not
  decide them.

- Completed-run agent log tail cap: `RELAY_AGENT_RESULT_LOG_LIMIT` (default
  `262144` chars) — the fallback transcript keeps the head of long output.
