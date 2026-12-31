# Tasks, dependencies and issue imports

| Concern | Start here | Check alongside it |
| --- | --- | --- |
| Task lists and dashboards | `backend/relay/persistence/task/reads.py`, `task/reporting/` | `persistence/task/visibility.py` filters deleted Tasks and orphaned Project references before pagination and aggregation |
| Task transitions and persistence | `backend/relay/persistence/task/store.py` | `api/tasks/`, `tasks/dispatch.py`, backlog/routine UI |
| Manual and scheduled Task dispatch | `backend/relay/tasks/dispatch.py`, `tasks/scheduler.py` | `tasks/run_request.py` builds shared fields, `tasks/workspace.py` resolves the recorded Thread and workspace together |

- **Preserve the delivery requirements.** Personal pickup must recheck the execution target and Project membership under the Task write scope. Never pick up an Automation definition, Team or Workflow. Applied proposals record `reviewedWorkflowVersion` on the assignment. Compare it with the snapshot being compiled in `backend/relay/tasks/workflow/dispatch.py` for manual and scheduled starts. An explicit `requiredArtifactPaths` list requires human acceptance against the current review. See [ADR-035](../../adr/035-task-delivery-requirements.md).
- **A task's prerequisites order its project; waiting is derived.** A task may name tasks in its own project that must be `done` first (`task.prerequisites_set`, `PUT /tasks/{id}/prerequisites`); the store validates the set under its write lock with the pure rules in `backend/relay/tasks/prerequisites.py` (same project, no automations, at most ten, acyclic — serialized per project on Postgres) and keeps the `task_prerequisites` edge table the dispatch query reads. `waitingOn` (and a single read's `unblocks`) is derived on read, never a status: a waiting task stays `assigned`, `list_dispatchable_tasks` skips it, and a manual start answers 409 `task_prerequisites_open`; a deleted prerequisite counts as satisfied. Planning is a propose/apply run, not an actor: a setup draft's `mode: "plan"` asks the project's lead for ordered tasks (`key`, `after`, `afterTaskIds`), and `POST /projects/{id}/setup/tasks` creates the kept ones, sets their prerequisites, and only then queues them, recording `appliedTasks` so a retry never duplicates a task. See ADR-024; the web mirror is `web/src/lib/taskPrerequisites.ts`.
- **A task's number is per scope and never reused.** A project counts its tasks, a user counts their other tasks, and separately their automations (`task_number_scope` in `backend/relay/persistence/task/numbering.py` is the one seam). The number rides on `task.created`, or on `task.project_set` when an intake task joins a project and takes that project's next number; each scope draws from `task_number_counters`, so a moved or deleted task's number stays spent. The web renders it through `taskRef` (`web/src/lib/taskRef.ts`) — `#12` for a task, `AUTO-3` for an automation — never the raw id, and lists make it a link via `TaskRefLink`.

- **GitHub imports use explicit, owner-scoped access.** `tasks/github/issues.py` reads only fixed `api.github.com` URLs without redirects. Anonymous reads require `private: false` and `visibility: public`; a selected `connectionId` uses the signed-in owner’s GitHub Connection after checking provider and availability. Raw request tokens are rejected and credentials stay on the backend. Imports use `create_task`, keep `externalSource`, skip existing destination references under a database lock, and do not grant created Tasks ongoing GitHub access. The legacy Account GitHub App flow remains disabled; authenticated disconnect still permits credential cleanup. See `docs/guides/github-connection.md`.

- `backend/relay/tasks/scheduler.py` — background scheduler that promotes
  due routines and dispatches assigned tasks to ready daemon nodes; one
  malformed task is logged and skipped, never stalls the queue. It sits one
  layer above the rest of `tasks/`, which never imports it.

- Backend task scheduler env: `RELAY_TASK_SCHEDULER_ENABLED` (default on; `0`
  disables it), `RELAY_TASK_SCHEDULER_INTERVAL_SECONDS` (default `10`),
  `RELAY_TASK_SCHEDULER_MAX_DISPATCHES` (default `5`), and
  `RELAY_TASK_SCHEDULER_TIMEZONE` (IANA name for routine due dates; defaults to
  server-local). Failed dispatches block immediately. The owner retries them
  manually unless [Task recovery](../../adr/031-project-bot-task-recovery.md)
  permits a single retry of a rejected start. `RELAY_TASK_DISPATCH_MAX_FAILURES`
  is no longer used.
