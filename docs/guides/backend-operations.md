# Backend operations and upgrades

The control plane keeps execution on Daemon Nodes. This guide describes storage,
connection budgeting, bounded background work, and upgrade/rollback cautions.
Historical migration numbers below identify the changes that introduced each
contract; use [the migration guide](../../backend/migrations/README.md) to apply
all current migrations before starting the matching backend and worker release.

## Automation run ledger

Revision `20261124_0133` backfills each recorded run's Automation link and
builds the pagination index concurrently. A database trigger captures
occurrence events from old backend and worker replicas during the rollout.
If a concurrent index build is interrupted, rerun the migration to replace the
invalid index.

Revision `20261206_0140` adds a concurrent partial index for queued and running
occurrences. The scheduler uses the ledger to find active occurrences, including
ones older than the latest ten runs. Task writers omit the occurrence ID array
on the next write to each snapshot. Full Task reads reconstruct it from the
authoritative events.

Stop all Task writers before switching backend versions. Include the API,
background worker, and dedicated daemon-ingest service if deployed. Apply the
migration and restart them on the same release. On rollback, stop the writers
and apply the downgrade before starting older code. The downgrade rebuilds the
arrays that older schedulers read.

## Unacknowledged run cancellation

`Cancelling active run` is recorded once after a durable stop command is
published. Repeated recovery and backend restarts retain that log marker and
the same stop command ID. A stop without exit evidence for 60 seconds (about
12 five-second recovery intervals) emits one WARNING with
`recovery_reason=execution_lost`; the Thread then offers the existing report-gone
recovery action. The reservation remains held until a daemon terminal report
or an operator's recorded assertion settles it. Late exit reports still finalize
normally. No schema migration is needed.

After rollout, compare a full 24-hour worker log window against the November 13
incident: count `Cancelling active run` (target below 50) and group by run ID
(one entry per stopped run), checking the warning and subsequent reconciliation
or exit evidence for unresolved stops. The total also depends on the number of
distinct runs stopped; local regression tests cannot establish that production
metric.

## Measure control-plane performance

The [control-plane benchmark](../../backend/tests/benchmarks/control_plane.py)
measures latency, SQL statements, rows returned, and response size for summary,
Issues, Automation, Activity, artifact, and dashboard reads. Use disposable PostgreSQL on
the local machine. The probe creates scratch schemas and writes its report
outside the checkout.

```sh
RELAY_BENCHMARK_DATABASE_URL=postgresql+psycopg://relay@127.0.0.1:5432/relay_test \
  uv run --project backend --extra dev python backend/tests/benchmarks/control_plane.py \
  --scales 1 6 --requests 70 --separate-worker --output /tmp/relay-control-plane.json
```

The probe compares the same HTTP concurrency with and without a broadcast.
With `--separate-worker`, the Automation tick runs in its own OS process and
connection pool against the same database. This matches the hosted service's
pool arrangement. Request transport is still in-process ASGI and the probe
invokes the tick directly.

Use the [heartbeat](../../backend/tests/benchmarks/heartbeat_load.py) and
[daemon transport](../../backend/tests/benchmarks/daemon_transport.py) probes
for daemon traffic. Measure provider round trips, connection-pool contention
across replicas, and queueing separately under the intended deployment load.
Include full-history endpoints when measuring older clients.

Before applying revision `20261129_0137`, stop all Task writers, including the
API, background worker, and dedicated daemon-ingest service when deployed. The
revision backfills the Unicode-normalized search projection for existing Issues
and builds both indexes concurrently. Restart the writers on the matching
release so they keep the search projection current.

Revision `20261209_0144` backfills normalized Automation search and sort keys and
adds a partial index for the directory's active occurrences. Stop the API,
worker, and dedicated daemon-ingest service before applying the migration so
all writers maintain the new keys when they restart. The backfill reads pages of
500 records and updates them in the migration transaction.

## Implementation

- Task start/pickup preparation, dispatch preparation and result persistence, routine promotion, and task-file database reads run in worker threads. Each synchronous transaction stays on one thread; HTTP body reads and daemon transport waits stay asynchronous.
- Database session snapshots omit completed run logs. Authoritative `agent.completed` events retain those logs, and full session/detail responses hydrate them. Legacy snapshots become compact on their next write; no event history is deleted. Headers and summaries omit the logs.
- Managed capacity, attempts, enrollment grants, and profile images use the configured database. Managed lifecycle operations share validation with the local migration implementation. PostgreSQL advisory transaction locks isolate node mutations; capacity-policy changes have a separate policy lock. Profile images retain their existing 2 MiB limit, MIME validation, URLs, and ETags.
- Recovery reads at most 100 active runs and claims at most 100 run requests per pass. PostgreSQL uses `SKIP LOCKED` with a five-second recovery lease; existing dispatch/finalization claims remain authoritative. Explicit run-request updates make changed work eligible for recovery again. Recovery no longer holds the fleet dispatch lock across its scan, and monitoring does not initiate recovery.
- Retention visits at most 100 nodes and deletes at most 1,000 rows per command/run/event table per pass. It transfers IDs instead of command payloads and rotates node cursors. Partial indexes support terminal-record lookup. Admission and terminal transitions retain their existing synchronization.
- SSE reconnects use a `(session_id, payload ->> 'id')` index. Idle subscribers to the same Thread share each fallback version read within a process. The fallback uses the configured interval when PostgreSQL notifications are unavailable and waits at least five seconds while the bridge is connected.
- Daemon report batches group receipt lookups and reuse the command and output cursor under the group transaction. The event writes, cursor, and receipts commit together. Run-start delivery checks Thread status from its current row.
- Warm command polls read authorization, capabilities, and liveness without fetching runtime inventory.
- Task, Issues, and Automation directories check request-scoped validators before materializing a page. Automation validators include schedule due transitions. The Automation directory computes facets and page windows in SQL.
- The Computer notification watcher scans narrow pages and reads transport summaries once per page of offline Computers. Each new incident still commits under its Computer's transport lock.
- Task dispatch batches run-request and capacity checks for each candidate page. A tick scans at most 100 candidates by default. If that budget is spent, the next tick resumes after the last scanned candidate.

## Deployment

1. Run `make backend-migrate` against the configured database. Revision `20260917_0076` adds shared operational tables and recovery metadata. Revision `20260917_0077` builds the existing-table indexes concurrently in PostgreSQL, outside the migration transaction.
2. Installations with unmigrated local operational state must import it with an earlier release before upgrading; the legacy file importers and startup checks have been removed.
3. Start the new backend. For independent replicas, use the same PostgreSQL database across replicas; every store, accounts included, lives there. Use embedded lifespan loops for a single development process, or the
   [external background worker](background-jobs.md) for the hosted deployment.

Budget database connections across processes: each process has its own configured pool and notification connection. Chat activation, health checks, and secret rotation also retain one dedicated coordination connection per in-flight operation; restart replicas together when adopting the coordination changes: older writers do not participate in the advisory locks. The provider guard holds a dedicated transaction through its external wait without retaining a mutable document row lock. These fixes do not establish a supported number of users or daemons; measure event-loop lag, pool wait time, stream latency, dispatch latency, recovery backlog, and database load under the intended workload.

## Rollback

Do not simply deploy old code after writing compact snapshots or shared operational state. Old code expects run logs inside session snapshots and managed state/images on disk. Restore the pre-upgrade backup or export shared operational records/images and rebuild full session projections from authoritative events before reverting. Downgrading revision `0076` removes the new operational tables. The original local files are preserved but become stale after new writes.

## Hot-path storage and retention

### Changes

- **Streamed output is append-only.** `agent.output`, `agent.output.batch`, and `agent.collaboration` have no snapshot reducer (`SNAPSHOT_NEUTRAL_SESSION_EVENTS`), so the database store appends them with a single `version = version + 1` update instead of reading and rewriting the session snapshot (which carries every run and artifact). `version` is unindexed, so PostgreSQL applies it as a HOT update. These events no longer bump the thread's `updatedAt`; the run's `agent.started`/`agent.completed` still do.
- **Idle heartbeats touch two columns.** `mark_node_seen(node, {})` updates only `updated_at`/`last_seen_at`, with no row lock and no rewrite of the node's other columns or agent rows. Both columns are now unindexed, so the update is HOT.
- **Fewer indexes on hot rows.** `tasks` drops low-cardinality single-column indexes and the unused dispatch composite in favour of partial indexes for the scheduler's queues (`ix_tasks_dispatch_queue`, `ix_tasks_due_routines`, `ix_tasks_triggered_routines`). Event tables drop indexes that duplicate their `(parent, sequence)` unique key and unused timestamp indexes.
- **Derived columns replace JSON predicates.** `tasks.deleted_at`, `sessions.deletion_requested_at`, and `daemon_commands.run_request_id` are written from the snapshot/command by the stores' row mappers.
- **Artifact index projection.** `session_workspace_files` holds the newest `workspace_file` artifact per (thread, file), maintained on `artifact.created` and import. `GET /artifacts` is now an indexed range read instead of a walk over every snapshot.
- **Scoped workspace brief.** `GET /workspace/brief` reads the user's thread snapshots (no event logs) and task summaries instead of every thread and task history in the system.
- **Missing lookup indexes.** `daemon_runs.command_id` (backs the `ON DELETE SET NULL` that retention triggers), `daemon_run_requests.current_command_id`, `daemon_events (type, timestamp)`, `task_sessions.session_id`.
- **Retention.** `daemon.run_request.*` events are pruned with command events. Terminal run requests are pruned after `RELAY_DAEMON_RUN_REQUEST_RETENTION_SECONDS` (default 7 days); they double as dispatch idempotency records, hence the longer window.
- **Run output retention.** Admin → Settings sets the number of days after a run ends to keep tool calls, output and reasoning. The default is 7 days. An explicit `RELAY_SESSION_OUTPUT_RETENTION_DAYS` applies until an administrator saves a value. Set 0 to disable cleanup. The next maintenance sweeps apply changes to existing runs too. Cleanup is irreversible. The store clears streamed text and keeps assistant replies from recognized completed logs, preserving event IDs, sequences and counts. The sweep defers Threads with active run requests and commands awaiting durable replay, including older durable commands without a final sequence. It replaces matching terminal command and request logs in the same transaction. For missing or truncated logs it tries to reconstruct structured stdout up to 4,194,304 characters. Ambiguous logs can retain details to avoid losing replies. This setting does not delete workspace files or backups.
- **Migration 20261226_0153.** PostgreSQL builds the pending completion index concurrently in an Alembic autocommit block before adding the settings column. This commits prior migrations. A retry rebuilds the index. Downgrade removes the setting and index but cannot restore erased output.
- **Connection guards.** The application engine sets `statement_timeout` (`RELAY_DB_STATEMENT_TIMEOUT_MS`, default 30000) and `idle_in_transaction_session_timeout` (`RELAY_DB_IDLE_IN_TRANSACTION_TIMEOUT_MS`, default 60000); `0` disables either. Alembic and `relay storage-report` use their own engines and are not affected, and the compaction sweep raises its own limit. The guards are sent as the libpq `options` startup parameter; PgBouncer in transaction mode rejects it unless `ignore_startup_parameters` includes `options` — set it there or set both timeouts on the database role instead and use `0` here.
- **`task_sessions.session_id` foreign key** (`ON DELETE CASCADE`). `session_agent_runs` and `session_run_token_usage` intentionally keep no FK, so agent-run history and token usage survive thread deletion.
- **`relay storage-report`** prints table sizes and the bytes stored inline as artifact snapshots, skill blobs, and profile images. Inline content stays in the database while it is small; the report is the signal for moving it to an object store.

Not changed: `session_events` is not partitioned. PostgreSQL requires the partition key in every unique constraint, so time partitioning would lose the per-thread `(session_id, sequence)` guarantee; output compaction addresses the growth instead.

### Deployment

Revision `20261124_0131` builds replacement PostgreSQL indexes concurrently
before dropping the superseded indexes. It can run while the backend serves
requests. If a concurrent build is interrupted, rerun the migration to rebuild
any invalid index. Downgrading restores the old indexes.

Stop old writers before applying revision `20261124_0132`. It syncs the
initial Skill revision timestamp into the stored projection, which the new
backend reads directly. The event log stays authoritative and the migration
leaves its records intact. Apply both revisions before starting the new backend.

The following cutover cautions apply when upgrading from before the
`20261010_0085`–`0087` storage changes. Apply all current migrations.

1. `20261010_0085` changes catalogs only (nullable columns, new tables, the `task_sessions` FK as `NOT VALID`) so its locks last milliseconds; `lock_timeout = 5s` makes it fail fast rather than queue behind a long transaction while every writer queues behind it. If it times out, re-run it.
2. `20261010_0086` backfills the derived columns and `session_workspace_files` in 1,000-row autocommit batches (it reads every session snapshot once), using a cast that turns unparseable timestamps into NULL, and removes `task_sessions` links to threads that no longer exist. It only fills what is missing, so it can be re-run.
3. `20261010_0087` creates and drops indexes `CONCURRENTLY`, rebuilding any index a failed concurrent build left INVALID, and validates the FK without blocking writes.

Stop old-code replicas before migrating (as for the earlier operational-state step): they do not write the derived columns, so rows they change after `0086` would show deleted tasks as live and hide pending deletions. If old replicas did write in between, repeat the backfill with `alembic downgrade 20261010_0085` followed by `alembic upgrade head`.

Streamed output no longer advances a thread's `updatedAt` (its run's start and completion still do). That keeps each chunk a HOT write; nothing reads `updatedAt` for liveness.

### Rollback

Downgrading `0086` rebuilds the dropped indexes; `0085` has nothing to undo; downgrading `0084` drops the new columns and tables. Code from before this change ignores the new columns, but it would again rewrite snapshots per output chunk. Compacted output cannot be restored.


## Indexed chat records and scoped histories

Revision `20261106_0116` moves audit entries and conversation bindings out of
shared JSON arrays into indexed records. It preserves full payloads and order,
including new writes when downgrading. Revision `20261106_0117` subsequently
normalizes configuration and credentials as described below. Stop old backend and worker processes before running
`make backend-migrate`; startup requires the new tables. SQLite development
installs convert their legacy arrays automatically after metadata table creation.

Audit appends no longer read/rewrite history; tail reads filter/limit in SQL.
Conversation lookups and clears use indexed keys/session IDs, and different
conversation keys no longer share a write lock. Full thread lists scope ownership
before hydrating events and split event-ID binds into batches of 500. Full
responses retain the selected records and histories.

The backfill retains source data until commit and needs maintenance time/disk
headroom. Invalid legacy records abort conversion rather than being dropped.


## Exclusive Channel bindings

Before upgrading to `20261228_0154`, check for Channels shared by live Projects.
The migration creates two partial unique indexes on the Project snapshot.
Schedule the migration when Project writes can wait for the index builds.

```sql
SELECT provider, channel_id, count(*)
FROM projects
CROSS JOIN LATERAL (VALUES
  ('feishu', snapshot ->> 'feishuIntegrationId'),
  ('telegram', snapshot ->> 'telegramIntegrationId')
) AS binding(provider, channel_id)
WHERE archived_at IS NULL AND channel_id IS NOT NULL
GROUP BY provider, channel_id HAVING count(*) > 1;
```

If the query returns rows, have each owner select the intended Project in
Channels on the previous release, then rerun the check and upgrade. The
migration refuses duplicates to preserve the owner's routing decision.
Downgrade drops the indexes and leaves Project history intact.

## Per-integration chat configuration and credentials

Revision `20261106_0117` replaces the shared configuration array with ordered
integration records and creates a separate encrypted credential row per
integration. Public metadata uses credential-key names without decrypting values;
settings decrypt only the selected integration, and runtime discovery decrypts
only active integrations. Independent integration writes use independent database
transactions and advisory locks, including when they share a store instance.
Provider-operation exclusion still applies per integration across replicas.

Stop all old backend and worker processes before `make backend-migrate`, then
start the new code with the existing `RELAY_CHAT_SECRET_KEY`. Upgrade preserves
the old credential envelope unchanged. The first access needing those credentials
converts the map atomically under a one-time database lock. Missing/wrong keys or
malformed input preserve the source for retry. SQLite converts configuration at
schema initialization and uses the same credential bridge. Startup permits the
pending encrypted envelope, but requires the normalized configuration tables.

Downgrading converted credentials requires the same encryption key in the
migration environment. It rebuilds the encrypted legacy map, including orphan
entries, and restores configuration in original order with subsequent writes.
A missing/wrong key aborts rollback atomically. Stop the new processes before
rollback and restore the old code only after downgrade succeeds.

These checks establish bounded reads and concurrent progress, not production
throughput or latency targets.


## Dashboard polling and cache retention

Admin dashboard routes require the session store's scoped metrics queries;
retired full-history fallbacks have been removed. `api/admin/dashboard_cache.py`
shares one in-flight build per store/endpoint/timezone/window within a backend
process. Unrelated keys progress independently. Completed answers expire 30
seconds after the build finishes; expired answers are pruned on access, and each
store retains at most 64 answers using least-recently-used eviction. Pending
builds exist only for active requests and are removed on success or failure.

Failures reach current waiters and allow the next request to retry. Clearing the
cache detaches old builds: existing callers finish, but their results cannot
repopulate the cleared cache. Store keys are weak references so discarded app
instances are collectible. This cache remains process-local; replicas may each
build an answer, and no distributed consistency or production capacity claim is
made. The dashboard's authorization, response, and timezone contracts are
unchanged. No database migration is required.



## Grouped dashboard token metrics

`persistence/session/metrics.py` owns session and token dashboard projections.
Token reporting uses one query over the indexed `completed_at` ledger window,
with no session join or task-goal/record metadata transfer. The query returns at
most `(day_window + 1) * (1 + distinct unreported runtimes)` groups; reporting
work in the database still scales with the matching ledger rows. Reported runs
share a single group per day, while unreported runs retain their runtime counts.
Explicit dashboard ranges use an inclusive start midnight and exclusive midnight
after the end date. Retained ledger usage survives thread deletion.

Local calendar midnights are converted to UTC query boundaries in Python,
including 23-hour and 25-hour daylight-saving days, so SQLite and PostgreSQL
follow the same reporting contract without timezone database extensions. The
series, totals, rankings, and runtime coverage notices share the selected range
(default seven days); fresh/cache arithmetic is unchanged. Ties among equal missing-run counts use latest
observation first, then runtime name for deterministic equal timestamps.

All-time reports discover retained timestamp bounds with a SQL min/max query,
then aggregate the complete history into daily, monthly (over 90 days), or
yearly (ten years or more) calendar buckets. No run histories are hydrated;
missing-usage coverage and totals include older retained runs. `bucketSize`
lets clients label monthly and yearly buckets accurately.

The full `list_token_usage` reader still returns every retained run with its
metadata. No migration is required; the existing completion-time index supports
the window predicate.


## Bounded automation discovery and routing

Each automation tick claims at most `RELAY_AUTOMATION_OUTBOX_BATCH` outbox rows
(default 200), visits at most that many listener projections across broadcasts,
and selects at most that many schedule/pending candidate IDs. Targeted manual,
webhook, retry, and outcome rows read their recipient directly. The union can
process at most three times the configured batch in distinct routines; it no
longer hydrates every routine or pending state under the global transaction lock.
A persisted round-robin candidate cursor advances even past in-flight or failing
routines, so another replica resumes fairly. Candidate queries transfer IDs,
not task snapshots, histories, or pending-event payloads.

Broadcasts page in `(created_at, id)` order and freeze the creation cutoff when
routing starts. Routines created afterward do not join that broadcast. Each page
rechecks current ownership, trigger, active-state, loop, and resume-cutoff rules.
The page cursor, pending deliveries, occurrences, failed-recipient retries, and
candidate cursor commit together. A failed recipient gets a targeted retry;
a failed outer transaction retries the same page. Standalone matcher drains now
use the same locked transaction. Partial broadcasts move behind work that has
waited longer, while all broadcasts share one projection budget per tick. Page
boundaries may defer events into a later tick; events delivered before a firing
still coalesce, and events arriving during a run remain pending for its next run.
Outbox retention deletes at most one configured batch per tick.

Stop old backend and worker processes before migrating. Revision `20261106_0118`
adds nullable routing progress and the candidate cursor table, retaining existing
outbox payloads. `20261106_0119` builds routing/retention indexes concurrently and
replaces the single-column listener index with `(created_at, id)`. Its separate
autocommit boundary permits retry from 0118; invalid indexes left by a failed
concurrent build are dropped and rebuilt. Run migrations through head before
starting the new processes. Startup rejects a missing discovery schema. Existing
SQLite databases with older automation tables also fail this check; metadata
creation does not upgrade their existing tables. Preserve their data rather than
treating a fresh SQLite fixture as a migration path.

Before rollback, let new workers finish partial broadcast routing, then stop
them. Both downgrade revisions refuse a partial cursor before changing indexes
or dropping progress fields, because old code would replay completed pages.
Unprocessed broadcasts and targeted retries can remain. No credential key is
required. Regression coverage lives in the backend automation discovery and
migration tests.
The database still filters/sorts eligible IDs and scans matching routing pages;
these work bounds do not establish production latency or capacity.

## Project MCP read migration

Revision `20261107_0121` adds `tasks.title_casefold`, backfills Python Unicode
casefold values in batches of 500 scalar rows, and adds indexes for Project
task pages and time-filtered event reads. Every task write maintains the new
projection. Stop old backend and worker writers before migrating and start
the new version afterward, so an old writer cannot leave a stale search value.
Run migrations through head before serving the new read queries.

PostgreSQL index builds run concurrently after an autocommit boundary that
commits the column/backfill. An interrupted build may be retried from 0120:
the migration reuses the column, repeats the backfill, and rebuilds invalid
indexes. Downgrade removes these indexes and the derived search column while
preserving task snapshots and event histories; stop the new application before
rolling back. SQLite fixtures also exercise upgrade, retry and downgrade.


## Backend log streams

The default logger writes levels below ERROR to stdout and ERROR/CRITICAL to
stderr, so Railway does not classify ordinary access logs as errors. Text
includes the application level and selected operational identifiers (thread,
run, permission request, Computer and command); arbitrary bound payloads and
exception local-variable values are omitted. Permission retries do not emit a
second prompt-opened INFO entry. `RELAY_LOG_LEVEL` controls the minimum level.

## Completion artifact indexing

Apply migration `20261117_0128` before deploying the API and worker. Completion
acceptance persists reported file metadata and supplied snapshot bytes in the
same transaction as its durable receipt. Blob uploads and `artifact.created`
events run in the background, outside the completion request and registry locks.
Each worker claim contains at most 200 files. Larger reports produce additional
batches; they are not truncated. Update Computers to the matching daemon to
remove its former 200-file metadata cap. The existing snapshot limits (2 MiB per
file, 8 MiB per report) and 50,000-entry scan guard still apply; metadata-only
files retain their `snapshotSkipped` reason. This is not an unlimited workspace
capture guarantee.

The authorized Thread detail read includes `artifactIndexStatus`:
`pending` (queued plus in-flight), `indexed`, and `failed` count **batches**;
`overflow` counts **files** beyond each run's first batch, including files since
indexed. The Files panel displays outstanding and failed work and historical
overflow. It reconciles every five seconds while pending work exists, including
when the conversation SSE stream has no further events.

`RELAY_ARTIFACT_INDEX_ENABLED` defaults on, `RELAY_ARTIFACT_INDEX_INTERVAL_SECONDS`
to 5, `RELAY_ARTIFACT_INDEX_LEASE_SECONDS` to 300, and
`RELAY_ARTIFACT_INDEX_MAX_ATTEMPTS` to 5. Embedded mode runs the loop in the API;
external mode runs it in the control-plane worker. Restarted workers reclaim
expired leases. Claim tokens fence status writes and stable artifact IDs make
concurrent reclaims idempotent. After retry exhaustion, batches remain stored
and visible as failed; there is currently no user-facing retry operation.
Do not downgrade the queue migration while batches are pending or failed: the
downgrade drops their preserved snapshot bytes.

Successful batches retain only their receipt and counters. Revision
`20261207_0143` clears completed payloads already in Postgres and backfills
snapshot cleanup jobs from Thread tombstones. Stop the old API and worker
processes before applying this migration so they cannot leave new completed
payloads or delete objects immediately during the upgrade. The payload update
generates WAL proportional to the affected rows. Check the size of
`session_artifact_index_batches` before scheduling the migration.
SQLite development databases backfill this data when reopened.

With R2 configured, Thread deletion commits a snapshot cleanup job alongside
the tombstone. The cleanup worker runs every minute in either background mode,
including when indexing is disabled. It retries failed object deletions with
backoff. Set `RELAY_ARTIFACT_DELETE_RETENTION_DAYS` to cover the longest database
backup that operators might restore. The default is 366 days.

Every HTTP request carrying `run.completed`, including receipt replays, logs
`duration_ms`, `artifact_count`, response status and `response_complete`; writes
taking at least five seconds also emit `Slow write request`. Completion duration
covers receipt processing and ASGI response sending, not delivery to the daemon.
Accepted receipt replays on both `/events` and `/reports` bypass live run handling
after authorization. New reports can still wait on registry/database locks; the
queue removes blob upload latency from those scopes, not all possible waits.

Server startup and exit logs carry PID, deployment identity, revision and peak
RSS; graceful shutdown and received signal records identify observed SIGTERM or
SIGINT. Neither SIGTERM nor a missing exit record proves a health-check failure
or OOM. Correlate platform deployment/health events and exit status (SIGKILL may
be OOM or forced termination). A dying process cannot log SIGKILL.

A fresh read of Railway backend runtime logs for November 16, 13:14–13:25 UTC,
filtered by Thread `49fe8c01-5196-5ef7-a851-00827c33056d`, corrects the premise
in `prod-logs-2026-11-17.md` §3.2. Run `581ddb14-de4f-4fe5-ab86-5b799fbfc04c`
completed at 13:15:39 (application timestamp), indexed 13 files by 13:15:43,
and logged `Session completed` at 13:15:43. A **different** run,
`29e33221-ea66-4df9-8928-adeb4ac3859d`, started at 13:15:56, completed at
13:24:35 and indexed the next seven files by 13:24:37. The nine-minute gap
therefore spans two runs; it does not establish a nine-minute completion request.
The associated client 524s still lack correlated request timing/receipt evidence
that distinguishes lock waiting from response loss. Neither cause is established.
A bounded Railway HTTP-log query returned no matching records, which is not
proof that no requests occurred. Fast receipt replay tests establish current
behavior, not a historical cause. After an authorized rollout, collect a full
24-hour window using the report's client/edge definitions: client 502 = 0,
client 524 = 0, `No active run to cancel` = 0, completion request p99 < 10 seconds.
Local tests do not establish these production results.
