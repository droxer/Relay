# Python control plane

| Concern | Start here | Check alongside it |
| --- | --- | --- |
| FastAPI construction, middleware, lifespan | `backend/relay/app.py`, `backend/relay/bootstrap/` | `backend/relay/core/settings.py`, `backend/relay/api/deps.py`, API tests |
| Public URL and response contract | `backend/relay/api/contract.py`, domain route in `backend/relay/api/` | `docs/api.md`, `web/src/api.ts`, `packages/relay-core/src/api-url.ts` |
| Backend workload characterization | `backend/tests/benchmarks/control_plane.py` | Use disposable local PostgreSQL and save generated measurements outside the repository |
| Admin dashboard reads | `backend/relay/api/admin/dashboard.py`, `dashboard_cache.py`; `persistence/session/metrics.py`, `persistence/task/reporting/metrics.py` | dashboard/cache/token-metrics/request-latency tests; `docs/guides/backend-operations.md` |

- **Backend imports point down one layer stack.** core → persistence → security/chat → sessions → daemon_registry → application (the domain packages — accounts, agents, teams, projects, tasks, skills, computer, execution, realtime, workers — plus collaboration, automations, notifications, and the registry's `node_backend` with its `intake/`) → `tasks.scheduler` → api → app/bootstrap/cli. `backend/tests/unit/test_layering.py` enforces it: no import cycles, no upward import, relay imports at module level only, and the package `__init__`s listed in its `EMPTY_PACKAGES` re-export nothing. Pure rules every layer shares (collaboration policy/work/manifest, the automation model, notification rules, task-workspace and issue-triage rules) are listed in its `POLICY_MODULES` and may import only `core` and each other; put a new shared rule there rather than importing upward. `backend/tests/api/test_route_auth.py` walks the route table: every route not on its public allowlist must refuse an anonymous caller, and every `/admin` route a signed-in non-admin.
- **Backend modules and packages stay small.** A module stays at or under 800 lines and a package's own modules under 5,000 lines (`backend/tests/unit/test_module_size.py`). Split a growing module by concern rather than extending it — the daemon, session, and task stores (one mixin per concern) and the domain packages are the pattern — and never add a catch-all module (`common`, `utils`, `services`, a re-export facade). The test's allowlists are ceilings for code already over budget: they may only shrink, and an entry that falls under budget must be removed.
- **The backend never executes agents.** All agent execution flows through daemon commands (`ServerDaemonNodeBackend.run` → registry queue → daemon poll). Do not reintroduce in-process execution paths into the Python backend. The background `TaskScheduler` (`backend/relay/tasks/scheduler.py`) only promotes due routines and dispatches already-assigned tasks through the same daemon path; disable it with `RELAY_TASK_SCHEDULER_ENABLED=0` when needed.
- **Never mock or seed data in the server.** It reads the configured database and real operational state under `.relay/`.

- **root `backend/`** — Python control plane. Pure backend: it queues work for
  daemons and never runs agent CLIs or BoxLite itself.
  - `backend/relay/app.py` — `create_app`: the FastAPI HTTP/SSE backend
    (canonical JSON API under `/api/v1`, persisted media under
    `/profile-images/`, and the exported web UI at `/`). HTTP middleware,
    CORS and the JSON 500 handler live in `bootstrap/http.py`.
  - `backend/relay/bootstrap/control_plane.py` — `build_control_plane` builds
    the shared context and owns startup and shutdown for both `create_app`
    and the standalone worker. `bootstrap/stores.py` constructs the stores
    from one database URL. `bootstrap/runtime.py` builds the scheduler and
    declares the periodic checks in `BackgroundServices.jobs`. Embedded
    startup and `background.py` (Procrastinate registration and stalled-job
    recovery) use the same names. Synchronous checks implement `tick` on
    `workers/periodic.py`’s `ThreadedWorker` and keep their domain logic in
    their owning packages.
  - `backend/relay/core/settings.py` — every environment-backed setting, read
    once and validated together (`AppSettings` → `app.state.settings`,
    `RegistrySettings`, `StreamSettings`); a bad value fails startup with one
    `SettingsError` naming each variable. Feature configs that already
    validate at startup (mail, blob storage, waitlist, password reset, the DB
    pool) keep their own `*_from_env`.
  - `backend/relay/api/` — HTTP routes in one subpackage per domain, each
    module one concern with its own `router`: `threads/` (reads, lifecycle,
    decisions, messages, the SSE `events` stream, artifacts), `tasks/`
    (records, runs, history, workspace files, automations; `payloads.py`
    shapes their requests and answers), `projects/` (`projects.py`,
    `access.py`, `links.py`), `agents/` (agents, teams, skills),
    `computers/` (user nodes, enrollment, the daemon wire, admin and managed
    nodes, sandboxes, device authorizations, the installer, node workspaces,
    plus `daemon_events.py` — the daemon event wire parser —
    `workspace_transport.py`, and `node_install.py`), `accounts/` (auth,
    password reset, waitlist, admin users, profile images, notifications),
    `admin/` (org settings, dashboard), `chat/` (integrations, gateway), and
    `web/` (`routes.py`, `ui.py`). `backend/relay/bootstrap/routes.py` lists
    versioned routers in `API_ROUTERS`. A route registered earlier wins a
    path two could match, and the web catch-all is registered last. Shared
    plumbing stays at the root: `actors.py` (who is calling: session,
    chat-service, and node-token actors; record access), `bodies.py` (bounded
    JSON body, field coercion), `schemas.py`, `conditional_get.py`,
    `contract.py` (route groups; every `/admin` route sits behind a
    router-level `require_admin`), and `deps.py` (`AppContext`, published by
    `create_app` as `app.state.context`; no other `api` module reads
    `app.state` — `tests/unit/test_api_state_access.py`). The caller's shape
    is the `Actor` TypedDict in `security/actor.py`.
  - `backend/relay/core/` — ids, models, timestamps, the daemon capability
    vocabulary (`daemon_capabilities.py`), user preferences, org policy
    defaults, workspace layout constants, environment loading, logging.

- Domain packages (application layer), one per aggregate, each with an
  empty `__init__` and short module names:
  `accounts/` (`password_reset`, `user_lifecycle`, `waitlist`),
  `agents/` (`binding`, `creation`, `location`, `routing`),
  `teams/` (`computer`, `dispatch`, `membership`),
  `projects/` (`access`, `catalog`, `context`, `deletion`, `runtime`,
  `setup`, `setup_result`),
  `tasks/` (`assignment`, `creation`, `deletion`, `dispatch`, `placement`,
  `requests`, `rounds`, `start`, `update`, `workspace`, `issue_triage`, …),
  `skills/` (`assignments`, `bundle`, `grants`, `git_import`),
  `tags/` (`catalog` — the personal tag catalog; pure rules in
  `core/tag_operations.py`, rows in `persistence/task/tags.py`),
  `computer/` (`limits`, `names`, `node_agents`, `workspace_query`, beside
  the installer assets), `execution/` (`lifecycle`, `session_deletion`),
  and `realtime/` (`event_notifier`). There is no generic `services`
  package; put a new use case in the package of the aggregate it changes.

Compatibility imports are not the place for new implementation. Put new
Python behavior in the owning domain packages and keep a compatibility shim only
when an existing import still requires one.
