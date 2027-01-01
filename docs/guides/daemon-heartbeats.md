# Daemon heartbeat leases

Relay treats a heartbeat as a renewable execution-plane lease, not as a side
effect of command polling.

## Contract

1. A daemon registers its identity, capabilities, and agent inventory.
2. The registration response advertises `heartbeat.intervalMs` and
   `heartbeat.timeoutMs`. The backend owns both values.
3. The daemon renews the lease with
   `POST /api/v1/daemon-nodes/{id}/heartbeat`, authenticated by its node token.
4. A renewal may carry active command lease IDs, allowing a busy daemon to
   renew liveness and delivery ownership in one lightweight request, and an
   optional `state` (`ready`, `draining`, `stopped`).
5. Command polls and run events still update `lastSeenAt` for compatibility
   with older daemons, but neither traffic pattern defines liveness.
6. The registration and heartbeat responses also list the backend's heartbeat
   `features`. With `poll-liveness`, an open command poll renews liveness and
   leases on the server, so the daemon skips beats while one is in flight
   (and resumes once the poll has been open longer than its own wait). With
   `state`, the daemon drains and stops through heartbeats instead of a full
   registration. `durable-reports` enables payload-bound acceptance receipts;
   these peers also send independent health probes at the advertised cadence,
   even while a poll is open, to detect a blackholed connection. An older backend
   sends no list and gets the old traffic.

The default policy expires after 60 seconds and renews every fifth of that
(12 seconds), so a daemon may miss four beats. The daemon beats at a fixed rate
with ±10 % jitter, gives each beat its own request timeout of one period (a
request that black-holes cannot eat the window), and never retries inside a
tick: the next tick is the retry. The backend timestamps accepted observations,
so daemon clock skew cannot extend a lease. Durable `lastSeenAt` writes remain
throttled and are not appended to the event log, and the fleet-wide read that
merges other replicas' observations runs at most once per persist interval.

`RELAY_DAEMON_NODE_LIVENESS_TIMEOUT_MS` overrides the backend's expiry window
and advertised renewal interval together. An explicit daemon-side
`RELAY_DAEMON_LIVENESS_HEARTBEAT_MS` overrides that interval. Daemons connecting
to an older backend that advertises no heartbeat policy retain the 6-second
fallback. Compared with a 6-second interval, the new default halves scheduled
heartbeat requests; detecting an abrupt disconnect can now take up to 60 seconds
after the last accepted observation.

Routine heartbeats read only current credential, lifecycle, and observation
fields. They do not load runtime inventory. A Computer first discovered on
another backend loads its configuration once; command admission continues to
refresh full configuration. Ordinary timestamp writes use a database-time due
predicate shared across replicas, with separate seen/poll clocks. Conditional
writes also check the observed credential/version, lifecycle state, and drain
marker; a skipped write is distinguished from a changed credential or deleted
Computer by a narrow authoritative reread. Local throttling records success
only after storage commits, so failed writes remain eligible for retry.

## Background load

The daemon honors the backend's advertised heartbeat interval (12 seconds by
default), capped at a third of its requested command lease. Durable-report
peers keep those probes independent of long polls. Normal command delivery
wakes a poll through notifications; a missed notification is recovered within
6 seconds with a connected bridge, or 2 seconds otherwise. Short leases and
liveness windows further shorten those waits. Idle polls do not perform a
separate lease-renewal lookup.

Command leases are durably extended when at most two thirds of the requested
duration remains. The database predicate shares this throttle across backend
replicas. The first explicit delivery acknowledgement is always persisted
immediately. Due extensions are batched, update only the lease timestamps,
and do not append routine renewal events; command delivery and terminal
transitions retain their events. Lease responses report the actual persisted
expiry, so execution watchdogs never assume an extension that did not happen.

Transport diagnostics are sampled locally every second, even during uploads.
Only one snapshot can be in flight, with a ten-second deadline. The next
attempt uses a fresh sample. Outside backoff the daemon sends health changes
at the next available sample and refreshes steady snapshots every 30 seconds
during activity or faults and every minute when healthy and idle. Once a Computer is
healthy during an unresolved incident, it refreshes every 5 seconds so the
backend can confirm recovery and progress. Failed deliveries back off from 5 seconds to a maximum of 60
seconds, honor `Retry-After`, and warn at most once per 30 seconds. A successful
upload resets the backoff. Sampling and heartbeat probes continue independently.
Transport errors include nested DNS/TLS/socket codes when available, without
logging request headers or cause payloads.

### Investigating an intermittent connection

Inspect `timing.poll` and `timing.diagnostics` in the private
`transport-diagnostics.json` file. Each contains per-process request,
failure and recovery counts, the most recent completed sample and the most
recent failure. A successful immediate retry counts as a recovery here even
if the Computer never entered an outage. Shutdown and wake cancellations
do not count. The daemon omits this section from uploads.

Each sample identifies the request by a random `X-Relay-Request-Id`.
The backend logs valid IDs for these two routes at debug level and includes
them in slow-write warnings. Compare `headersMs` with `serverMs` (the
`Server-Timing` app duration, including intentional idle wait). The difference
includes client scheduling, connection setup and intermediaries. It cannot
identify a particular proxy. `lookupMs`, `tcpMs`, `tlsMs`, `sendMs` and
`headersMs` are elapsed milestones from request start, not additive durations.
Reused sockets and connections without observable events omit milestones.
`elapsedMs` includes body handling. `loopDelayMs` estimates the largest local
timer delay during this request using a 250 ms interval.

## Alive is not listening

Command handling runs beside polling. Run starts retain their execution capacity
limit, and cancellations signal active runs immediately. Workspace commands and
cancellation/rejected-run reports use a background queue with at most 32 admitted
tasks and four active senders. Requests for the same workspace remain ordered;
other workspaces can progress independently. Duplicate pending command/lease
pairs share their task. Polls and heartbeats renew queued workspace and runtime
refresh leases alongside active run leases, within the wire's 50-lease bound.

At startup the Daemon checks up to two Agent Runtimes at a time. It registers
readiness and starts polling before detecting Skills, MCP servers, and model
catalogs. Background registration publishes the discovered metadata and
retains it for upload retry. A BoxLite Computer with one guest slot checks for
queued runs first and interrupts startup discovery when it admits a run.
Discovery resumes when the guest is idle. A Default Agent offer waits for
model discovery so accepting it can snapshot the reported default model.
Runtime refreshes, including explicit refresh requests, also
probe in the background.
An idle BoxLite Computer can boot a guest for the refresh while continuing to
poll; new runs are deferred while the guest is unavailable. Shutdown aborts
network work, drops queued workspace requests for lease redelivery, and settles
active background tasks. Run outcomes enter the durable outbox before queue
admission; workspace replies continue to rely on command redelivery after a
restart. Filesystem helpers retain their existing synchronous validation and I/O;
this scheduling change removes network retry and probe waits from polling.
The `runtime startup timing` Daemon log records command admission, workspace
preparation, readiness, executor start, and first stdout as separate intervals.
For BoxLite, executor start is when the guest supervisor starts. Runtime-ready
timing is available for CLIs that emit a recognized startup event. First stdout
may contain a protocol event ahead of the first model response.
The daemon retries failed cleanup of workspace locks and queue claims in the
background. It checks the lock's ownership token before each attempt. Poll
responses that make no progress, including starts refused because their local
admission state is unavailable, use the normal idle polling delay.

`online` says the daemon is alive. `dispatchable` says it will take work:
online, and its last command poll (`lastPollAt`, advanced only by
`take_commands`) is younger than one maximal poll hold plus the liveness
window. A node that has never polled keeps the benefit of the doubt, because
its first poll follows registration within a second. A registration never
clears the observation, so a daemon stuck re-registering after each failed
poll stays non-dispatchable. Dispatch admission (`list_ready`,
`_placement_admits_run`, task placement) requires `dispatchable`. Home uses
this flag for immediate Task starts. Connection indicators and the notification
watcher keep reading `online`.

During a local update the daemon pauses command admission between batches and
continues heartbeats. An abandoned request can outlive its updater and the OS
can assign its PID to a different process. The daemon and updater ignore a
request when the process has exited or demonstrably started after the request
file was written. They use the original request's modification time because a
pause receipt may be newer. If the process is present and its start time cannot
be verified, admission stays paused to protect the update.

A `draining` heartbeat pins the poll observation to the epoch, which no
replica can read as fresh, and is written to the durable row at once. The
daemon sends it as the first act of shutdown, before aborting its runs, so
nothing is dispatched into the drain and lost; it ends with a `stopped`
heartbeat where the backend understands `state`, else the `stopped`
registration. The drain is sticky: a command poll that still reaches the
backend from a drained node (the long poll the daemon hung up on keeps
running server-side until its deadline) leases nothing and does not count as
a poll, and the poll handler stops early once it sees the client is gone.
Only a registration lifts the drain, because a registering daemon is a new
incarnation that is about to poll; it starts with no poll observation, like
a brand-new node.

Poll observations are persisted on their own clock, separate from the
throttle on plain liveness writes. The long poll renews leases (a plain
observation) just before it takes commands (the poll observation), so one
shared clock let the plain write win every time and `lastPollAt` never
reached the row for an idle daemon — invisible on one replica, which reads
its memory, and a false "not listening" on any other.

## Local and managed nodes

User-device and managed nodes use the same heartbeat interface and timeout
semantics. Their behavior differs only after expiry:

- A user-device node becomes offline and remains assigned. Waking or
  restarting its daemon renews the same identity when its credential is still
  valid.
- A managed node becomes offline, then the managed-node reconciler applies its
  recovery grace period and may retire and replace the runtime/provider
  instance. Heartbeats themselves never provision infrastructure.

This keeps liveness detection in one module while leaving recovery policy with
the owner that has authority to act.

## Failure and compatibility rules

- Missing renewals make a node offline; they do not immediately delete its
  identity or placements.
- Retired identities cannot renew their lease.
- A daemon that receives `404` from the heartbeat endpoint falls back to a
  registration refresh, supporting rolling upgrades from older backends.
- Registration refresh remains separate and slower because capability and
  inventory discovery are materially more expensive than liveness renewal.
- A graceful shutdown drains, then reports `stopped`. When the shutdown grace
  expires, the daemon requests forced termination and waits briefly for exit
  evidence. Unverified exits retain their reservations. A runtime teardown
  failure is logged before the daemon flushes its logs and finishes an explicit
  stop. Lease expiry detects an ungraceful daemon exit.
- A beat refused with any other 4xx is logged and tried again next tick; only
  401/410 stop the daemon — and only from registration, the heartbeat, and
  the command poll. A `410` stops it at once: that is the backend's own
  tombstone. A `401` must repeat on the next request (about half a second
  later for registration and the poll, a second later for a beat), because an
  auth proxy or a lagging replica can answer one, and a daemon that stops on
  it exits successfully and is never restarted. An event the backend refuses because it names a command,
  lease, or run the node does not hold answers `409`, never `401`: the
  credential is fine, and a daemon must not stop over one run's report.

## Reconnecting

Registration and the command poll share one retry loop
(`withBackendReconnect`, `relay-daemon/src/backend-transport.ts`). Network
errors, `5xx`, `408`, and `429` retry forever with equal jitter and honor
`Retry-After`. The first twenty attempts stay at or under 1.5 seconds, which
covers a backend restart or deploy; after that the ceiling doubles to 15
seconds, so a fleet does not hammer a backend that has been down for minutes.

A heartbeat gets the advertised interval to complete, capped at one third of
the command lease and with a one-second minimum request deadline. An isolated
transient heartbeat failure is logged and retried on the next tick. Two
consecutive transient failures mark the heartbeat channel as retrying, and a
successful heartbeat clears it. An open command poll keeps its own deadline
through heartbeat failures and recoveries.

The default server wait is 20 seconds. When a command poll loses its
socket (`UND_ERR_SOCKET`) or a poll with over two seconds of server wait
times out, the daemon tries
one immediate zero-wait poll before marking an outage. A failed probe follows
normal retry handling. Only a successful regular poll enables another such
probe, so repeated long-poll disconnects still surface. Uploads never use
this shortcut.

A command poll's deadline covers headers and the full response body. Beyond
the requested server wait it allows the shorter of the wait and one heartbeat
period, bounded to two through five seconds. This extra time does not count
toward lease renewal. After a socket loss, timeout or more than 2.5 seconds
outside the server's reported processing time, polls with at least 15 seconds
of wait and a heartbeat period of at least 5 seconds move 5 seconds from
the server wait to the response allowance. The total deadline stays fixed.
Three successful regular polls without another slow response restore the
configured wait. Zero-wait probes neither consume nor extend this budget. An invalid command envelope or
malformed lease observation counts as a transient poll failure and leaves active
runs on their current lease policy. After a transient poll failure,
the daemon retries with zero server wait and a two-second deadline until a poll
succeeds. A heartbeat that gets through after a failure ends the poll loop's
ordinary backoff. An explicit `Retry-After` remains a minimum for the failed
request even when heartbeats succeed. Shutdown can interrupt that wait.

The daemon also watches for its own timers arriving late
(`wake-detector.ts`: a tick more than 20 seconds
overdue), which is what a laptop waking from sleep looks like. On a resume it
drops the open poll, whose connection the backend has usually closed without
this side hearing, beats immediately, and polls without waiting; the log says
`computer resumed after a pause; reconnecting now`.

Once a daemon has registered, a refusal that is not about its credential (a
proxy's `403` or `404` while the backend deploys) is retried for two minutes
before it ends the daemon, because ending it stops every run on the computer.
One that outlasts the grace still drains the daemon and fails. Before the
first registration the same answer is fatal at once, so a misconfigured
foreground start fails with its reason. A poll the backend keeps refusing
after a clean re-registration backs off the same way instead of asking every
second.

Registration has a 15-second deadline of its own: it carries the runtime
inventory, and the 2-second deadline other requests share would fail it
forever on a slow link.

A retry that keeps failing logs its first failure and then one line per 30
seconds (`attempt`, `outageMs`), and its recovery once
(`command poll recovered`, `liveness heartbeat recovered`).

## Command notification recovery

Command polls wake on committed queue notifications. With a PostgreSQL bridge
that has completed `LISTEN`, an idle poll re-reads the queue every six
seconds as a recovery path for missed notifications. SQLite and disconnected
bridges use a two-second bound. Notifications wake polls immediately.

The wait is also capped at one third of the requested command lease and one
fifth of the node liveness timeout, so longer recovery waits do not delay lease
renewal or cause an idle node to appear offline. These intervals bound recovery
reads rather than guaranteed end-to-end dispatch latency under load.

Cancellation acknowledgements for runs that are not executing, and failure
reports for rejected starts, are durably retained directly from the command
loop. Their HTTP delivery runs in bounded background tasks and the independent
outbox replay worker. An unavailable
event-ingestion endpoint therefore cannot stop command polling while independent
heartbeats continue to advertise liveness. A capture failure activates storage
protection and remains visible without crashing the poll loop.

Output batches are retained before sending and live output cannot pass an
unacknowledged earlier sequence for the same command lease. Replay sends the
pending sequences in order. Each retained report has one in-flight sender.
The sender waits up to 15 seconds for an acknowledgement before retrying, and
the backend deduplicates retries by their durable receipts. A failed
output upload does not prevent terminal evidence from releasing the run;
retained output can be replayed after completion.

After agent exit, output delivery has a 60-second default drain budget
(`RELAY_DAEMON_OUTPUT_DRAIN_TIMEOUT_MS` overrides it). Both live uploads and
negotiated report batches wait for backend acceptance, rather than just local
capture. If the budget expires, terminal evidence still proceeds with
`outputTruncated`, which the thread displays as an incomplete-output notice;
retained reports continue replaying independently.

Daemons with this acknowledgement behavior advertise `durable-output-ack`.
The backend requires it for a current client: older daemons with the 250 ms
drain budget appear as `clientOutdated` and generate a `client_outdated`
notification naming the missing capability. `durable-reports` alone does not
identify the acknowledgement behavior.

To roll this out, build the installer bundle (`npm run build:computer`) and
deploy it with the matching backend capability set. For an enrolled personal
computer, run `relay update --computer <node-id>` on that computer after its
active runs finish, then check `relay status`. For a supervisor-managed cloud
computer, roll out the updated daemon image through its supervisor/provider;
updating the backend alone does not replace a running daemon. Preserve private
report storage so unacknowledged output can replay.

Record the installation method, installed bundle digest or image identity,
and UTC restart time in the incident Task. Read back the authenticated
`GET /api/v1/daemon-nodes` record: `capabilities` must contain
`durable-output-ack` and `clientOutdated` must be false. Start the observation
window only after this readback. For each affected computer, report the full
24-hour UTC interval, the number of completed runs and the number with
`outputTruncated`; the incident target is zero truncated completed runs.
An empty workload does not demonstrate recovery, and a passing local test
does not satisfy this production observation.

Late live copies and replayed output both require the original command's node,
thread, run, agent, and exact lease. They append output idempotently without
reopening execution. A late report with matching ownership but a missing or
different lease gets retryable HTTP 503 (or a 503 batch receipt), preserving
the report outside quarantine for recovery. This does not accept a mismatched
lease: a persistent mismatch needs investigation using the retained report and
command history. Other ownership conflicts remain HTTP 409. Single-event
rejection logs include `event_type`, `command_id`, `reason`, and `error`.

## Repeated HTTP/2 stream failures

Every daemon call to the backend — the daemon loop, `relay doctor`, computer
setup, and the Relay MCP forwarder — uses dedicated dispatchers per origin.
In default HTTP/1.1 mode command polls use a separate pool, retired on
socket loss or abort before headers. Uploads continue on the original pool.
Each concurrent HTTP/1.1 request has
its own connection, so a cancelled or timed-out request closes its socket and
the next attempt reconnects. Over HTTP/2 a request cancellation resets a stream
on the shared connection, which peer protections can count against the client.

`RELAY_DAEMON_HTTP_PROTOCOL=http2` opts a computer in to HTTP/2 when the server
negotiates it; any other value keeps HTTP/1.1. With it on:

- A failure before response headers retires that origin's connection pool, so
  the next attempt gets a fresh connection. Stream resets, `GOAWAY`, frame
  errors, and streams closed before a response all count.
- Three such failed pools within five minutes switch that origin to HTTP/1.1
  until the daemon restarts. Successful heartbeats between failed uploads do
  not erase the failure history; failures age out after five minutes.
- A request that ends at its deadline also retires the pool, because a silent
  HTTP/2 connection would otherwise be reused by every later request. A stall
  may be the backend or the network rather than the protocol, so it never
  counts toward the downgrade.
- Ordinary HTTP errors, DNS failures, HTTP/1.1 socket loss, and caller
  cancellations change nothing. Late results from retired pools cannot change
  the replacement pool's failure count.

In-flight requests can finish under their existing deadlines; this layer never
replays a failed POST, since callers and the durable outbox own retries.

Undici 8 (bundled with Node 26) [enables HTTP/2 by default][undici-h2-default];
daemon builds without this dispatcher inherit the host runtime's global `fetch`
behavior, so the same build spoke HTTP/2 on Node 26 and HTTP/1.1 on the Node 24
the installer ships. The dispatcher honors
`HTTP_PROXY`, `HTTPS_PROXY`, and `NO_PROXY` (and their lowercase forms), keeps TLS
certificate verification, and does not change the process-wide dispatcher.
Caller-supplied `fetchFn` implementations retain their own transport policy.

`fetch failed; ERR_HTTP2_STREAM_ERROR` means a stream reset, not an HTTP status
or credential rejection. Retrying the same HTTP/2 path cannot repair a peer that
consistently resets streams. A local TLS regression test reproduces that failure
with an HTTP/2-resetting peer that successfully serves HTTP/1.1. This demonstrates
the compatibility failure, but does not identify which proxy or server caused a
particular production incident.

Older clients logged `Transport recovery probe superseded a stalled poll` when
a heartbeat failure cancelled an outstanding command poll. Current clients let
the poll finish or reach its own deadline. Errors retain the numeric `http2ErrorCode` when Node supplies one and the known
`http2Reset` name when a wrapper preserves only the message. Pool replacement and
HTTP/1.1 fallback each log the origin, path (without query), method, request
size when known, elapsed time, cause (`reset` or `stall`), failure count, and
error detail. Arbitrary
nested error messages and response payloads are not logged.

A captured `http2Reset=NGHTTP2_ENHANCE_YOUR_CALM` identifies a peer protection
limit, not lack of HTTP/2 support or credential rejection. It does not identify
the exact frame or rate threshold. [Cloudflare's HTTP/2 guidance][cf-h2-calm]
explains that legitimate client frame patterns can trigger these protections.
Correlate the failing operation and timing with upstream logs before attributing
it to request volume, cancellations, header size, or keepalive frames.

For an older installed daemon exhibiting this pattern, capture its Node version,
`relay doctor` output, and backend hostname. After deploying a bundle containing
this transport change, update the affected computer with `relay update`. Updating
only the backend does not replace an already-running daemon. Preserve the private
report storage so pending evidence can replay after connectivity returns.

[cf-h2-calm]: https://blog.cloudflare.com/go-and-enhance-your-calm/

[undici-h2-default]: https://github.com/nodejs/undici/blob/main/docs/docs/best-practices/migrating-from-v7-to-v8.md

## Durable report transport

Apply migrations through `20261110_0123` before deploying this backend. Updated daemons
advertise `durable-reports`; the backend advertises the matching feature plus
`report-batches` and `transport-status`. Existing HTTP routes and long polling
remain the transport. Legacy peers continue working, but diagnostics mark their
durability guarantee as unverified.

Output and normal run outcomes are written to private report storage, flushed,
renamed, and directory-synced before transmission. Only durable terminal
evidence clears the execution journal and frees local execution capacity. Captures whose
flush has not completed are explicitly outside the crash-survival boundary.
If journal cleanup fails, the daemon still replays the saved outcome and keeps
the terminal evidence until local cleanup succeeds. Once the backend accepts
the report, subsequent retries in that daemon only perform local cleanup.
Successful uploads remove records only after the backend returns a receipt
binding the report identity and payload digest. The receipt and effects commit
in one database transaction. Lost replies can therefore be retried safely on
another backend replica, including after command history is pruned or a thread
is deleted. These small node/identity/digest receipts are retained independently
of that history; a retry acknowledges the original acceptance without applying
the report again. Starting with daemon 0.1.27 and backend migration
`20261206_0142`, the backend advertises `report-receipt-release`. After
verifying an acknowledgement, the daemon renames the local record and flushes
its directory before requesting receipt retirement. An interrupted retirement
request is retried across restarts. The backend matches the Computer, report
identity, and receipt generation. Receipts without a retirement confirmation,
including those from older daemons, remain available for replay. PostgreSQL
can reuse deleted receipt space through normal vacuuming. Sequenced output cannot skip a missing predecessor; terminal
evidence and unrelated runs can still progress.
Terminal acceptance commits the command's exit evidence and receipt together;
workflow finalization then uses its own transactions. A finalization failure
leaves the committed evidence available for the existing recovery loop, rather
than retaining locks across unrelated Computers.

Transient failures retry indefinitely with jitter, bounded request deadlines,
and `Retry-After`. Permanent report rejections are quarantined with their bytes
and reason intact. A permanently rejected output report lets the run finish
with `outputTruncated` without waiting out the output drain deadline.
Only malformed input is a 400: unexpected processing
exceptions, including `ValueError`, `TypeError`, and `KeyError` after validation,
roll back their batch group and return a retryable 500. A thread missing when
acquiring its mutation lock is a terminal 409 instead: an unaccepted report
cannot be applied to deleted history. Its bytes remain quarantined, and no
acceptance receipt or execution-exit evidence is fabricated. Previously accepted
reports still replay from their durable receipts. Unrelated groups can
still commit. Batch rejection receipts include a bounded reason, without
returning internal exception details.

New quarantine markers retain the original HTTP status, bounded rejection
detail, and timestamp across daemon restarts. `relay reports` displays that
reason and the Computer-specific recovery command. Historical status-only
markers remain quarantined and explicitly say their reason was not recorded.
A redelivered cancellation whose terminal report is quarantined neither
resubmits it nor repeatedly logs that it will retry; polling continues, with
the normal idle throttle when the batch contains only quarantined stops.
The initial live rejection says automatic retries are paused, rather than
promising recovery that cannot happen automatically.

One terminal-report exception handles the backend's explicit
identity/owner/payload receipt conflict: the daemon retries the exact retained
payload under a deterministic ID derived from its local report ID and payload
digest, preserving the original receipt. A batch 409 is checked individually
for that exact conflict before retrying. The retry requires matching report-ID
and digest receipt headers even without durable-report negotiation; missing or
mismatched proof keeps the report pending. Unknown-command and command-ownership
rejections still quarantine the report. This recovery does not automatically
unquarantine reports already retained for intervention.
Contact loss alone neither reruns nor kills an active agent.
Only one daemon can hold the private state directory for admission and replay.
A second daemon using the same directory exits before registration, and a
replacement can reclaim the lock after its prior owner exits.
An unacknowledged start may be redelivered with its original command and lease.
The backend waits up to five seconds between delivery attempts, capped at a
third of the requested lease duration.
The daemon's execution journal distinguishes preparation from admission. A
prepared entry can resume on matching redelivery or be acknowledged as
cancelled, since no process could have launched. Once admission commits, the
journal fences the command until exit is accounted for. Unreadable journal
records stay on disk and fence their command by filename while other runs
and report replay continue. A compact private
`admissions/` ledger also preserves command hashes after completion and across
restarts. Its hot cache is bounded to 4,096 identities; evicting a cache entry
never removes its durable fence. Each identity uses a 32-byte SHA-256 record,
partitioned across 4,096 shard files. Backups include this ledger along with
`executions/` and `terminal-events/`. If startup cannot restore a fence to a
damaged shard, the daemon retains that command's fence in memory. Polling and
report replay continue, and new admissions that depend on an unreadable shard
stay blocked. An uncertain process exit keeps the execution reservation until
observed exit or a recorded human assertion.

The report budget defaults to 1 GiB (`RELAY_DAEMON_REPORT_STORAGE_BYTES`).
Admission stops at 80%; at 90%, running agents receive a graceful stop, followed
by forced termination after ten seconds. Shutdown output can use the reserve up
to 97%, leaving the final 3% for terminal evidence. A capture that exhausts that
reserve or fails to flush records a persistent fault rather than claiming
complete output. Physical free-space thresholds independently stop admission
below 256 MiB and active runs below 128 MiB. Recovery requires less than 50%
of the budget, at least 512 MiB free, a usable backend, and no persistence fault.
Override those physical thresholds with
`RELAY_DAEMON_REPORT_FREE_ADMISSION_BYTES`, `RELAY_DAEMON_REPORT_FREE_STOP_BYTES`,
and `RELAY_DAEMON_REPORT_FREE_RESUME_BYTES` (stop < admission < resume).

The daemon supervises its heartbeat and report-replay loops. Expected transport
failures follow their retry policy. An unexpected loop exit closes admission,
drains active runs, and returns a failure so the installed service can restart
the daemon. A fatal poll or re-registration failure also drains before returning
its error. Pending reports remain on disk for the next start. Cancelling a retry
during shutdown does not change an already durable terminal outcome.

The **Reports** section on the Computers page shows the retained queue and its
quarantined count. On a connected Computer with a current client, its owner can
clear the quarantined reports or the entire retained queue. The confirmation
uses a live count from that Computer. If the queue changes before cleanup starts,
review the new count and confirm again. Discarded reports are audited locally.

`relay status`, `relay doctor`, and `relay reports` expose local diagnostics.
`relay reports --computer <id>` inspects the retained queue on the installed
Computer. The retained total includes quarantined reports. Stop the daemon
before modifying reports, then use the corresponding command for that Computer.

- After resolving a rejection, use `relay retry-report --report <id>`.
- To discard one pending or quarantined report, use
  `relay discard-report --report <id> --acknowledge-output-loss`.
- To discard all quarantined reports, use
  `relay discard-report --all-quarantined --acknowledge-output-loss`.
- To discard all pending and quarantined reports, use
  `relay discard-report --all --acknowledge-output-loss`.

Add `--computer <id>` when several Computers are installed. Each retry or
discard records the local operator and report identity in a private audit
record. Discard can permanently lose undelivered output or run results. Start
the daemon again to resume delivery of retained reports and refresh transport
diagnostics. Back up the private daemon state when moving a Computer.

A stop acknowledgement for an already completed or failed run settles the stop
without changing the run's outcome. When a person reports a run gone, Relay
retires its pending stops in the same transaction. An acknowledgement for a
stop that was already delivered can still receive a receipt after the cancelled
run's Thread is deleted. It must match the retained stop's Computer, command,
Thread, run, runtime, and lease. Retention keeps a target command while its
stop is unacknowledged. For older orphaned stops whose targets were already
pruned, the matching stop alone can authorize the acknowledgement. The stop
and payload-bound receipt are settled together. Other unknown reports still
receive 409.

After upgrading the backend, stop the daemon, retry the affected cancellation
reports with `relay retry-report --report <id>`, and start it again.
Quarantined reports require an explicit retry.

An outage lasting 60 seconds, or an immediate storage, credential, quarantine,
or uncertain-exit fault, opens one incident per stable Computer. The owner (or
shared-hardware admins) receives a concise notice with a protected diagnostics
link. Updates and recovery preserve the notice's read/cleared state. Recovery
requires ten seconds of healthy contact and replay progress. Local incident
state survives network loss and daemon restart.

Run the disposable PostgreSQL transport probe with:

```sh
PYTHONPATH=backend python backend/tests/benchmarks/daemon_transport.py \
  --database-url postgresql+psycopg://localhost/relay_probe \
  --replicas 2 --daemons 100 --warmup 120 --duration 600 \
  --output /tmp/relay-transport.json
```

The tool refuses non-loopback backends, creates and drops an isolated schema,
and uses real daemons with synthetic agent output. `--fault blackhole`,
`ack-loss`, `duplicates`, or `server-error` injects one episode. Repeat at least
20 recovery episodes; platform reboot, storage-device faults, reference CPU
allocation, and sustained load require separate acceptance evidence. A short
smoke result does not establish the reference SLO.

### Restart exit evidence

A wall-clock boot-time estimate is historical metadata. For older records and
host runs without cgroup support, a restarted local daemon checks whether the
recorded process group is absent. A Windows daemon requires a process list
showing no remaining tree members.

On Linux, a local Daemon Node uses a separate cgroup v2 for each run's agent
process when its own service has a writable delegated subtree and the kernel
provides `cgroup.kill`. Installed Linux services request `Delegate=yes`; an
existing service needs its unit updated as well as a new executable. Relay
records the cgroup identity before starting the agent. Descendants inherit
membership even if they start a new session. Upon receiving a Stop request
for a matching run, the Daemon Node records the request locally. If it later
restarts, it checks the recorded cgroup and retries cleanup for that run
without signalling process IDs from the journal. A different active run has
its own cgroup. Relay reports cancellation only when the cgroup is empty and
removed, or its absence can be verified in the same cgroup hierarchy.

This isolation applies to Relay's run-level cleanup. The systemd unit keeps
systemd's default service-wide cleanup, so a service stop or restart can
terminate other runs under the same unit.

Missing or inconclusive evidence continues to require reconciliation. If a
local startup probe reaches its deadline, the Daemon Node registers with the
run still reserved and rechecks it in the background when it has a cgroup or
process identifier. This recovery covers descendants within the run's cgroup;
processes explicitly launched in another service or cgroup are outside it.
A BoxLite retirement timeout ends startup before any new guests can use the
old guest names.
Windows tree cleanup distinguishes a reused root PID from its older orphans:
children created after the replacement root are excluded, while older orphans
and their descendants remain part of the recorded run.

Process-operation errors after spawn (including a denied termination signal)
are not exit evidence. The local supervisor reports unconfirmed exit, retries
termination, and holds execution until cleanup is verified or a person reports
it gone. On Windows, unavailable process enumeration likewise keeps the run
reserved even after the root's pipes close; enumeration errors are terminating
PowerShell failures rather than an apparently empty successful process list.


## Daemon resource bounds

Replay maintains ordered queues per command lease. Each turn selects at most
50 reports and examines at most 200 output owners and 200 terminal records.
Quarantined heads block their own stream without repeatedly scanning its tail;
terminal evidence keeps priority and output owners rotate across turns, even
when their requests fail.

The first output batch normally flushes after 25 ms and subsequent batches
after 100 ms. While earlier output is unacknowledged,
the daemon coalesces small chunks for at most one second, still flushing at
256 Ki characters or 1,024 entries. In-memory chunks and writes that have not
finished flushing remain outside the crash-survival boundary.

A guest boot has a 60-second deadline. Cancelling a waiter releases the run
promptly without cancelling another borrower's boot. A timed-out boot retains
its slot until late startup and cleanup prove it stopped; failed teardown never
frees a slot. Pool shutdown and native runtime shutdown each have a 10-second
waiting deadline. Expiring a deadline does not assert that a guest exited.

BoxLite keeps native Codex, Claude Code, and Antigravity conversation files in
the BoxLite home's private storage for the mounted workspace. Replacing a
guest or changing the assigned Skills preserves these files. A Workflow step
with its own temporary workspace uses temporary runtime state. Relay can
replay the Thread transcript when a conversation from a previous guest is
unavailable.

Diagnostic logs use a queue bounded to 4 MiB and 4,096 entries. Under pressure,
diagnostic records can be omitted with a throttled warning; durable reports use
a separate path. The aggregate daemon log keeps two generations of at most
10 MiB each. Run logs are capped at 10 MiB per file, 100 MiB total, and 1,000
files, including cleanup of older logs at startup. Diagnostic-log shutdown
waits at most one second. Service-manager log rotation remains separate.
