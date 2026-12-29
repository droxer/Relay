# Background jobs

Relay uses Procrastinate 3.10.0 for a standalone Python control-plane worker.
It shares PostgreSQL with the API and needs no separate message broker.
The API continues to accept requests while the worker schedules background
checks. Daemon Nodes continue to execute every Agent Runtime.

## Start locally

Set these in `backend/.env` for both processes:

```dotenv
RELAY_BACKGROUND_MODE=external
RELAY_DATABASE_URL=postgresql+psycopg://relay:relay@localhost:5432/relay
```

Use your installation's actual database URL. `DATABASE_URL` is also accepted;
`RELAY_DATABASE_URL` takes precedence. The worker translates SQLAlchemy's
driver-qualified URL into psycopg connection parameters, preserving encoded
credentials, SSL settings, and connection options.

Apply Relay migrations first:

```bash
make backend-migrate
```

Then start each long-running process in its own terminal:

```bash
make backend
```

```bash
make backend-worker
```

`make backend-worker` initializes the queue schema if needed, then starts the
worker. You do not need a separate schema setup command. The equivalent
installed CLI sequence is `relay worker-schema` followed by `relay worker`.
The worker and API both use `build_control_plane` to initialize Relay's
stores and services. Only the API builds an HTTP app. Startup fails
if shared PostgreSQL storage is not configured. When invoking `relay worker`
directly, the queue schema must already be installed.
Use the same domain configuration, credentials, and data directory for both
processes. `--data-dir` is accepted by the worker.

`RELAY_BACKGROUND_MODE=embedded` remains the default for compatibility and
SQLite-backed tests. It runs the existing periodic loops inside the API and
does not use Procrastinate. In external mode the API starts no task-scheduler,
computer-notification, or execution-recovery loop. The worker owns fleet-wide run recovery in
external mode. Command polls and run admission remain scoped to their
Computers. The API still produces durable automation outbox events. Keep `RELAY_TASK_SCHEDULER_ENABLED=1` on both
processes when scheduling is desired; setting it to `0` disables scheduling
and task/session automation event production, regardless of background mode.

## Container deployment

The Railway deployment scripts run two services from `backend/Dockerfile`:
`relay-backend` runs `relay serve` and `relay-worker` runs `relay worker`.
Both use external background mode, the same PostgreSQL database, and R2 for
shared skill files. The worker references the backend's runtime variables and
has no HTTP healthcheck or public domain. Each service restarts independently.

The deploy profile applies Alembic migrations and `relay worker-schema` before
launching the container. This is the installed-CLI equivalent of preparing the
database and starting `make backend-worker`; the image does not need Make.
The scripts configure at least 35 seconds of Railway draining time. An
existing service is upgraded by `deploy/deploy.sh up`. The worker deploys after the API's migrations and health
check succeed, using the same commit. Migrate existing volume-only skill files
to R2 before splitting; see [Deployment setup](../../deploy/README.md).

For other container hosts the image still defaults to `relay serve-with-worker`,
which supervises both processes together and supports a local skill directory.
If either child exits unexpectedly, it stops its sibling and fails the container.
Termination is forwarded to both, with a 30-second shutdown limit.

## Scheduled work

| Job | Default interval | Responsibility |
| --- | --- | --- |
| `relay.scheduler` | 10 seconds | Existing automation tick and task dispatch, including project tasks |
| `relay.computer_notifications` | 15 seconds | Computer liveness/version transitions and notification pruning |
| `relay.execution_recovery` | 5 seconds | Existing execution evidence and pending-deletion recovery |
| `relay.decision_email` | 15 seconds | Send pending decision emails when a mailer and trusted web origin are configured |
| `relay.github_issue_sync` | 15 seconds | Import due GitHub Issues into Projects |
| `relay.automation_reports` | 5 seconds | Process Automation reports and Task updates when scheduling is enabled |
| `relay.connection_polls` | 15 seconds | Poll configured Connections for Automation events when scheduling is enabled |
| `relay.artifact_index` | 5 seconds | Publish generated artifact metadata and snapshot bytes |
| `relay.artifact_deletion` | 1 minute | Delete R2 snapshots after their database restore window |
| `relay.recover_stalled_jobs` | 1 minute | Release abandoned control-check jobs after worker heartbeat loss |
| `relay.prune_jobs` | 1 hour | Remove terminal control jobs older than 7 days |

`RELAY_TASK_SCHEDULER_INTERVAL_SECONDS` and
`RELAY_NOTIFICATION_WATCH_INTERVAL_SECONDS` retain their existing defaults.
In worker mode intervals must be whole seconds that divide a minute, hour,
or day: for example 5, 10, 15, 30, 60, 120, or 3600. Unsupported intervals fail
at worker construction rather than silently changing cadence. Embedded mode
continues to accept the existing arbitrary intervals.

User-defined automation schedules remain in Relay's automation store. They
are not duplicated as Procrastinate schedules. The periodic scheduler calls
the existing service, which owns due-date, timezone, admission, failure, and
dispatch semantics.

Each domain check has an execution lock across workers and a queueing lock
that permits only one pending check of that kind. Successful checks are
deleted; failed checks remain inspectable for 7 days. There are three
concurrent job slots, and synchronous store work runs off the event loop.
Graceful termination waits for outstanding store writes.

Periodic deferral deduplicates schedule slots across worker instances. Job
delivery is not an exactly-once guarantee: a worker that loses its heartbeat
can later resume. Domain transactions, dispatch claims, and notification
compare-and-set writes remain essential. A missed control check is recovered
by a later scan of durable state, rather than replaying every missed timer
tick. Existing automation policy decides whether a due occurrence is fired.

The stalled-job check only changes Relay's known `relay_control` checks,
including jobs left by a deployment that enabled an optional check. It marks
an abandoned check failed so the next scheduled check can run. It leaves
Agent executions and delivered execution reservations untouched. Recovery
itself has no execution lock, so a crashed recovery worker cannot prevent
the next scan.

## Schema ownership and operations

`relay worker-schema` installs the vendor schema only if the main queue table
does not exist. It is an initial-install command, not a schema repair or
upgrade tool. `make backend-worker` runs this check before launching the
worker, and stops if schema setup fails. The API and the direct `relay worker`
command never apply DDL. Queue tables, enums, functions, and
triggers are owned by Procrastinate, outside Relay's Alembic metadata, in the
configured PostgreSQL search path. Alembic autogeneration excludes reflected
`procrastinate_*` tables so it does not propose deleting them. Other unknown
tables continue to surface as drift. The database role needs DDL permissions
for the explicit install step.

The dependency is pinned to 3.10.0. Upgrading it requires reviewing and
applying the vendor's incremental SQL migrations before upgrading workers;
do not reapply the initial schema over an existing installation. Vendor SQL
is available under the installed `procrastinate/sql/migrations/` directory.

Procrastinate writes worker/job logs through Relay's standard logging setup
and maintains worker heartbeats in `procrastinate_workers`. The per-tick lines
of a periodic job — deferred, loaded, started, succeeded — render at `DEBUG`
so a busy worker does not drown the platform's log pipeline; worker start,
stop, and job failures keep their own level. Set `RELAY_LOG_LEVEL=DEBUG` when
you need a tick-by-tick trace. Useful read-only operator queries (using the
same search path) are:

```sql
SELECT id, last_heartbeat FROM procrastinate_workers;
SELECT queue_name, task_name, status, count(*)
FROM procrastinate_jobs
GROUP BY queue_name, task_name, status;
SELECT id, task_name, scheduled_at
FROM procrastinate_jobs
WHERE status = 'todo'
ORDER BY scheduled_at NULLS FIRST, id;
```

Supervise `relay worker` as a separate process and restart it on failure.
Begin with one worker. To return to embedded processing, stop the standalone
workers, change the API to `RELAY_BACKGROUND_MODE=embedded`, and restart it.
Keep the queue schema; it is not necessary to delete persisted state.

## Current scope

This integration moves existing periodic control-plane work onto
Procrastinate. Task-completion inbox notifications still commit with task
changes. Password-reset and waitlist emails still use their existing
request/background callbacks; durable email delivery is a subsequent change
that must preserve atomic enqueueing, uniform public responses, token
confidentiality, expiry, and delivery-status semantics.

## References

- [Procrastinate worker configuration](https://procrastinate.readthedocs.io/en/stable/howto/basics/worker.html)
- [Periodic jobs and dynamic schedules](https://procrastinate.readthedocs.io/en/stable/howto/advanced/cron.html)
- [Stalled jobs](https://procrastinate.readthedocs.io/en/stable/howto/production/retry_stalled_jobs.html)
- [Transactional enqueueing](https://procrastinate.readthedocs.io/en/stable/howto/production/external_connection.html)
