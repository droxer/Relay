# Browser cache, polling and streaming

| Concern | Start here | Check alongside it |
| --- | --- | --- |
| Web server-state cache | `web/src/hooks/useRelayData.ts`, `web/src/hooks/mutations/` | session SSE/detail hooks and cache merge helpers |
| Web session streaming | `web/src/hooks/useSessionEvents.ts` | `lib/sessionEvents.ts`, `sessionEventMerge.ts`, `sessionPollMerge.ts` |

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
tab. Persistence coalesces in a later task, keeps at most 320 recent events at
a turn boundary, and rejects an oversized turn before serialization. Stale
details still reconcile through the existing fallback intervals.
Once auth confirms the Account, a cold Thread link starts its initial snapshot
alongside the signed-in bundle using that Account's QueryClient. The initial
snapshot precedes the SSE subscription, and detail hydration and SSE recovery
share `lib/sessionSnapshotRequest.ts` for in-flight HTTP deduplication and
event and artifact prefix revalidation. Compact reads and mutations can
reuse a verified prefix of older runs and rounds via `relayHistory`. The
last run and round stay in the response. A mismatch sends the full lists.
Permission changes, renames and archives use the same compact write path.
When a long window moves, `relayTail` can verify the overlapping events.
Only an exact match permits the client to insert that cached range between
the returned events. Changed history falls back to the full recent window.
The selected Thread retains its HTTP validators while SSE is active. After
navigation the unobserved snapshot expires after 24 hours.
The browser requests a recent window of up to 320 events and 256 KiB
held separately from the session advanced by SSE. Reconciliation bridges at
most two missing pages before adopting a newer contiguous window. A separate
two-page budget finds readable messages in a file-only tail or restores the
opening prompt when the first reply fills the window. The same budget looks
for a missing live plan when a running Agent started before the window.
The load button stays
hidden during these automatic reads. If a read fails or the budget runs out,
the reader can request any remaining history. Earlier windows load as the
reader scrolls near the oldest visible messages or uses the load button. They
live under `thread-history` and combine with the selected `thread-detail` only
for transcript projection; they never enter the directory or the streamed event
array. Inactive detail and history entries expire after 24 hours. Before showing
the load button, reuse any valid page cached for the same Thread and cursor
within the last 24 hours. Access denial and deletion evict these pages. Directory
records keep only summary fields, and pure output deltas do not invalidate the
directory. For sequence streams with `catchup=snapshot`, a backlog larger
than a page triggers a `snapshot` control frame without advancing the
cursor. Resume from the reconciled HTTP window. Resume ordinary reconnects
at the committed detail boundary. Ignore overlapping sequence positions,
including buffered events covered by a newer snapshot before paint. On a
gap, invalid sequenced event or repeated ID at a new position, flush only
the contiguous prefix and retry from that boundary. Discard a rejected
window only when both a server control frame and an HTTP read confirm
that its cursor exceeds the log and the window has not advanced.
A stalled catch-up must
not permanently close the stream. Older pages prepend without replaying their events into current
state. Returning to the
latest output restores the small mounted window while keeping those pages in
the cache. After a failure the button can retry the same page. The thread list
retains its parsed head page on `304`, including the cursor used to fetch older pages.
For live heads of up to 20 Threads, `relayRows` opts into reuse by digest of the
final projected row. The server retains only hashes for up to 512 live pages.
Validate the base revision and each index against that request's cached page.
After two consecutive 304s poll idle lists every 60s. Only the current head
and Computer runs drive fast polling. Older active rows reconcile in separate
batches of up to 50 once a minute. A truncated goal must never overwrite a
hydrated prompt. Debounced directory search checks the full text of otherwise
unmatched previews on the server. Settled head validators check Task link,
wait and Home revisions before building the Activity projection.
Transcript file chips use metadata and can reuse a body already in the cache.
Opening a file in the viewer starts its body request.

Never replace a cache entry with an older snapshot after SSE has advanced it.
Use the merge helpers under `web/src/lib/sessionPollMerge.ts` and keep event
application monotonic and idempotent.

## Account caches and polling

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

The browser batches Activity notifications arriving within 500 ms and defers
background notifications until the tab is visible. Committed Project proposal
changes wake the owner's activity stream. An active Thread checks proposals
every 30 seconds as a fallback and again at run completion. Idle Computers
refresh every 30 seconds, active ones every 15 seconds. A closed notification
bell without unread items checks once a minute unless desktop alerts are on. Multiple pending artifact
index batches trigger a snapshot check every 15 seconds, dropping to five
seconds for the last batch. SSE still delivers individual file events.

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
