# HTTP API and Web URL Contract

Relay's canonical JSON API base is `/api/v1`. The interactive API documents are
available at `/api/docs`, the OpenAPI document at `/api/openapi.json`, and ReDoc
at `/api/redoc`. `GET /api` returns the current version, base path,
documentation locations, and UI metadata from the backend's shared constants.

## Browser URLs

```text
/login
/waitlist
/join#token={inviteToken}
/home
/threads
/tasks
/automations
/computers
/computers/{computerId}/threads
/computers/{computerId}/threads/new
/computers/{computerId}/threads/{threadId}
/computers/{computerId}/tasks
/computers/{computerId}/tasks/{taskId}
/computers/{computerId}/automations
/computers/{computerId}/automations/{automationId}
/computers/{computerId}/automations/{automationId}/runs/{runId}
/projects
/projects/{projectId}
/projects/{projectId}/new
/projects/{projectId}/threads/{threadId}
/agents
/agents/{agentId}
/workflows
/workflows/{workflowId}
/skills
/channels
/admin
```

The **Workforce** navigation group contains **Agents** and **Workflows**.
`/workflows` manages standalone Computer-scoped definitions. Legacy `/teams`
and `/teams/{teamId}` links canonicalize to `/workflows` and
`/workflows/{teamId}`, preserving query state. The migrated default Workflow
uses the Team ID when available. Project Workflow management remains within
the Project.

Standalone work lives under its Computer's stable identity. Project Tasks
open at `/projects/{projectId}?task={taskId}`; Automations and their runs open
at `/projects/{projectId}?tab=automations&automation={automationId}&run={runId}`.
Legacy Thread links and standalone `/tasks` and `/automations` record links
resolve to the record's owning workspace when one is assigned. Project records
opened at global Task or Automation addresses stay in those collections;
explicit Project record links open over the Project board. The main navigation always
opens the global `/threads`, `/tasks`, and `/automations` lists; local Computer
and Project tabs retain their scope. Unplaced records remain readable at their
global addresses. A global Task list's `?project=` parameter filters the list.

A standalone Task or Automation supplies `computerId` when created, mutually
exclusive with `projectId`. The backend checks Computer ownership and constrains
its assignments and dispatch to that Computer. A legacy record may acquire this
scope via PATCH; an existing Computer or recorded workspace cannot be changed.
Creating an Automation, or converting a Task into one, requires `computerId` or
`projectId` (409 `task_workspace_required` otherwise), including paused Automations.
Legacy Automations already stored without scope retain their compatibility routing.
Every agent run requires the daemon's `workspace-scope` capability; an older
client is refused before a run command is published. Backend-issued scope may
include `legacyLayout` (`thread` or `node-root`) only to preserve an existing
standalone workspace binding. It never authorizes a Project workspace.
Project commands also carry the recorded directory as
`workspaceScope.projectWorkspaceSubpath`. A linked directory is created before
its Project and its `links/<linkId>` need not contain the Project id. The daemon
requires the command's path to match this binding exactly. Linked Project runs
require `project-workspace-scope`; clients lacking it must run `relay update`
after the fixed backend and installer bundle are deployed. Directory browsing
does not require this execution capability. Existing directories are preserved.
Missing Task or Automation links keep their address and show record recovery
instead of opening the Computer picker. A Thread deep link waits for the
addressed Thread before canonicalizing its scope; failed routing data must not
leave any deep link waiting indefinitely.

Agent lists use `q` and `availability`. Agent details use `tab`. The standalone
Workflow list uses `q`, and its create drawer uses `dialog=create`.
Project details use `tab` plus `path` and `item` on the Workspace tab;
an open thread-space panel writes `space=1` with `artifact`; create dialogs use
`dialog=create`. IDs are percent-encoded path segments. Navigation to another
route or entity removes query state owned by the previous destination.

Unauthenticated deep links are replaced with `/login?returnTo=...`, except
`/waitlist` and `/join`, which are the signed-out pages of the waitlist, and
`/forgot-password` and `/reset-password`, which are the password reset pages. Relay
accepts a return path only when it is same-origin and matches a recognized web
route. `/` is replaced with `/home`.

## API Namespaces

| Namespace | Purpose |
| :- | :- |
| `/api/v1/auth` | Bootstrap, login, logout, current user, preferences |
| `/api/v1/threads` | Session-backed threads, events, artifacts, decisions, handoffs |
| `/api/v1/tasks` | Backlog and automation resources, assignment, pickups, runs |
| `/api/v1/agents` | Current-user Agents |
| `/api/v1/workflows` | User-owned Workflow definitions and scoped previews and choices |
| `/api/v1/teams` | Legacy Team records and compatibility operations |
| `/api/v1/skills` | User-owned catalog, immutable revisions, and agent grants |
| `/api/v1/admin/agents`, `/api/v1/admin/agent-placements` | Admin logical-agent and placement CRUD |
| `/api/v1/agent-runs` | Ad-hoc agent-targeted run dispatch |
| `/api/v1/projects` | Computer-bound project rosters and shared-workspace rooms |
| `/api/v1/mcp` | Hosted Relay MCP protocol, scoped Project reads/proposals, and MCP token management |
| `/api/v1/connections`, `/api/v1/connection-grants`, `/api/v1/connection-tools` | External-service authentication, explicit work Grants, and run-bound tools |
| `/api/v1/sandboxes`, `/api/v1/daemon-nodes` | Execution-plane observations and commands |
| `/api/v1/artifacts`, `/api/v1/workspace` | Generated artifacts and workspace reads |
| `/api/v1/admin` | Administrative users, users, fleet, agents, teams, and integrations |
| `/api/v1/telegram` | With Channels enabled, `POST /events/{integration_id}` verifies private updates for channels with `config.delivery` set to `relay`. Owners use `GET /projects/{project_id}` to list linked connections and pass `telegramIntegrationId` (or `null` to disconnect) with `agent` and `expectedVersion` to `PUT /api/v1/projects/{project_id}/manager`. |
| `/api/v1/feishu` | With Channels enabled, `POST /events/{integration_id}` verifies Feishu callbacks. Owners use `GET /projects/{project_id}` to list linked connections and pass `feishuIntegrationId` (or `null` to disconnect) with `agent` and `expectedVersion` to `PUT /api/v1/projects/{project_id}/manager`. |
| `/api/v1/chat-integrations` | With Channels enabled, each signed-in user can list, create and manage only their own Feishu and Telegram connections. This includes administrators. Both `/{id}/feishu-links` and `/{id}/telegram-links` accept `{ code }` and link the session owner. Other users’ IDs return 404. |
| `/api/v1/internal/chat` | Chat-service identity and conversation operations. Mounted, together with `/api/v1/chat-integrations`, only when `RELAY_CHANNELS_ENABLED=1` |
| `/api/v1/daemon-node-registrations` | Daemon heartbeat registration |
| `/api/v1/daemon-node-enrollments` | Managed and local daemon enrollment |
| `/api/v1/waitlist`, `/api/v1/admin/waitlist` | Public waitlist join and invite redemption, and the admin queue and invitations. Only the public join (`POST /waitlist`) depends on `RELAY_WAITLIST_ENABLED=1` |

Persisted media uses `/profile-images/{kind}/{id}` and intentionally stays
outside the JSON version namespace.

### Agent delegation permissions

`PATCH /api/v1/agents/{agentId}` accepts `delegationAgentIds`, an array of at
most 20 other owned Agent ids on the same Computer, or `null`. An omitted or
null setting permits all eligible Agents, including those created later;
an explicit list restricts targets and `[]` disables delegation. Patch with
`null` to restore the default. The equivalent admin agent patch validates targets
against the agent's owner, not the administrator's identity. Invalid, foreign,
self, and cross-Computer targets answer 400. The setting is event-sourced in
the Agent snapshot and returned with Agent records.

On a Computer advertising `direct-delegation` and `work-results`, an individual
action round exposes eligible targets with their role, SDLC stage
(`sdlcStage`), optional level and runtime. The receiving Agent gets its
own `agent_sdlc_stage` in the run state. This includes standalone and Project Tasks. An Agent requests work
through the existing daemon result envelope, using outer `status: "continue"`
and `work: {status: "continue", delegation: {agentId, objective, context?,
acceptanceCriteria, expectedOutputs}}`. The conductor validates this untrusted
request; it is not a new browser dispatch endpoint. Project delegates must be
on the Project Agent roster. A `collaboration.round.started` manifest with
`source: "direct_delegation"` records the requester, delegate, objective,
deliverables, criteria, and the delegate/return assignment ids in `delegation`.
The existing thread event stream carries the manifest and attributed runs.

For an explicit Delegate action, send `POST /api/v1/threads/{id}/messages`
with `intent` set to `accomplish`, one requester in `addressAgentIds`,
the selected `delegateAgentId` and the objective in `text` (up to 4,000
characters). The message cannot also include attachments, a leading mention,
a Workflow, or an approval. The same eligibility checks apply. The message
round records the delegation and starts with the delegate. The requester
then verifies the result. Changing the target changes the retry identity.

An explicit `delegateAgentId` with a Project Bot as requester returns HTTP
409 with `project_bot_task_required`. Instead, send an individual
`accomplish` message to the Bot without that field. The Bot can return
`work.delegation` for a bounded contribution in the same Thread. The
manifest pins eligibility with `botDirectDelegation` for this action and
its returns. A refused delegation gives the Bot one corrective turn.
Another attempt after refusal ends the round. For existing work, use
`relay_get_task` and `relay_start_task` with the saved Task ID. Answer-only
consultations and group discussions remain available. A targeted bot
consultation requires tool-free report support. Without it Relay returns
control to the bot without dispatching a worker.

In Projects with a bot, an unaddressed action in a Project Conversation
goes to the bot alone. Explicit `accomplish` messages addressing both a
bot and another Agent return HTTP 400 with `project_bot_task_required`.
Use `discuss` for a group conversation or assign execution through a Task.

`GET /api/v1/tasks` returns up to 25 Task records per page, newest update first.
Pass `limit` (1–50) to change the page size and `cursor=nextCursor` for the
next page. List records omit `events`, `activity`, and `occurrenceIds`. Read
`GET /api/v1/tasks/{id}` for the full Task record.
`GET /api/v1/tasks?view=summary` includes `eventCount`, `activityCount`, and
`lastActivity`. The summary view accepts an optional `limit` (1–500) and
returns the complete scoped summary list when omitted. It accepts `projectId` to select
only the caller's Tasks in that Project before applying the limit. The Project
Dashboard uses this scope and still receives the owner's overall flow usage.
`GET /api/v1/home/stats` returns personal usage for `period=today|week|30d|all`
in the viewer's `tz` time zone (UTC fallback). The default week starts Monday.
An optional `runtime` selects the Agent Runtime for run counts and all token
metrics including daily buckets. The response echoes `runtime` (null for all).
Tasks, conversations and `runs.runtimes` cover all runtimes in the period.

The Home page uses `scope=home` with `view=summary` and passes its local
calendar date in `today`. It receives up to 50 candidates per group for
the action queue, upcoming and ready work, and prerequisites, plus the five
most recently finished Tasks. `homeProjects` carries Project totals,
progress and latest Task updates across the entire account collection.
`homeUntriaged` carries the intake count and its earliest and latest
creation timestamps. `homeWaitingToStart` counts all personal Tasks in
Assigned or Queued.
The Issues list uses `scope=issues` to exclude Automation definitions.
`view=summary&scope=issues&layout=list` applies Issues filters and ordering
before returning 50 rows, the clamped `page` and matching total, queue counts,
tag choices, and totals for the visible groups. `layout=board` returns up to
10 rows per lane and each lane's position and total. Pass `page` for the
table or `lanes=backlog:2,running:3` for the board. `today` is the browser's
local calendar date for due-date filters. The row projection omits descriptions
and history. A record reads its full description separately, and its Definition
can read the Project's prerequisite references via
`GET /tasks?view=prerequisite-choices&projectId=<id>`.
`scope=board` also excludes generated runs. `scope=automations` reads
Automation definitions and their active occurrences.
`computerId` filters these summary lists to standalone work on the named
Computer. A recorded workspace binding takes precedence. Unbound legacy work
remains available for the browser to place or resolve from its Threads.
`scope=project-dashboard&projectId=<id>&today=<YYYY-MM-DD>` returns Project
issue totals, the user's flow usage, and up to five issues to review. Blocked
issues include up to 240 characters of their recorded blocker reason when available.
`openTaskCount` excludes done and cancelled Tasks. The Dashboard uses
`attentionTotal` to count the remaining issues.
`GET /tasks?view=summary&threadId=<id>` reads one Thread's originating Task,
work waiting for a reply, active round's Task, and any Tasks that match its
saved suggestions in the same Project or intake. It includes source
Automation names and a versioned `threadTaskContext` so the web can reconcile
changes to suggestions or round scope as they stream in.

Project Bot Task tools append an `agent.tasks_referenced` Thread event with
the Bot's `runId`, `agent`, and ordered `taskIds`. These references grant no
execution authority. The conversation reads current status and progress with
`GET /tasks?view=progress&projectId=<id>&taskId=<id>`. Repeat `taskId` for up
to 100 Tasks. The response includes only visible Tasks in that Project.
The client matches rows by ID and preserves the tool result order.

The browser opens Tasks and Automations with `GET /api/v1/tasks/{id}?view=record`,
which includes current state, prerequisites, and history counts. New Tasks and
Automation definitions record either `createdByUserId` or `createdByAgentId`
from the authenticated creator and derive `createdAt` from the same creation
event. These fields are read-only. The record view resolves `creatorDisplayName`
from that identity, returning `null` when the identity is unavailable. Older
records can lack creator attribution. Generated Tasks carry their Automation
through `sourceRoutineId`. The record view reads the current Task snapshot and
replays history when recovering a legacy snapshot. Task Activity reads
`/tasks/{id}/events?view=activity` in pages of
25 events by default, starting with the most recent page. Events within a page
are ordered oldest first. It passes `nextBefore` as `before` to read an older
page. `previousStatus` preserves the meaning of the oldest status change in
each page. The default `/events` response still provides the full replay log.
The timeline links to Threads that are still linked to the Task. Task Review
keeps the execution sent to Review as its source. Deleting that Thread makes
its review revision ineligible for acceptance. An explicit start can run the
Task again. The Thread status timeline uses `/tasks/{id}/events?view=lifecycle` to read
status changes, execution claims, and Thread links in event order.
`GET /tasks/{id}/runs` returns scheduled runs newest first with
`nextCursor`. Pass it as `before` to load an older page. The Runs tab polls
the first page and fetches older pages on demand.

Each row may include `usage` for the Task or Automation occurrence. It counts
finished Agent runs in linked Threads, including retries, failures and
cancellations. Task-scoped round assignments and Workflow attempts identify
the runs. A legacy Thread without scope information must link to just one Task.
Deleting a Thread removes its contribution. The admin ledger retains its
separate history.

- `runCount` counts finished attempts and `reportedRuns` counts those with tokens.
- `tokens` is present when any counts were reported. It includes uncached
  `input`, `output`, `cacheRead`, `cacheWrite`, their combined `cache`, and
  `total` (input + output + cache). Fresh tokens exclude cache reads.
- `costUsd` is present only when every finished attempt has a run-specific
  USD amount. It is a runtime estimate unless `costFromProvider: true` indicates
  all amounts were provider-reported. Missing prices are never treated as zero.

`GET /tasks/{id}/workflow-history` returns `{threads}` with Workflow projections
for all of the Task's linked Threads owned by the caller. Task Activity uses
that response to open the timeline and keeps polling per active Thread.
Both projections include optional `taskTransfers` for Task-scoped Agent
handoffs, runtime recovery and Direct Delegation. Each entry identifies the
Task, round, sender, recipient and stage. The timeline filters by `taskId`.
Descriptions and report notes are previews of up to 500 characters each.
Evidence previews contain up to three items of 300 characters each. Open the
Thread for the full report. Reported completion does not imply acceptance.

Personal task lists are scoped to the signed-in user for every role, including
administrators. Tasks and automations appear only for their owner. Both projections apply this scope
before the limit. Personal project lists likewise return only the user's own
projects, including archived projects.

Task, automation, thread, and project details and their history, files, and
mutations require ownership too. Admin status and task assignment do not grant
access to another user's records by ID. Explicit artifact-owner and workspace
selectors must name the signed-in user or a resource they own.

The personal thread, artifact, sandbox, and computer lists likewise default
to the signed-in user's own records. A valid session cookie supplies the
identity even when a saved sandbox UI bearer token is also present; that token
cannot switch the caller to a different user. Token-only legacy clients still
use their UI credential when no session cookie authenticates a person.

A Computer owned by a user with `nodeLocation: "user-device"` accepts file
browsing and work only from its owner. The admin workspace browser and legacy
sandbox read, run, and adoption routes do not grant another administrator
control over that personal Computer. Managed hardware retains its admin policy.

Daemon registration accepts optional `clientVersion`: a SemVer 2.0 release string
(maximum 128 characters), separate from `protocolVersion`. The daemon derives it
from its installed `relay-daemon/package.json`; registration responses and
Computer records return it. Each registration replaces the value; a legacy
daemon that omits it clears any previous value. Existing rows remain unknown
until registration after migration `20261106_0120`. `clientOutdated` and dispatch
compatibility use capabilities. `clientUpdateAvailable` is true when a personal
Computer reports an older release than the installer bundle's `capabilities.json`.
Relay sends at most one `client_outdated` notification per newer release and
includes the target as `availableVersion` in the notification data.

Daemon registration proves execution-plane authority only. An unauthenticated
daemon cannot set or replace a browser UI credential through its bearer header.
Node credentials never authenticate human operations, including when an older
record has the same hash in both credential slots. Such legacy browser clients
must sign in with an account rather than reuse the daemon's secret.

Task lists include `waitingOnSummaries` alongside the authoritative `waitingOn`
IDs. These summaries contain only a direct unfinished prerequisite's id, number,
title, status, responsible user ids/name, and `canOpen`. They are supplied only
when the prerequisite belongs to the same live project and the caller owns both
that project and the prerequisite. A summary never grants access to the full task;
`canOpen` follows the task ownership rule. Missing summaries mean
private or unavailable details, not a resolved dependency.

Home's seven-day Upcoming list uses local calendar dates for task deadlines,
already scheduled occurrences, and each active automation's next known run. It
is not a forecast of every repeat or event/webhook trigger. Ready-work suggestions
require an assigned routable agent/team, a writable project, an online Computer,
and no outstanding prerequisites; the existing task-start endpoint remains the
final authority and may answer started, queued, or rejected.

The browser Thread list uses `GET /api/v1/threads?view=summary`. Beside a
Thread's open `permissionRequests` it carries `nextSteps` — up to three short
follow-ups a finished turn suggested, empty once anything else happens — so
Home can offer them without opening each thread. The summary view
(`?view=summary`) is paged newest first: `limit` is clamped to 1–200 (default
100), and the answer's `nextCursor` — an opaque token, `null` on the last
page — is passed back as `cursor` for the next page. The page boundary is a
keyset on the thread's last update, so a thread that moves to the top between
two page loads is neither repeated nor skipped. The web rail loads 20 at a
time. The rail and Workspace Activity opt into `relayPreview=1`, which caps
`taskGoal` at 512 characters and sets `taskGoalTruncated` when shortened.
Detail reads retain the entire prompt.

The global Thread summary with `include=activity` and no cursor or Project
filter, and the global Issues list grouped by Project, accept an optional
`folders` query parameter. Its value is a JSON map of Project IDs to positive
page numbers. Use `{}` for ten recent rows per folder or `{"none":2}` to
include twenty rows without a Project and ten in each other folder.
The response includes `groupTotals` for every matching folder. Archived
Threads are excluded. Explicit Task sorting overrides last-update order.
Omitting `folders` preserves the standard cursor or numbered page response.

The signed-in browser can send `POST /api/v1/threads/summary-lookup` with
`ids` (1–50 Thread IDs) to refresh older active rows. With a nonempty
`query`, the response contains only matching IDs from a case-insensitive
search of the original prompts. Both forms use the caller's global Thread
directory scope and exclude private bot discussions.

Thread detail retains bounded `nextSteps` on `agentRuns[]` and the corresponding
`agent.completed` events, including unsuccessful exits. Workflow Runs request
and record suggestions only for steps in the final stage of the frozen
Workflow. This includes every parallel step in that stage. Workflow detail
and Task Workflow history also expose these suggestions on `attemptResults[]`.
Older records may contain suggestions from intermediate steps.
Selecting a suggestion fills the composer. Sending the message requires
the User's confirmation. Question options and Workflow
approval/recovery decisions continue through their existing fenced endpoints.

`GET /api/v1/threads/{id}/handoff-record` reads the authorized Thread's
recorded handoff notes and any historical checkpoint. Automation occurrences share a record
directory by routine ID. Use `?source=live` to request current files from
the Computer. Live read failures remain separate from recorded snapshots.
Updates go through the Thread queue as requests to the Agent.

The signed-in web directory requests `?view=summary&include=activity`. Each
row in the requested page then carries `taskActivity` with an `origin`
(`kind`, `taskId`, `ref`, `title`, `status`, or `null` for a chat) and an
`awaitsHuman` flag for settled work. The first page also carries
`homeTaskNeedsYou`, a count of Tasks in review or waiting for the viewer,
excluding snoozed Tasks. Only Task data visible through `GET /api/v1/tasks`
is included. Older pages load with the directory's cursor.

`GET /api/v1/threads?projectId=<id>` lists the owner's Threads in that
Project. The route also accepts archived Projects. Add `q` to search titles and goals.
Set `kind=chats` for Threads without visible Task links or `kind=tasks` for
Threads with visible Task links. Both filters apply before pagination. Project
pages with `include=activity` omit `homeTaskNeedsYou`.
Project chat summaries return `discussionPinned` and page through pinned
discussions first, with newest updates first within each group. The Project
owner can call `PUT /api/v1/threads/{id}/discussion-pin` with
`{"pinned": true}` or `{"pinned": false}`. The call returns 204 and preserves
the discussion's activity timestamp.

`PATCH /api/v1/auth/preferences` takes any of `theme`, `language`,
`onboarding`, `avatarPreset`, and `homeSnoozes`, and answers `{user}`.
For `avatarPreset`, send a bundled Agent portrait path or an empty string
to restore initials. The saved preference is scoped to the signed-in Account
and reads back as a path or `null`. `homeSnoozes` is
`{"snooze": [{"key", "stamp"}], "unsnooze": ["key"]}`: Home hides an item
while its current stamp equals the stored one, so a snooze lasts until the
item changes. Keys and stamps are opaque strings of at most 512 characters;
the newest 200 entries are kept, one per key. The account reads them back as
`user.homeSnoozes`.

Automations are stored as routine tasks; the routine* field names are the wire names.

An automation carries `routineTriggers`, 0 to 5 triggers that are OR-ed (an
empty list means Run now only), with at most one webhook and one Connection event.

```text
{ kind: "schedule",   schedule: { timezone: string|null, repeat: ... } }
{ kind: "task_event", on: "created"|"status_changed", filters?: {...} }
{ kind: "run_event",  on: "completed"|"failed",       filters?: {...} }
{ kind: "webhook" }
{ kind: "connection", on: "new_mail", connectionId, resource: "inbox", sender?: string }
{ kind: "connection", on: "new_issue"|"issue_state", connectionId, resource: "owner/repo", label?: string }
repeat: { every: "hour", minute } | { every: "day"|"weekday", at: "HH:MM" }
      | { every: "week", at, days: [1..7] }   // ISO weekdays, non-empty; duplicates ignored
      | { every: "month", at, day: 1..31 }    // clamps to the month's end
      | { once: "YYYY-MM-DDTHH:MM" } | { cron: "<5 fields>" }
```

A cron repeat may not fire more often than every 15 minutes, and one that never
fires (for example February 31st) is rejected. A null `timezone` means
`RELAY_TASK_SCHEDULER_TIMEZONE`, else the host's IANA zone. Event triggers take
AND-ed `filters`: `projectId`, `assignedAgentId`, `assignedTeamId`, `priority`,
and `titleContains` (up to 120 characters); `fromStatus` and `toStatus` apply
only to task status changes. Filters on project/team/agent require the owner's
assignment access, and broadcast events are scoped to work visible to that owner.

Creating an active automation, changing its triggers while active, or resuming
it rejects an expired one-off with 400 naming
`routineTriggers[index].schedule.repeat.once`. A paused draft may retain a
past date, and an already-active, completed one-off remains editable. An active
automation with a single one-off schedule, no next run, and a finished run in
`done` appears as Completed in the list and record. Run now remains available.

`routineState` is `active`, `paused`, or `paused_by_relay`. A paused automation
carries `routinePauseReason`: `rate_limited`, `failing`, `no_target`, or
`invalid_schedule`. Owners set `active` or `paused`; they cannot set
`paused_by_relay`. Setting `active` resumes it: from `paused_by_relay` it also
starts a fresh hourly rate window, and any resume resets the failure counter.
`routineNextRunAt` is the next schedule firing as an ISO UTC datetime; the
write path sets it when an automation becomes active or its triggers change
(cleared when it is not active), and the scheduler clock seeds missing values
and advances it after each fire.

Project Automation creation and PATCH accept optional `routineReporting`
with required boolean `enabled`. Set `notifyChannels` to true to also
deliver via the Project Bot's bound private Channels. It defaults to false.
The mode is `always`, `relevant` (default) or `exceptions`. Instructions
are limited to 2,000 characters. `notifyOnFailure`, `notifyOnAttention` and
`notifyOnAutoPause` default on and `notifyOnStart` defaults off. The Project
manager PUT accepts `automationReportsEnabled` with the private bot profile.
Owner-only report routes under `/api/v1` include

- `GET /projects/{id}/manager/reports` for the Channel-enabled Automation count
- `POST /projects/{id}/manager/reports/test` to queue a test
- `GET /tasks/{id}/automation/reports` for the latest 300 report receipts
- `POST /tasks/{id}/automation/reports/{reportId}/{provider}/retry` to retry a failed or uncertain send

Relay counts consecutive failed occurrences of an automation, one verdict per
occurrence (the task's status change, not its agent runs: a round may fail a
run and still finish). An occurrence that reaches `done` resets the count to
zero. One whose round failed for good adds one: the closeout blocks it with
`attention.code: "execution_failed"`, or dispatch refused it
(`attention.source: "dispatch"`). A failed agent run inside a round
(`agent_exit_failed`) is not a verdict, because the round may still repair it.
A cancel, a person's own block, a block with no recorded cause,
`waiting_for_human`, `review`, and deletion neither count nor reset. Each occurrence counts at most
once, so a retried occurrence that blocks again is not a second failure. After
3 failed occurrences in a row (`FAILURE_LIMIT`), Relay pauses an active
automation with `routineState: "paused_by_relay"` and
`routinePauseReason: "failing"`, and records it in the automation's activity.

`POST /api/v1/tasks/{id}/automation/resume` turns a paused automation back on.
Only the automation's owner may call it; anyone else gets 403. A
task that is not an automation gets 404. On an already-active automation it
returns the task unchanged. Otherwise it drops pending events, so stale ones
can't fire the moment it resumes, and resets the failure count. It sets
`routineState: "active"`, clears `routinePauseReason`, recomputes
`routineNextRunAt`, records who resumed it in the activity, and returns the
task. Resuming a `paused_by_relay`
automation also starts a fresh hourly rate window. Resuming an owner pause
keeps the window, so pausing and resuming can't get around the hourly cap.
`PATCH` with `routineState: "active"` runs the same reset.
Only an owner may lift a Relay pause through PATCH, including moving
it to an ordinary `paused` state. An assignee may still edit the definition
without lifting that pause and toggle an ordinary owner pause.

The v1 fields (`routineTrigger`, `routineCadence`, `routineEnabled`,
`routineDisabledReason`, `routineNextRunDate`, ...) answer 400 on write and never
appear in a response. Old records and events still replay: the reducer upgrades
them, and a legacy-shaped write to an already-v2 automation only maps its state.
When `RELAY_AUTOMATION_TRIGGERS_ENABLED` is off (default on), writes accept
schedule triggers only; `capabilities.automationTriggers` in `GET /admin/settings`
and `/auth/me` (every user) reports it.

`POST /api/v1/automations/schedule-preview` (any signed-in user) takes
`{schedule}` and returns `{summary, next: [up to three ISO UTC datetimes]}`; an exhausted `once`
returns fewer (or no) times; an invalid schedule answers 400 `{detail}` naming the field.

Every trigger (schedule clock, event outbox, webhook, Run now) fires through
the same pending state. A firing coalesces behind an in-flight occurrence,
schedules included, and slots missed while the backend was down collapse into
one catch-up. Schedule fires are exempt from the hourly cap
(`RELAY_AUTOMATION_MAX_RUNS_PER_HOUR`, default 6). An active automation with
nowhere to run is paused with `paused_by_relay` / `no_target` instead of retried.

Each automation's schedule advance, pending deliveries, and occurrence creation
share a savepoint. A failing automation rolls back its own work while healthy
automations continue. Failed recipients of broadcast events retain targeted
outbox retries, so retrying does not deliver the event again to healthy recipients.

`POST /tasks/{id}/runs` (Run now) is available to the owner,
including on a `paused` automation, but not on one paused by Relay for
`rate_limited`. With nowhere to run it answers with dispatch code `no_target`,
and it never changes the automation's state. A free automation dispatches
immediately through the existing daemon path; one with a run in flight answers
with that run (`automation_running` when it has no live thread), and one whose
request is coalesced with pending events returns `automation_pending`. Run ledger
rows include nullable `triggerKind` and `triggerSummary` (`eventType`, optional
`toStatus`, and `eventCount`), persisted on occurrence events.

Inbound webhooks use `POST /api/v1/automations/{id}/webhook` with JSON and the
`X-Relay-Automation-Token` header. A valid request returns `202 {"accepted": true}`
and queues an occurrence for the scheduler; it does not execute an agent.
Never place the token in the URL. Missing/wrong tokens and unknown ids return
401; paused, deleted, or unavailable webhook automations return 409. Non-JSON
content returns 415, malformed JSON returns 400, bodies over 64 KB return 413,
and rate limiting returns 429 with `Retry-After`.

`GET /api/v1/tasks/{id}/automation/webhook-secret` returns `configured`, `path`,
and `header`, never the secret. `POST` on the same path generates or rotates a
secret and returns it once with status 201. Only an owner
can manage it. The database stores only its SHA-256 hash. Rotating invalidates
the previous token; leaving the webhook kind deletes the stored hash.

Owners can read `GET /api/v1/tasks/{id}/automation/connection-status` for a saved
Connection trigger. It returns baseline readiness, last successful check and
error times, match and filter counts, pending status, and the last occurrence
associated with that trigger. The response contains no provider event payloads.
`POST /api/v1/automations/connection-filter-preview` accepts `event`, `filter`,
and `sample` and returns `matches` using the scheduler's exact matching rules.
It needs a signed-in session and makes no provider call or Automation write.

Matches arriving while an occurrence is queued or running coalesce into one
next occurrence. Context retains up to 20 events, records overflow counts,
and clips each webhook payload to 8 KB. Pending events expire after 24 hours.
Automations skip their own occurrences and stop chains beyond depth 3. The
hourly cap pauses the definition (`paused_by_relay`, `rate_limited`);
resuming clears the reason and starts a fresh rate window. The run ledger
shows the reason and offers Resume to the owner.


## Normalized Mutations

```text
PATCH  /api/v1/threads/{id}                         { title } or { archived: true }
POST   /api/v1/threads/{id}/cancellations
GET    /api/v1/threads/{id}/queue                  durable follow-up queue
POST   /api/v1/threads/{id}/queue                  { action, id?, text?, revision?, addressAgentIds?, addressTeamId? }
POST   /api/v1/threads/{id}/messages               { text, intent, reviewRevision?, addressAgentIds?, addressTeamId?, style?, userMessageId?, idempotencyKey? }
POST   /api/v1/threads/{id}/recoveries             { kind, targetAgentId, mode, note?, idempotencyKey?, resume? }
PUT    /api/v1/tasks/{id}/assignment
POST   /api/v1/tasks/{id}/runs
POST   /api/v1/tasks/{id}/pickups
PUT    /api/v1/admin/daemon-nodes/{id}/assignment
DELETE /api/v1/admin/daemon-nodes/{id}/assignment
POST   /api/v1/chat-integrations/{id}/feishu-links    { code }
POST   /api/v1/chat-integrations/{id}/telegram-links  { code }
PUT    /api/v1/chat-integrations/{id}/project-bot     { projectId, expectedSourceProjectId?, expectedDestinationChannelId? }
POST   /api/v1/chat-integrations/{id}/activations
POST   /api/v1/chat-integrations/{id}/health-checks
POST   /api/v1/chat-integrations/{id}/webhook-secret-rotations
DELETE /api/v1/admin/managed-nodes/{id}/record
```

`GET /api/v1/threads` returns the authenticated owner's Thread records with
`eventCount` and execution state. It defaults to 25 records and clamps
`limit` to 1–50. Pass `nextCursor` back as `cursor` to read older records.
Use the single-Thread detail or transcript endpoint to read event history
and completed run logs. The internal Chat conversation list uses the same
pagination and returns open Threads for the linked owner.

`GET /api/v1/tasks/{id}/events?include=occurrences` returns a merged page of
the Task's and its Automation occurrences' events, oldest first within the
page. The first page contains the newest events. The default `limit` is 25
and the maximum is 100. Pass `nextCursor` back as `cursor` to load older
events. A null cursor marks the oldest page.

The browser hydrates individual threads with
`GET /api/v1/threads/{id}?view=transcript&window=compact`. It receives the
thread fields and a recent event window starting at the zero-based `eventStart`.
The compact browser read budgets 320 events and 256 KiB and omits execution
briefs from the snapshot. The default window and history pages budget 160 events
and 384 KiB. Compact mutation responses retain the 160-event, 128 KiB budget. Every window admits its newest event, even if that
event exceeds the budget. `eventCount` is the exclusive end sequence. Send
`before=<eventStart>` to get the preceding window. A subsequent snapshot request can send
`relayEvents=<start>:<count>:<eventsRevision>` or the equivalent header
`X-Relay-Thread-Events` to reuse the matching prefix of a window. A supported
browser read can send the previous ETag as `relayRevision` to revalidate
with a CORS-simple GET. Standard `If-None-Match` also works.
`eventOffset` identifies the first event returned. The
server sends a new window starting at `eventStart` if older events changed
or the window moved. An `If-None-Match` matching the whole snapshot returns
`304` after access is checked. Transcript responses use `no-store` and the
browser retains validators in its per-Account query cache.

Compact transcript reads with artifacts also return `artifactsRevision`,
`artifactOffset` and `artifactTotal`. A reader with a complete cached list can
send `relayArtifacts=<count>:<artifactsRevision>`. The server verifies that
prefix independently of the event window. Append the returned artifacts at
`artifactOffset`, replacing the entire list when the offset is zero or absent.
An empty collection clears the previous revision. When `deriveArtifactIds` is
true, restore omitted run `artifactIds` by grouping the complete artifact list
by `agentRunId` in order. Explicit lists take precedence.

The browser requests `view=compact` for Thread cancellations, decisions and
messages. The response contains a bounded recent transcript, and cancellations
also include current execution state. A write may send the complete cached
collection's SHA-256 revision as `relayArtifacts`. If the response contains
`unchangedArtifacts`, reuse the list only for the same Thread, Account and
matching revision. A mismatch on the server returns the entire list.
The default cancellation and decision responses remain available to older clients.

`POST /api/v1/threads/{id}/messages?view=compact` returns execution state
with the bounded recent transcript. Queue reads and writes with `view=versioned` include the
Thread's current `eventCount` so a poll or write response can reconcile with
newer queue events received through SSE.

`GET /api/v1/threads/{id}?view=workflow` returns the Thread's `id`,
`ownerUserId`, `status`, `workflowRuns`, and `activeWorkflowRunId` for
the Task Activities timeline. It uses the same ownership check as Thread
detail and reads the materialized Workflow state without loading the
transcript.

Thread message dispatch can return HTTP 409 with a structured `detail.code`.
`thread_run_active` means the thread already has an execution reservation.
`node_not_accepting_commands` means the Computer is online and its last command
poll is stale or its daemon is draining. `node_offline` indicates an unavailable Computer,
and `capacity_exhausted` indicates that admission found no execution capacity.
Reuse the original message ID and idempotency key when retrying the same send.
Accepted keyed sends keep their receipt in the Thread event log, so a replay
still acknowledges the original send after daemon run requests are pruned.
The response includes `messageRunRequestId` for that original send, even if the
Thread has since moved on to another run. If the response is lost, the
`user.message` event with the same `userMessageId` can also carry
`messageRunRequestId`. Older events may omit it. Never use the ID of a
different turn. Pass the original ID as `expectedRunRequestId` to
the cancellation endpoint to stop that request only. If it is no longer active,
the endpoint returns the current Thread without pausing its Queue or stopping a
different run. A send recorded before durable receipts were introduced can
return `409 message_receipt_unavailable` if its original run request is gone.

Queue `enqueue` and `import` actions retain `addressAgentIds` or
`addressTeamId` until dispatch, including when a message is promoted with
“Stop & send next”. A leading `@Agent` mention takes precedence over supplied Agent ids.
Replaying an accepted enqueue with the same ID and input uses its original receipt
even if the Agent roster has changed.
Omitting both targets addresses the room, as for legacy queued messages.
Targets are checked against current ownership, membership, and Placement at
dispatch; an unavailable target pauses the queue rather than selecting another.

Queue `remove` retains the most recently removed message and its next-message
anchor in `removed: { message, beforeId }`. `undo_remove` with that message's
`id` restores its text and recipient before the surviving anchor (or at the
end when that anchor is gone), then clears `removed`. Repeated undo requests
are harmless. The usual owner, active-thread, and 20-message limits apply;
a full queue keeps the undo record so it can be retried. Queue conflicts carry
stable `queue_full`, `queue_sending`, `queue_changed`, or `queue_thread_closed`
codes for localized client recovery messages.

The chat-service conversation list likewise returns the resolved owner's full
open threads. Ownership and archive filtering occur in storage before event
histories are loaded; neither list silently truncates records or replaces them
with summaries.

Admin token reporting at `GET /api/v1/admin/dashboard/tokens?tz=Asia/Shanghai`
uses the viewer's local calendar dates (UTC for a missing/invalid timezone).
Both `/admin/dashboard/sessions` and `/admin/dashboard/tokens` accept inclusive
`start=YYYY-MM-DD` and `end=YYYY-MM-DD` dates plus `tz`. They default to the
last seven calendar days including today. Explicit ranges require both dates
in order and may span at most 366 days. Alternatively, `all_time=true` returns
all retained history and cannot be combined with explicit dates. All-time
charts group histories over 90 days by month, or by year for ten years or
more; `bucketSize` identifies `day`, `month`, or `year`. Totals, chart buckets, and top users
are scoped to the same range; sessions use creation time and tokens use run
completion time. Computer and agent inventory remains current. `fresh` excludes cache
reads, and `unreportedRuns` identifies runtimes that completed without reporting
usage. The `runtimes` array groups the same retained ledger by runtime (`agent`,
including `null` for legacy unknown runtimes), with `runs`, `reportedRuns`,
`fresh`, and `cacheRead`. Runs without reported counts contribute to `runs`
but not token sums; these are retained ledger runs, not live executions.
Totals include retained usage after thread deletion. The backend groups
the ledger in storage and caches each reporting window briefly. See
[dashboard reporting storage and timezone behavior](guides/backend-operations.md#grouped-dashboard-token-metrics).

`GET /api/v1/admin/dashboard/agents` returns `{count}` for the current
fleet across Accounts. The count includes disabled Agents and excludes deleted
ones. The backend caches the aggregate for up to 30 seconds.
`GET /api/v1/admin/dashboard/work` accepts the same `start`, `end`, `tz`, and
`all_time` parameters and returns `{projects, tasks, conversations}`: current
live/archived Project inventory plus Projects created or active in the selected
range, live Task totals plus Tasks created in the range grouped by status and
Project vs standalone scope, and Thread counts split into Chats (Project vs
standalone conversations), Task runs, and Automation runs. Each aggregate is
computed in SQL without reading snapshots and cached per store for up to 30
seconds.
`GET /api/v1/admin/dashboard/sessions` includes the display name and handle
of each ranked User whose Account is still in the directory.
`GET /api/v1/admin/daemon-nodes?view=web` includes the owner label for
each Computer whose User is still in the directory. It supports in-memory
revalidation using `If-None-Match` and stays `no-store`. The browser reads
deleted managed Computers through `GET /api/v1/admin/managed-nodes?view=history`,
which filters for completed deletion and returns 20 records by default with
an optional `nextCursor`.

`PUT /api/v1/chat-integrations/{id}/project-bot` moves the Channel to the
owner's enabled Project or unbinds it when `projectId` is null. Send the
current Project ID and the destination's current Channel ID for that provider
as `expectedSourceProjectId` and `expectedDestinationChannelId`. Use null for
an empty slot. A mismatch returns 409 without changing either binding.
Refresh both Projects before confirming another move. Clients that omit
these fields get a check against the state read during the request.

Chat activation, health checks, and webhook-secret rotation are exclusive per
integration across PostgreSQL backend replicas. A conflicting operation, or a
`PATCH /api/v1/chat-integrations/{id}` changing `tenantId`, `config`,
`secrets`, or `status` during one, returns 409; retry after the active operation
finishes. Display-only edits and operations on other integrations can proceed.
Configuration and encrypted credentials are stored per integration. Public
metadata returns credential key names without decrypting values; settings and
runtime access decrypt only the selected or active integrations. See the
[migration 0117 rollout and rollback requirements](guides/backend-operations.md#per-integration-chat-configuration-and-credentials).

An explicit `POST /api/v1/tasks/{id}/runs` retries a plain blocked task after
checking that no dispatch claim or run request owns it. It records the status
change through task events. For an automation definition, Run now queues a fresh
capped firing once the previous occurrence is parked in review or blocked; the
previous run retains its history. A request while an occurrence is queued or running answers with that
occurrence (waking a queued one) and queues nothing, so it never starts a
second run later. Project/team/agent filters need an owner; an ownerless
automation may only use the other filters.
Automatic scheduling never reopens blocked tasks.

Thread collaboration inputs are semantic. `intent` is `accomplish`, `discuss`,
or `review`; omitting `addressAgentId` addresses the current room. Recovery
`kind` is `rerun` or `handoff`. The backend resolves membership, executor,
placement, and immutable round assignments; clients do not send those transport
details.

For ordinary group chat, start a Thread message with two to six @mentions.
The composer uses `intent: "discuss"` and `addressAgentIds` for existing
Threads, or `mode: "ask"` with assignments on `POST /agent-runs` for a
new Thread. No Team or deliberation settings are needed. Use text and
Agents running Codex, Claude or Pi on a Computer with tool-free report
support. The discussion never authorizes work.

In a Project Conversation, including the current Project Bot among the
addressed Agents selects coordination automatically. The backend records
`deliberation.coordinatorAgentId` and orders the bot first. For a roster
consisting entirely of enabled Project Agents, the API permits more than six
participants. The bot frames the question once. Groups of up to five other
Agents reply in sequence in the same round, with earlier findings visible
across groups. After all first turns, only the bot can request a follow-up
by leading with a participant's @name. Each answer returns to the bot.
After 12 follow-ups the bot has one closing turn. A bot recommendation
without a leading mention ends the discussion earlier. Missing replies
are flagged to the bot. The owner can preempt the closing turn by stopping
or queuing another message. Explicit structured discussions retain their
chosen moderator or arbiter.

To invite everyone for one question, the Project owner sends a text-only
`POST /threads/{id}/messages` with `intent: "discuss"` and
`addressAgentIds: ["@project-everyone"]`. This special address belongs in
the API field only. The server excludes disabled members. If more than five
peers qualify or any enabled participant is unavailable, HTTP 409
`discussion_confirmation_required` lists the bot, participants by ID,
groups and unavailable Agents with reasons. If the bot or all peers are
unavailable, `discussion_unavailable` stops the request.

After the owner confirms, resend with `confirmedDiscussionAgentIds`
containing the exact eligible Logical Agent IDs, including the bot. A
changed selection requires a fresh confirmation. The same field is required
for explicit groups over six participants on messages, queue entries and
new Agent runs. An explicitly addressed queued question in a bot discussion
uses only its new recipients. An unaddressed queued question goes to the bot.
A successful bot closing cannot be repeated via `summaryOfRoundId`. A
blocked closing can be retried by the same bot with the original question
and completed contributions.

In ordinary group chat without the bot, one Agent speaks at a time. Each
sees the preceding messages and can start
a reply with another participant's @name. Mentioned Agents who haven't
spoken yet go first. Everyone gets a turn before repeat speakers, and a
first turn also answers any pending mention for that Agent. The backend
schedules only participants in the frozen roster. Duplicate requests are
coalesced. Discussion ends when nobody requests another reply, or after
12 peer replies. The owner can pause or stop the conversation. Messages
sent during a discussion use the Thread queue. Pausing lets the current
speaker finish and holds queued messages until Resume. At the next turn,
including after recovery, queued messages take priority over automatic replies. Only the owner
can expand the roster by mentioning more Agents in a queued message.

The Thread detail and `session.completed` event carry an optional
`discussionEnd` for ordinary group chat. It identifies the `roundId`, the
`reason` (`natural`, `reply_limit` when a reply was still pending, or
`queued_message` when a queued message took priority), and `unanswered`,
the texts of outstanding direct mentions. Completion implies no consensus.
Stopping keeps the `cancelled` status and carries `reason: "stopped"` in
`discussionEnd` on the cancellation's `human.decision` event. A new round
clears the field. Older events may omit it.

To summarize the latest group chat, send a Thread message with
`intent: "discuss"`, a single original participant in `addressAgentIds`,
and `deliberation: {"summaryOfRoundId": "<roundId>"}`. The participant
receives the completed replies from that round in one tool-free run.
The request can be retried against the same source after a failed summary.
An unrelated or superseded round returns 409. No Task is created.

For the older structured discussion API, send `intent: "discuss"`, the participant
`addressAgentIds` (or a Team via `addressTeamId`), and `deliberation`.
When addressing a Team, include its selected participant IDs in
`deliberation.teamAgentIds` to reject a changed roster with 409.
Open discussion uses `{"mode":"open","arbiterAgentId":"…","maxRounds":2}`.
The moderator must be one of 2–6 eligible Codex, Claude or Pi Agents.
Participants take turns in roster order, first sharing opening views and
then replying. Each speaker sees earlier contributions from the first turn
onward. The moderator summarizes after the replies. Only validated positions and
evidence are shared between participants. Each turn receives the same bounded
excerpt of prior Thread messages and completed discussion summaries.
To repeat a discussion, send a new discussion message. Ordinary rerun and
resume requests for a discussion return 409. The two stages form one export with `opening` and `reply`
submissions and one decision. Omitting `mode` or using `"independent"` keeps
the independent ballot protocol (2–12 participants, 1–5 ballots).

The owner can send `PUT /threads/{id}/deliberations/{roundId}/pause` with
`{"paused":true}` to hold the next turn, or `{"paused":false}` to resume.
Active turns finish. The Thread remains running and projects
`discussionPaused` from `discussion.pause`. A stale or inactive round
returns 409. The usual Thread cancellation also stops a paused discussion.
Download the settled discussion at
`GET /threads/{id}/deliberations/{roundId}/export`.

Recovery returns the complete Thread by default. Pass `?view=compact` for the
current Thread state, execution phase, and recent transcript window. To page
earlier events, pass `before=<eventStart>` on the Thread transcript request.

A `kind: "rerun"` with `resume: true` continues the target agent's own runtime
conversation instead of starting over: daemons advertising `agent-resume` report
the CLI's conversation id as `runtimeSessionId` on `run.completed`/`run.failed`/
`run.cancelled` (stored on the run record), and the rerun's command state carries
it back as `resume_session_id`. Only Claude (`--resume`) and Codex
(`exec resume`) resume today; on an older daemon, or with no recorded
conversation, the rerun simply starts fresh, and a resume whose conversation is
gone falls back to a fresh run on the daemon. Ids are accepted only as plain
`[A-Za-z0-9_-]{8,128}` tokens because they return on a command line.

Use `/threads/{id}/recoveries` with `kind: "handoff"` to dispatch a receiving
logical agent. The legacy `/threads/{id}/handoffs` and handoff decisions under
`/threads/{id}/decisions` record session metadata only; they do not dispatch an
agent. A successful metadata response is not evidence that a receiver started.

For a Project Task or an Automation occurrence, Relay rechecks whether the
receiving Project Agent is enabled before publishing the start command. The
same check applies when Relay recovers a staged command. The receiver joins
the Thread when Relay publishes the command. If the receiver was
disabled or removed, Relay cancels the undelivered command and blocks the Task
with `project_agent_not_member`. You can rerun the Task with an eligible Agent
in the same Thread and workspace.

Rerun and Handoff preserve required independent review from the active
Build → Review round. The selected Agent takes the builder turn in action mode,
and a distinct eligible Project Agent reviews the result. If Relay cannot fill
the Reviewer slot, recovery returns `project_reviewer_required` before dispatch.

New rounds record `workScope`: `{ "kind": "thread" }` for thread contributions,
or `{ "kind": "task", "taskId": "..." }` for task executions. Recovery inherits
the active source round's scope, including task workspace checks. A successful
turn may omit its completion report. Explicit blockers still stop work.
New messages start thread-scoped work, even inside task-linked threads.
Links alone never grant task execution ownership. Legacy linked threads without
recorded scope return 409 `work_scope_required`; restart through the task run
endpoint to establish scope. Unlinked legacy threads remain recoverable.

New recovery manifests also freeze `sourceOwnership: { revision, roundId }`
from the source thread's `collaborationRevision` and `activeRoundId`. Admission
checks this token after obtaining the durable active-session reservation and
before recording the decision or receiver round. A replaced source returns 409
`collaboration_conflict` with `handoff_source_changed` in the message; retrying
that idempotency key preserves the rejection. Submit a new recovery after
reviewing the current round. Prepared retries may resume their own recorded
round, but cannot skip past a later round. Legacy prepared manifests without
the token remain replayable; this is not a task-wide or filesystem writer lock.

Thread completion does not update linked tasks without an explicitly scoped
task execution. Likewise, marking a task done only closes linked threads whose
current run request or active round belongs to that task. Routine-template and
reference links remain historical relationships.

Task-scoped work also reserves the task across threads and nodes: only one
daemon run request may be `prepared`, `running`, `dispatching`, or `finalizing`
for a non-null `taskId`. The database enforces this with
`uq_daemon_run_requests_active_task`; the local daemon store serializes creates
and transitions under its process-shared claim lock. One request may still
coordinate several assignments. Unscoped threads do not reserve reference-linked
tasks. A competing recovery returns 409 `collaboration_conflict` with
`task_ownership_conflict` in the message, without replacing the current request.

Database deployments must apply migration `20260913_0068` (`make backend-migrate`).
Pause admissions during deployment. If duplicate active owners already exist,
the migration stops without modifying runs; resolve them through normal lifecycle
operations and confirm writers have stopped before retrying. The constraint
releases when the request becomes terminal, and prevents stale requests from
reactivating over an active replacement. Cancellation intent is not proof that a
process exited.
Pre-delivery cancellation and terminal-session cleanup retain the reservation
when the current command has already been delivered, even if its lease expired.
Cancellation intent alone therefore does not release that delivered reservation;
daemon terminal-event handling remains a separate lifecycle step.
Delivered timeout and retirement stops follow the same rule. Their durable stop
intent is replayed after a publication crash and suppresses lease-expiry
redelivery. A late success acknowledges exit but cannot override that stop.
Terminal acknowledgements recovered after a crash preserve a terminal session's
human decision. Updated POSIX daemons wait for their execution process group to
exit; BoxLite failures wait for confirmed execution exit. An unconfirmable exit
retains ownership and may require operator recovery. Upgrade daemons as well as
backend replicas; escaped/unrelated writers and Windows process trees are not
covered by this guarantee.

New task execution requests also claim a monotonic task revision through
`task.execution.claimed`. Task records expose `executionOwner: { requestId,
revision }`; completion does not erase it. Task-scoped recovery captures
`sourceTaskRevision` in its frozen manifest. A superseded generation returns 409
`collaboration_conflict` with `task_ownership_changed`, including on idempotent
replay. Submit a new recovery after inspecting the current task.

Daemon-originated task status, activity, round/continuation, and workspace-wait
writes check that owner inside the task write transaction. Stale writes append
no task event; stale redispatch is refused even after a replacement finishes.
Round verdicts are recorded once per execution owner, so retrying closeout does
not spend the continuation budget again. Recovery repairs a partial thread/task
completion before retiring the execution request.
Prepared legacy requests use revision zero and cannot write over a versioned
owner. These are control-plane write fences, not filesystem/process leases or
restrictions on deliberate human edits. Upgrade all backend replicas together:
older backends do not enforce this guard. No additional schema migration is
needed for the ownership event and projection.
Manual and scheduler dispatch callbacks also check their claim, owner, and task
status under the task write lock, so delayed bookkeeping cannot reopen completed
work or overwrite a replacement's result.

New handoff rounds use `relay.handoff.context` version 4. The context freezes
the receiving assignment, source event boundary, current objective, directed
instruction, distinct original objective, Task requirements, records path,
workspace binding and `workspaceEvidence`. It omits the nested receipt and the
historical `runIds`, `artifactIds` and `missingRunIds` lists. Protected text
is limited to 16,000 characters, conversation context to 24,000 and the
serialized capture to 56,000. An oversized request is refused before admission.
Retries reuse the captured context. Versions 1–3 remain readable, including
the version 1 receipt required for versions 2 and 3.

For substantial work, Agents maintain one `HANDOFF.md` in the Thread Records
directory. Automation occurrences share the Automation's notes. The current
request and directed handoff instruction reach the Agent together. A recovery
keeps bounded user instructions and uses the latest eligible Agent report only
when its run has no recorded notes. Historical handoff instructions are not
replayed as new requests.

The backend automatically captures up to 24 source-run workspace artifacts,
prioritizing the notes. Hashes identify stored bytes when available. The
receiver sees the work requirements. The record API returns historical
`HANDOFF.json` as raw text without parsing or computing claims. Neither file authorizes a transition or proves acceptance.

Versions 3 and 4 require the daemon's `handoff-validation` capability. The backend
binds `run.start.handoffValidation` (`relay.handoff.validation` version 1) to the
context's receiving assignment, workspace layout/subpath, and artifact references.
A daemon without the capability fails the handoff without publishing a command.
Upgrade all dispatch workers before admitting version 4 handoffs. Older
workers reject unknown context versions. Drain version 4 handoffs before rollback.
Previously prepared version 1/2 contexts retain their original behavior.

The daemon validates under its physical workspace gate, before receiver
preparation, control-file cleanup, or `run.executing`. Thread, task, project,
and node-root runs all participate in the gate. Recorded hashes must match
bounded regular files (2 MiB per file, at most 24 references). Changed, missing,
oversized, or unsafe files stop the command with `handoff_validation_failed`.
Relative-path traversal and symlinks are rejected; no file contents or host paths
are returned in the failure. Nothing is restored or overwritten. Review changed
work before requesting a new run; replaying the same context cannot bless drift.

Null hashes and absent notes remain explicitly unverified, not successful
whole-workspace verification. The receiver prompt records matched/unavailable
counts and partial coverage. The gate coordinates upgraded Relay writers, not
external tools or older daemons that do not acquire it; this is not a hostile-host
sandbox or a Git-tree attestation.

`collaboration.delivery` SSE events carry `roundId`, `assignmentId`, `runId`, and
`status` (`queued` or `running`). `agent.started` alone means the backend staged
an attempt. Daemons acknowledge requested execution with the lease-bound
`run.executing` event; old daemons may instead establish execution through output.

## Projects

`GET /api/v1/projects` returns the current user's active and archived
projects so historical project threads keep their original grouping.
`?view=index` supplies the Projects rail with IDs, names, status, versions,
and member counts. The selected Project can load its roster and setup
indicators through `GET /api/v1/projects/{id}?view=directory`.
The owner’s directory rows include `feishuIntegrationId` and
`telegramIntegrationId` when the Project Bot has selected those channels.
The full detail route supplies context, pending suggestions, and Agent instructions.
The Dashboard reads the private bot from the Project's `botAgent` field.
Creating a
project binds an immutable stable Computer identity and creates one shared
workspace subpath for every task conversation in that project:

```text
POST /api/v1/projects
{
  "name": "Relay GA",
  "daemonNodeId": "computer-node-id",
  "members": [{
    "agentId": "agent-id",
    "instructions": "Optional project-only instructions"
  }]
}

GET    /api/v1/projects/{id}
PATCH  /api/v1/projects/{id}     { expectedVersion, name?, description?, goal?, context?, members?, enabled?, setupResolution?, resolveContextSuggestions? }
POST   /api/v1/projects/{id}/archive?expectedVersion={version}
POST   /api/v1/projects/{id}/unarchive?expectedVersion={version}
DELETE /api/v1/projects/{id}?expectedVersion={version}
GET    /api/v1/projects/{id}/workspace/files?path={relativePath}
GET    /api/v1/projects/{id}/workspace/file?path={relativePath}
POST   /api/v1/projects/workspace-check { daemonNodeId, workspaceHostPath }
```

Creating a project may include an optional absolute `workspaceHostPath` on the
selected Computer to use an existing directory. Omit it or leave it blank to
create the usual `projects/{id}` workspace. Linking requires a live daemon with
`project-links`; the daemon validates the directory against its local
`RELAY_DAEMON_PROJECT_ROOTS` (path-delimited absolute roots, defaulting to the
user's home in direct-run mode and none under BoxLite). Relay's workspace root
and private state cannot overlap the linked directory. Refusals return 422 with
`detail: { code: "project_workspace_<reason>", message }`.
`POST /projects/workspace-check` validates without creating a link and returns
`{ workspaceHostPath }` with the canonical directory path. If the selected
Computer detects an existing `.relay` directory inside that folder, the response
also includes `hasRelayDirectory: true`. The create drawer uses this flag to
ask for confirmation before linking the folder. Linked projects store
that canonical path and a `links/{id}` workspace subpath; both are immutable.
Runs and live file operations require link support, including at command
delivery if a daemon's capabilities change after queueing.

The selected Computer must advertise `project-workspaces`; every enabled member
must be an enabled agent with an active placement on that Computer. A project
may start with an empty roster. A bot is optional regardless of roster size.
A project has at most 32 members. Names are limited to 120
characters and optional project instructions to 12,002 characters. Updates use optimistic versions; stale writes
return `project_version_conflict`. Duplicate live names return
`project_name_taken`. Existing members that lose readiness may still be edited,
disabled or removed. Adding or reactivating a member requires readiness. Execution validates the selected members again.

Project responses display each Agent's profile `defaultRole` as `role` and
include its `roleLevel` when set. The response derives `responsibilities` from
the Agent's role. Send only optional `instructions` for Project-specific guidance.
Legacy custom responsibilities are prepended to instructions on read or write. Project writes accept
older `role` and `roleLevel` fields for compatibility and derive the values
from the Agent profile. Profile changes apply to existing Project memberships
and new rounds. Admitted rounds keep their recorded assignments.

A project task with `assignedAgentId` runs only that enabled project member.
Without an explicit assignee it runs eligible workers in roster order.

Archiving is a soft delete. Archived and disabled projects reject new tasks,
threads, user task mutations, starts, and routine promotion. Schedules do not
advance while the project is closed. Historical tasks, threads, events, and
workspace files remain readable; already admitted runs can finish and record
results. Project settings can re-enable a disabled project or unarchive an
archived project. Unarchiving requires the owner and current `expectedVersion`,
preserves the project's fields and roster, and sets it enabled. A live project
with the same owner and name causes a 409 `project_name_taken` response.
Use `POST /projects/{id}/archive` to archive; `DELETE` now permanently deletes.
Deletion requires the project owner and its current `expectedVersion`, including
for an archived project. It removes the project, roster, tasks (including routines
and occurrences), threads, their event histories and stored artifacts. Links from
other tasks and chat conversation bindings to the deleted threads are removed.
Task prerequisite links, project task-number counters, automation state, webhook
secrets, and queued events for the deleted work are removed in the same database
transaction. Related notifications are cleared from the inbox. Both full and
summary task lists exclude legacy tasks whose project no longer exists, before
applying their limit.
Shared agents and the Computer remain. Normal thread-deletion audit records and
historical usage accounting retain their existing retention policy.

Deletion returns `{ deletedProjectId, workspaceCleanup: "queued", cleanupCommandId }`.
If the owning Computer has an older daemon, deletion succeeds with
`workspaceCleanup: "waiting_for_upgrade"`. Cleanup stays durable and is withheld
from daemons until they advertise `project-workspace-delete`; updating and
reconnecting the Computer completes file removal. A missing Computer registration
returns `409 project_cleanup_unavailable`. Active execution or dispatch claims
return `409 project_execution_active` without deleting any records. Database
records are deleted atomically. Workspace cleanup is durable and runs when that
Computer polls, including after an offline interval; I/O failures or lost
acknowledgements leave the command eligible for retry. Local command storage
additionally refuses delivery if the project still exists after a rollback.
The daemon removes only `projects/{projectId}` and refuses symlink or escaping
roots. Older daemons must be updated before pending files can be removed.

Execution checks include the project's threads and threads linked to its
non-deleted tasks, even when those threads are outside the project. Already-deleted
tasks do not block removal through their retained links. A refusal names blocking
`sessionIds` and `taskIds`; the web UI shows loaded thread names, falling back to
task titles. Deletion also records the owner's assertion for linked executions
that Relay already allows them to report gone, using the normal thread-deletion
reconciliation path. Threads outside the project survive this reconciliation.

Deleting a linked project keeps the existing directory and returns
`workspaceCleanup: "kept", cleanupCommandId: null`. It queues no file deletion
and does not require the Computer to be registered or online. The same active
execution and ownership checks still apply.

Users with active projects cannot be soft-deleted. After all their projects
are archived, user soft deletion is allowed and retains the project history.

Project workspace reads address the persistent shared project root directly;
they do not require a Thread. They are live-only and return
`placement-unavailable` when the bound Computer is offline or lacks
`workspace-read-shared`. `GET /api/v1/workspace/brief?projectId={id}` returns
that project's recent Threads, active Tasks, active runs, artifacts, and bound
Computer. `projectId`, `agentId`, and `teamId` brief selectors are mutually
exclusive. The first page contains up to 20 Threads, 10 active Tasks, and
12 artifacts. The metrics count the full scope. Pass `threadLimit` (1–100)
to adjust the Thread page size and `threadCursor=nextThreadCursor` to read
older Threads.

The Agent and Team Activities tabs use `GET /api/v1/workspace/brief?view=activity`
with the same scope selectors. The browser passes `threadLimit=20` to receive
the newest Thread page, active runs, up to ten active Tasks, and a
`nextThreadCursor` when older Threads exist. Requests with `threadCursor`
return only the older Thread page and its next cursor. Thread limits are
clamped to 1–100 and default to 20. An unchanged projection returns `304` after the access check
when the request carries its ETag.

Projects and Tasks are separate browser destinations. `/projects` opens the
project directory; `/projects/{id}` opens Dashboard, and `?tab=tasks` opens the
project's Tasks tab with its board/list views. `?tab=automations` lists the
project's automations and creates new ones with that project fixed.
`?tab=automations&automation={automationId}` opens its record within the project;
`&run={runId}` opens an occurrence, and `recordTab` selects the record section.
Closing a record returns to the project list with its filters preserved. Archived
or disabled projects offer no automation creation or dispatch actions. `?task={taskId}` opens a task
record over that project; `recordTab` selects a section of that record.

`/tasks` is a list-only table across projects, grouped by project, status,
assignee, or no grouping (`?group=`). Its queue rail selects `needs_me`,
`untriaged`, `blocked`, `running`, `overdue`, `open` (default), or `done`, or `cancelled`
(`?queue=`). `?project={id}` is a filter, not a separate project workspace.
Deleted tasks and routine templates are excluded; routine runs remain visible.
Archived projects are hidden unless explicitly selected. `/tasks/{taskId}`
opens a record drawer; `?tab=definition` and `?tab=files` select its sections.
Old `/backlog` and `/issues` paths and record/thread deep links continue to resolve.

A task without a Project or Computer is intake: it cannot receive an agent or team,
become Ready, create a thread, be picked up, or start. These requests return
409 `issue_needs_project`. The scheduler and agent claim paths also hold legacy
projectless work. Routine templates and their `sourceRoutineId` runs are exempt;
clients cannot create a routine run by supplying `sourceRoutineId` to POST.

`PATCH /api/v1/tasks/{id}` with `projectId` moves unstarted intake, Computer tasks,
or Project tasks into an enabled project owned by the same user and records
`task.project_set`. The event removes the old Computer scope and assigns the
destination project's next task number. An assignment
may accompany the move. Project Tasks and Automations can select only enabled
Project Agents; a selected Team must consist entirely of enabled Project Agents
on the Project's Computer. Creation, assignment updates, and dispatch enforce
this rule (`project_agent_not_member` / `project_team_not_member`).
Project membership cannot be cleared. Work with linked threads, execution
history, a bound workspace, routines, and routine runs cannot be moved.
Prerequisite links in either direction must be removed before a project change.
The editor clears the previous Agent or Workflow selection when changing projects.
Clearing a legacy intake
assignment is allowed and returns Ready intake to Backlog.

Every task carries `number` and `numberScope`, assigned by the backend (never
accepted on create or PATCH). A project's issues count within the project
(`project:{id}`); a user's other issues (`issue:{userId}`) and their
automations (`automation:{userId}`) count separately. A move into a project
takes that project's next number; numbers are never reused. Clients display
`#{number}` for an issue and `AUTO-{number}` for an automation, and link it to
the record; the `id` stays the key in every URL and request.

Task/thread creation accepts `projectId`. Project dispatch rejects Computer,
team, or non-member overrides; the backend resolves the fixed roster and the
current daemon instance for the project's stable Computer identity.

### Project brief, agent-drafted setup, and context suggestions

A project carries a brief every run in it reads: `description`, a one-line
`goal` (280 characters), and a markdown `context` (8,000 characters) of
standing conventions, constraints, and definition of done. Changing `context`
bumps `contextRevision`. The round's pinned project snapshot carries the brief;
the backend renders it, with the enabled crew, into the agent's `[Project]`
prompt section (`projects/context.py`), and a daemon mirrors it to
`.relay/PROJECT.md` in the project workspace for that run.

```text
GET  /api/v1/projects/{id}/setup   → { setup, candidates }
POST /api/v1/projects/{id}/setup   { mode?, intent?, agentId?, revise? } → 202 { project, threadId }
```

The create drawer offers a fresh project (a new workspace) or an existing
project (a Linked Directory). Existing projects require a folder and are
configured manually; setup and refinement drafts are unavailable, but plan
drafts (`mode: "plan"`) are not. `POST …/setup` rejects a setup draft for a
linked project with `project_setup_fresh_only` (409).

The Project Owner can request a Task plan with `mode: "plan"` once the Project
has a Project Bot.
For a new plan, an omitted or blank `intent` uses the Project Goal and
Description. Setup drafts and revisions require an explicit `intent`.

Setup first creates a project task for drafting, then immediately runs it in a
linked thread. The proposed brief, roster, and work are applied only after
the owner reviews them. The generated name replaces the provisional project name
when drafting finishes, unless the owner renamed it during drafting. A name
collision preserves the provisional name and keeps the proposal for review.
The drafter is any owner agent placed on
that computer (the project-task admission rule), defaulting to the project's
lead, then a planner. `revise: true` drafts again in the same thread from the
last proposal and the owner's note. The run writes
`.relay/project-setup-<runId>.json`; a daemon advertising `project-setup` reports it as
`projectSetup` on `run.completed`, and the backend holds it to the shape the
PATCH accepts (`projects/setup.py`). `project.setup.state` moves
`drafting` → `proposed` or `failed`. A PATCH saves the accepted name, brief,
and roster. Include `setupResolution: "applied"` in the PATCH when applying
without Tasks. Use `setupResolution: "dismissed"` to dismiss the draft.
`GET …/setup` marks each proposed member with an `issue`
(`agent_not_found`, `agent_wrong_owner`, `agent_disabled`,
`agent_off_computer`) when Apply would refuse it. Errors:
`project_setup_unsupported` (daemon too old), `project_setup_no_agents`,
`project_setup_in_progress`, `project_setup_not_proposed`,
`project_computer_offline`.

Each draft has a `draftId` pinned in its round manifest. Setup transitions
check the current draft and state inside the project mutation, so a late
result cannot reopen a dismissed setup or replace a newer draft. Definitive
failures before daemon delivery also close the draft as `failed` and delete
its unstarted task. Each revision creates a new drafting task while reusing
the setup thread, and closes the replaced draft's task as `done`; applying or
dismissing a proposal closes its task the same way.

`POST /api/v1/projects/{id}/setup/tasks` creates the selected proposal tasks
with their Prerequisites in Backlog. The same transaction marks the draft as
`applied` for either mode and closes the drafting Task. A retry returns the
same Tasks. The owner starts each Task separately through the Task controls.

A project run's round result may carry up to three `contextSuggestions`
(`{ text, evidence? }`). They are kept, attributed to their run, on
`project.contextSuggestions` (at most 20 pending, de-duplicated against the
context) and never change the context on their own. A PATCH with
`resolveContextSuggestions: [id…]` removes adopted or dismissed suggestions,
normally alongside the edited `context`.

## Daemon node workspace reads

Generated artifact downloads under
`GET /api/v1/threads/{threadId}/artifacts/{artifactId}` serve the stored daemon
snapshot as an attachment with a restrictive content security policy. The backend
never reads a daemon workspace path from its own filesystem. An artifact without
a content snapshot returns 404; live workspace browsing remains available through
the owning daemon. Older daemons must report generated files and their content to
make new downloadable snapshots available.

The daemon budgets inline snapshots against a 3 MiB serialized completion
payload, including Base64 expansion. Files omitted to meet that budget keep
their metadata with `snapshotSkipped: "too-large"`. If a server returns 413,
the daemon retries the same outcome without inline snapshots or the fallback
transcript. If that is still too large, it retains the durable completion for
retry rather than replacing a successful run with a failure.

The legacy unscoped computer-root file routes return 403 for authenticated
admins. A Computer can contain several Users' private work, so hardware
administration does not authorize browsing its storage root. Open files through
the owning Task, Thread, or Project workspace routes instead.

```text
GET /api/v1/admin/daemon-nodes/{nodeId}/workspace/files
GET /api/v1/admin/daemon-nodes/{nodeId}/workspace/file
```

Default agents a connecting computer offers its signed-in user. An offer lists
a live computer's ready runtimes that have never had an agent there and were
not declined; accepting creates one agent per runtime (named after it, role
`implementer`, placed on the computer), declining is kept with the account's
onboarding choices (`declinedDefaultAgents`). Both take
`{"computerId": "...", "executorKinds": ["claude", ...]}`; a runtime already
answered is skipped, so a repeated accept creates nothing.

```text
GET    /api/v1/agents/default-offers          -> {"offers": [{computerId, computerName, executorKinds}]}
POST   /api/v1/agents/default-offers/accept   -> 201 {"agents": [...]}
POST   /api/v1/agents/default-offers/decline  -> {"ok": true}
```

The signed-in browser uses `GET /api/v1/agents?include=default-offers` to
receive `defaultAgentOffers` alongside `agents`, using the same Computer
inventory and Agent records for both. The standalone offer read also remains
available.

Admin logical-agent and placement management:

```text
GET    /api/v1/admin/agents
POST   /api/v1/admin/agents
GET    /api/v1/admin/agents/{agentId}
PATCH  /api/v1/admin/agents/{agentId}
DELETE /api/v1/admin/agents/{agentId}
GET    /api/v1/admin/agent-placements?agentId=&nodeId=
POST   /api/v1/admin/agents/{agentId}/placements
PATCH  /api/v1/admin/agent-placements/{placementId}
DELETE /api/v1/admin/agent-placements/{placementId}
POST   /api/v1/agent-runs
```

Daemon runtimes renew their backend-advertised liveness lease independently of
command polling:

```text
POST /api/v1/daemon-nodes/{id}/heartbeat
```

The request is authenticated with the daemon node token and may include
`activeCommandLeases` so liveness and delivery ownership renew together.
`leaseSeconds` requests the same command lease used by polling: 1–3600 seconds,
with a 60-second default for older clients. Invalid, nonfinite, or out-of-range
values return 400. Updated daemons send their configured lease on every heartbeat.
An optional `state` of `ready`, `draining`, or `stopped` is accepted (anything
else is 400): `draining` keeps the node online for its running agents but marks
it as no longer taking work, and `stopped` is the graceful exit, replacing the
`stopped` registration for daemons that know the backend accepts it. The
response's `heartbeat` carries `intervalMs`, `timeoutMs`, and `features`
(`poll-liveness`: an open command poll already renews liveness and leases, so
the daemon may skip beats while one is in flight; `state`: the body may carry
`state`). Node records report `online` (a fresh heartbeat) and separately
`dispatchable` (online, and its last command poll is fresh or it has not polled
yet), with `lastSeenAgeMs` and `lastPollAgeMs`; dispatch admits only
dispatchable nodes, so a daemon whose heartbeat works while its poll fails is
never handed work it cannot take.

New computers must enroll before registration. An authenticated admin may also
register a new computer; anonymous registration cannot create an ownerless node.
Event payload validation returns 400, authorization failures return 401, deleted
nodes return 410, and unknown nodes return 404. Unexpected event-processing
failures return 503 for transient database errors and 500 for other ingest
failures. Both are retryable. Durable output and terminal events are retained
in quarantine after permanent 4xx rejection; 408, 429, network errors, and 5xx
responses remain retryable indefinitely.

`GET /api/v1/daemon-nodes/{id}/auth-check` validates the daemon's runtime bearer
token and returns `{ "sandboxId": "<id>", "authenticated": true }`. It does not
register the node, renew liveness, or change its status. Invalid tokens and
unknown/deleted nodes return 401. Doctor and personal-computer setup require
this endpoint; update the backend before distributing the updated daemon client.

`GET /api/v1/daemon-nodes/{id}/commands` returns `commands` plus a `heartbeat`
observation containing `observedAt` and matching `commandLeases`, and
`processingMs` measuring server-side poll processing (including long-poll
waiting). Daemons subtract transport time from each observed remaining lease,
excluding `processingMs` from that transport estimate. An empty successful poll
without matching lease evidence does not confirm execution ownership.
Delivered `run.start` commands are never redelivered solely because their lease
expired. Their original terminal evidence remains valid until settled; cancels
and workspace reads continue to use retryable delivery leases.

For peers advertising `durable-reports`, an unacknowledged delivery is retried
with the same command ID, lease ID, and attempt. An explicit active-command
lease observation acknowledges delivery. `admitRuns=false` suppresses new
starts while still returning cancellation/control commands.

Updated event uploads set `X-Relay-Report-Id` (64 lowercase hex characters) and
`X-Relay-Report-Digest` (SHA-256 of the exact request bytes). A successful
`POST /api/v1/daemon-nodes/{id}/events` echoes both only after effects and the
receipt commit together. Reusing an identity with a different digest returns
409; a missing output predecessor returns retryable 503 with `Retry-After`.
For terminal reports, acceptance commits command exit evidence; workflow
finalization runs after that commit and retries separately if needed.

Apply migration `20261110_0123` before deploying acknowledgement recovery.
Payload-bound receipts are retained independently of command/run/thread history.
An authenticated node can therefore retry an identical accepted report after
history pruning or thread deletion and receive its original acknowledgement
without reapplying effects. Receipt lookup still requires the issuing node,
command/report identity, and exact digest. Only small identity/digest records
persist; retired command payloads continue to follow retention. Downgrading
0123 deletes orphan receipts before restoring the former cascading foreign key.

Terminal reports (`run.completed`, `run.failed`, `run.cancelled`) may include
`lastOutputSequence`, the last captured output sequence still awaiting replay
(`-1` when none remains). With durable receipts, command ownership and run
history are exempt from age/count pruning until the accepted contiguous output
cursor reaches that sequence. Older durable reports without this field remain
protected conservatively, since terminal acceptance alone cannot prove that all
output arrived. Other terminal history continues to follow normal retention.
`run.completed` also preserves a validated `roundResultRejected.reason` when
the daemon found a verdict file but refused it, so the task can explain why.

`POST /api/v1/daemon-nodes/{id}/reports` accepts 1–50 replay records as
`{reports: [{id, digest, body}]}`, where `body` is the exact JSON string whose
bytes were hashed. The response is `{receipts: [{id, digest, status}]}`;
HTTP 200 alone does not acknowledge any individual report. Output sequences
for one run commit as a group; an unexpected group failure rolls them back
and returns individual 500 statuses without starving unrelated groups.

When the heartbeat advertises `report-receipt-release` (migration
`20261206_0142`), a daemon can send `X-Relay-Receipt-Release: 1` to opt in.
A verified acknowledgement may include its receipt generation in
`X-Relay-Receipt-Token` for single events or `releaseToken` for batch
receipts. After durably removing its local record from replay, the daemon can
send up to 50 `releases: [{commandId, id, token}]` to the same `/reports`
endpoint, by itself or alongside reports. The backend retires only matching
receipts for the authenticated Computer and returns `released: true` after
commit. Retrying a release of the same generation is safe.

### Personal Computer load

When the backend advertises `computer-load` in heartbeat features, Relay
Daemon 0.1.73 or later sends `POST /api/v1/daemon-nodes/{id}/load` with its
runtime bearer credential. Only an owned user device can report. The body
contains `cpuPercent` (finite, 0–100), `usedBytes` and `totalBytes`
(safe integers, 0 ≤ used ≤ total, total positive). Starting with 0.1.79,
the Daemon may include a boolean `memoryPressure` when the backend also
advertises `memory-pressure`. The response is
`{"ok": true}`. Reports never renew liveness or leases. Failed intervals
are dropped without replay.

On macOS, Linux and Windows the Daemon samples Node OS counters every five
seconds. When no owner has requested live readings in the last 30 seconds,
a successful load response may include `X-Relay-Load-Idle: 1`. From 0.1.78
the Daemon skips one upload after a fast idle response. It still samples
locally and checks again on the next upload. A visible page restores the
usual cadence on that upload. A slow response or failure cancels the skip.
CPU is the non-idle share of the change in summed logical CPU
times (user, nice, sys, idle, irq). The first reading, changed CPU count,
counter reset or missing interval produces no sample. From 0.1.79, macOS
estimates used RAM from anonymous pages less purgeable pages, wired pages
and physical compressor pages. Linux subtracts MemAvailable from total RAM.
Windows and failed probes use total minus free. The memory warning follows
macOS warning or critical pressure, or Linux memory PSI when the ten-second
average for stalls affecting at least one task reaches 1%. Without a pressure
signal the card retains its percentage thresholds. The UI uses 1,073,741,824 bytes per GB.

`GET /api/v1/computer-loads` requires the owner's Account session and returns
`{"loads": {}}` keyed by online personal node ID. Values contain the same
reported fields plus `ageMs` since server receipt. The visible Computers page
requests it every five seconds with caching disabled. Missing or expired
readings have no numeric fallback. Each replica keeps only the latest
reading per owner and node in RAM for 15 seconds (4,096 entries maximum).
PostgreSQL replicas exchange transient notifications on the existing
control plane channel. SQLite supports a single process. No sample enters
a table, event, replay queue or browser storage. A missed notification is
replaced by the next report.

### Transport diagnostics

`POST /api/v1/daemon-nodes/{id}/transport` accepts bounded, token-authenticated
transport diagnostics. `GET` on the same path requires the personal Computer's
owner or an admin for shared hardware. Snapshots include queue bytes, pending
and quarantined counts, acknowledged positions, affected run IDs, incident
identity/causes, and whether durable receipts were negotiated. They contain
neither credentials nor raw output. The `computer_transport` notification
updates one incident brief through recovery without resetting read/clear state.
`GET /api/v1/daemon-nodes?view=web` includes a compact `transport` reading
for signed-in owners whose Computer has reported diagnostics. The browser view
carries observation timestamps and liveness flags, so idle age counters do
not invalidate its ETag.

The signed-in Computer owner also receives `agentDetails[agent].subscriptionUsage`
when the daemon can read the provider account's allowance. Each reading has a
`checkedAt` timestamp and windows with `minutes`, `usedPercent`, and an optional
`resetsAt` timestamp or model `group`. The daemon checks usage during runtime
discovery and on runtime refresh. Periodic checks retain the previous reading
for busy runtimes and retry once those runtimes are idle. A manual refresh
waits for running work to finish before acknowledging a full check.
For Antigravity, the daemon matches known quota groups to the model catalog
from the same check. If the catalog is unavailable, it keeps the provider's
groups. Provider credentials stay on the Computer.

For a failed Agent Runtime check, `agentDetails[agent].detail` may include the
original diagnostic and `failureReason` may identify a specific cause such as
`subscription_unavailable`, `login_required`, or `network_error`. These fields
describe the check. A missing subscription usage reading does not indicate a
failed check or an inactive subscription.

An owner can `POST /api/v1/daemon-nodes/{id}/report-cleanup` with
`{action: "preview"}` to request live counts from a Computer advertising
`report-cleanup`. It returns HTTP 202 with `{commandId}`. Poll
`GET /api/v1/daemon-nodes/{id}/report-cleanup/{commandId}` for its status and
result. A `ready` result includes the retained `pending` count, the
`quarantined` subset and an opaque `revision`. To discard, post
`{action: "discard", scope, revision, acknowledgeOutputLoss: true}`, where
`scope` is `"quarantined"` or `"all"`. Cleanup checks the revision against the
live queue before touching reports. A `discarded` result includes the number
discarded and the remaining counts. If the queue changed, request a new
preview before confirming again. Pending requests expire if they cannot start
within 30 seconds.

Managed-node retry creates an attempt with `replaceActive: true`; draining
patches `desiredState` to `stopped`. `tasks/claim-next` is retired and has no v1
operation.

Resource creation returns `201`. Runs, cancellations, and provisioning that are
queued return `202`. A synchronous deletion returns `200` when it returns a
representation and `204` otherwise.

## Shared skills

Catalog routes require an authenticated user. Visibility is `private` (the
default) or `public`. Private skills can be viewed and used only by their
owner; public skills can be browsed, previewed, downloaded, and assigned by
all signed-in users. Only the publisher can edit, revise, change visibility,
or delete a skill. Each user can grant only to their own Logical Agents.
Changing a publication back to private blocks other users from reading it
and excludes it from their subsequent runs, even with an existing grant.
The retired `org` visibility is migrated to `public` by `20261112_0124`;
`org` assignment targets remain administrator-only delivery scopes.

| Method and path under `/api/v1` | Request / result |
| :- | :- |
| `GET /agents/{agent_id}/invocable-skills?project_id={id}` | Available catalog skills for the caller's Agent, including explicit assignments. Returns `{skills: [{slug, description}]}`. Project scope is optional. |
| `GET /agent-skill-options?agent_id={id}` | Visible rules by Skill ID for the caller's Agent. Omit the ID for creation. Only editable default rules expose an assignment ID. |
| `PUT /agents/{agent_id}/skills/{skill_id}` | Ensure an optional, stable, implicit Agent assignment. Conflicting rules return 409. |
| `DELETE /agents/{agent_id}/skills/{skill_id}/{assignment_id}` | Remove the caller's matching default assignment. Advanced rules are protected. |
| `GET /skills` | `{skills}` with the caller's effective granted-agent counts and IDs, `grantedToAllAgents`, and `userAssignmentId` |
| `POST /skills` | Metadata plus `files: [{path, contentBase64}]`; returns the created skill |
| `GET /skills/{id}` | Skill, revision history, file manifest, and caller-owned granted agent IDs. The manifest uses `channel=latest` by default and accepts `channel=stable`. Optional `revision_limit` (1–50) bounds the history and returns `nextRevisionBefore`. |
| `GET /skills/{id}/revisions?before={revision}&limit=10` | Older revisions below the exclusive revision number, with `nextRevisionBefore` or `null` |
| `PATCH /skills/{id}` | `displayName`, `description`, or `visibility` |
| `DELETE /skills/{id}` | Soft deletion; returns 204 |
| `POST /skills/{id}/revisions` | `files` and optional `note`; creates an immutable revision |
| `POST /skills/import` | GitHub `url`, optional `ref` (HEAD), `subpath`; a directory imports one Skill, empty/omitted discovers all |
| `POST /skills/{id}/import` | Re-import the saved Git source as a new revision |
| `POST /skills/{id}/grants` | `agentIds`, optional `pin`: `"latest"` or `{revisionId}` |
| `DELETE /skills/{id}/grants/{agentId}` | Revoke a grant, including a dangling grant; returns 204 |

Both catalog and detail return `grantedAgentCount` and `grantedAgentIds` for
the caller's own Agents, resolving organization, user, team, and Agent assignment
precedence alongside legacy direct grants. Project-only assignments are excluded.
`grantedToAllAgents` indicates an automatic user or organization scope covering
all current Agents (including when the User has none). A more specific explicit
or suggested assignment can exclude an Agent and makes this flag false.
`userAssignmentId` identifies the caller's automatic user assignment, or is null;
removing it preserves other assignment scopes and legacy grants.
Detail also returns `legacyGrantedAgentIds` so clients can distinguish revocable
legacy grants from inherited assignments.

Bundles require a root `SKILL.md` with YAML `name` and `description`.
Limits are 300 regular files, 1 MiB per file, and 4 MiB per revision. Paths must
be safe relative paths of at most 512 characters, with components of at most
255 characters. Skill slugs also have a 512-character limit. Invalid input
returns 422; size limits return 413.
Publishing and revision creation return 201.

Imports support public GitHub repositories over HTTPS, without redirects.
Admin organization settings expose `skillImportAllowedHosts`, initially
`["github.com"]`; adding a host does not add another Git provider implementation.
DNS, download, and archive processing share a 30-second deadline.
Links and special files within the selected Skill subpath are rejected; those
outside it are ignored and never followed. Path traversal, multiple archive
roots, and archive size and entry limits are checked across the whole archive.
An empty or omitted `subpath` downloads the archive once and discovers up to
100 Skill directories. Names and descriptions come from each `SKILL.md`;
optional `namespace` and `visibility` apply to every entry. A Skill directory's
nested example manifests remain assets of that Skill, not separate publications.
The response is `{skills: SkillRecord[], failed: [{subpath, code}]}`. Valid
entries are published; invalid bundles and existing owner/name collisions are
reported per directory. The response status is 201 when anything was created,
otherwise 200. No manifests returns 422 `no-skills-found`; over 100 Skills returns
413 `too-many-skills`. Database writes roll back together on infrastructure
failures. Every publication saves its own source subpath for later re-imports.
An explicit `subpath` retains the single-record response. Its name may be
omitted to use the manifest name; a supplied name must match it.
Source directory selectors preserve Unicode and punctuation such as `+` and
`@` across discovery, explicit import, and re-import. Absolute paths, traversal,
backslashes, control characters, and invalid Unicode surrogates are rejected.

Start a Thread message (after any leading Agent mentions) or a Task description
with one or more whitespace-separated Skill slugs prefixed by `$`, such as
`$team/review $check Inspect the diff`.
These skills are required for the round or for each execution of that Task.
Every recipient must have access. This preserves revision pins and does not
modify assignments. Missing or revoked skills block delivery. A queued message
requiring skills starts a new round even when sent immediately. Imported GitHub
issue bodies do not request skills. A leading `/review` is plain text.
Update previously saved Task descriptions that rely on the old prefix before
their next run.

Grants resolve at dispatch time. Revocation takes effect on the next run;
running commands keep their captured manifests. Generic agent creation and
patching cannot write `skillPolicy`. Agents that have never used managed grants
retain normal skill discovery. An explicitly managed empty grant set stays
empty for managed delivery.

Daemons advertising `agent-skills` receive a versioned `skills` manifest on
`run.start`. `GET /daemon-nodes/{id}/skill-blobs/{sha256}?commandId=...` requires
the node bearer token and an active dispatched command containing that digest.
Skipped skills produce a persisted `system.notice` in the thread, including
when an older daemon cannot deliver them.

Agent responses merge node inventory with effective managed assignments outside
a Project and legacy direct grants in `skills`. Catalog entries include
`skillId`, `pin`, `available`, and an optional failure `reason`. Scoped entries
also include `assignmentId` and `inherited`; `inherited: true` means the
assignment belongs to a broader scope and must be managed there. Direct Agent
assignments use the assignment revoke endpoint; legacy grants use the grant
revoke endpoint. Direct grants override scoped assignments for the same skill.
Assignments referencing another User's private publication retain only opaque
identifiers and an unavailable reason; the publication's name, namespace,
description, and slug are redacted.

## Cutover Policy

Only the canonical paths documented here are mounted. Relay is under active
development, so unversioned JSON routes, `/sessions`, `/cp`, old action routes,
and hash-based browser URLs do not have compatibility aliases or redirects.

## Task workspace and artifact continuity

```text
GET /api/v1/tasks/{id}/workspace/files?path={relativePath}
GET /api/v1/tasks/{id}/workspace/file?path={relativePath}
GET /api/v1/tasks/{id}/workspace/status
GET /api/v1/tasks/{id}/artifacts?versions=all
```

Task workspace reads use the recorded `workspaceBinding` and current daemon for
its stable Computer. Listings include `workspaceLayout` and `sharedWithProject`.
For Project and Task workspace listings under `.relay/threads`, `view=activity`
combines the requested path with the same path under `.threads` and `threads`.
The response includes `threadRecordsMerged: true` and preserves each entry's
real path. Current entries take precedence on duplicate names. Daemons with
`workspace-list-thread-records` can do this in one command. The backend
merges separate replies for older Daemons or when a merged reply exceeds
the configured event body limit.

The status route returns `{ "waiting": false }`, or `{ "waiting": true }` with
an optional authorized `blockingSessionId` and `blockingTitle`. It never requests
a filesystem scan. All routes use the existing task access policy.

A workspace not yet created returns `409` with `detail.code` and `detail.reason`
set to `workspace-not-created`. An offline Computer returns `503` with
`computer-offline`; missing daemon read/layout capabilities return `503` with
`workspace-unsupported`. Unrecoverable recorded placement returns `503` with
`placement-unavailable`. Access denial remains `403`. An empty directory is a
successful listing with an empty `entries` array, not an unavailable workspace.

The artifact endpoint keeps its latest-per-file default. `versions=all` returns
all recorded versions across the authorized linked sessions/occurrences, newest
first. Artifact downloads prefer retained bytes over live workspace files;
existing size limits and legacy live-file fallback still apply.
Task and automation artifact lists, including `versions=all` and run artifact
counts, exclude internal `HANDOFF.md` and `HANDOFF.json` records under
`.relay/threads/<id>/`, `.threads/<id>/`, and `threads/<id>/`. These continuity
records remain stored on their threads; deliverables with the same names under
an artifacts directory remain visible.

New task runs require a daemon advertising `task-workspaces`. The run admission
records `task.workspace_bound`; conflicting bindings are rejected. Commands with
`reportWorkspaceStatus: true` accept a lease-validated `run.workspace` event with
`waiting: boolean` and optional `blockingSessionId`. These transitions materialize
as `task.workspace_wait` events. Acquiring the workspace queues a clear for the
matching run's wait state. Status delivery retries transient failures while the
run is active. Workspace access and execution proceed during those retries.

### Task flow and acceptance

Task consumers should use `workflowStage` for the board stages (Backlog,
Ready, Queued, In progress, Review, Done, Cancelled) while retaining `status` for execution and waiting
conditions. An execution claim reserves WIP but remains Ready; the task enters In
progress only when the daemon reports that an agent has started. `GET /tasks` and
`GET /tasks?view=summary` also return
`flowPolicy: { wipLimit, scope: "user" }` and
`flowUsage: { userId, occupied }`. The limit is the signed-in user's `maxConcurrentTasks` override, or the server
default of 5 when no override is set. Admin user create/PATCH accepts
`maxConcurrentTasks` (integer 1–100); PATCH null clears it. User responses include
`effectiveMaxConcurrentTasks`. These edits require an administrator.
Usage counts the signed-in user's occupied slots across projects before pagination,
including for administrators. A task entering Review releases its slot. Rework
requires capacity again.

`POST /tasks` and `POST /tasks/runs` accept `temporaryWorkflowSteps` from
the owner for a non-routine Task with a Project or Computer. Supply 1–64
ordered steps with `id`, `name`, `agentId`, `instructions` and optional
`requiresApproval` and `acceptanceCriteria`. A noninitial step may specify
`executionMode: "review"` with a different Agent from the preceding step.
This requires a BoxLite Computer with `parallel-workflow`. The independent
review reads an isolated snapshot and must return a passing verdict for
the Workflow to advance. Omit other assignments,
collaboration style and session creation. Auto suggestions are resolved
before the request. A direct recommendation uses `assignedAgentId`.

The server returns a Task-local `assignedWorkflowId` prefixed with
`temporary:`, a read-only `temporaryWorkflow` and `temporaryAgentIds`.
A different Task cannot reference this ID. Reassigning clears the current
definition. To reuse a completed run, send its frozen steps and a name
to `POST /workflows` with the original Project or standalone Computer.

New tasks enter Backlog. `POST /tasks` accepts an omitted status or `backlog`;
other initial statuses return 400. Move a task to Ready after creation with
`PATCH /tasks/{id}`. `acceptancePolicy` is
`human`, `ai` or `automatic`. For a single-Agent Task, the owner can send
`acceptancePolicy: "ai"` with `aiAcceptance: {agentId, criteria?, maxReworks?}`.
Choose a different enabled Agent on the same Computer and in the same Project
when applicable. Criteria may contain up to 2,000 characters. Rework defaults
to three attempts and allows one to nine. Send the policy with settings on
PATCH. Switching policy clears the settings. An explicit pass with feedback
closes the Task. A request for changes repeats execution within the limit.
Inconclusive reviews and exhausted rework enter Review. The latest
`aiReview` contains phase, iteration and feedback. Required artifact paths
and verification checks still require human acceptance.

New Tasks and Automations default to `automatic`. Tasks
with a required Git check require owner review. An Automation run inherits its
definition's policy when created.
A Task's policy is immutable once work starts. Successful
human-policy work enters Review, and `PATCH /tasks/{id}` with `status=done`
accepts it. Manual transitions to queued, running, or human waiting return 409; use the
execution endpoint or thread controls. Blocking requires `blockerReason`;
`action=unblock` restores the recorded prior state without pretending to restart
execution. Active task runs and stale state assumptions reject workflow edits.

Task detail and summary projections include `startedAt`, `finishedAt`,
`workflowStage`, and blocker metadata when applicable. New blocked events also
produce an `attention` object: `schemaVersion: 1`, `code`, `source`, `summary`,
`evidence`, `observedAt`, and optional `sessionId`, `runRequestId`, and `runId`.
The explanation is derived only from that event, never an earlier execution's
failure. `blockerReason` remains for compatibility. Unblocking clears both fields.
Historical snapshots may omit `attention`; clients must handle missing fields and
unknown reason codes. `source` is `dispatch`, `execution`, `operator`, or `legacy`;
`evidence` is `recorded` or `unknown`. These are diagnostic fields, not permission
to retry execution. Dispatch can return
`code=task_wip_limit` with `state=queued`; the task has `status=queued` and
`workflowStage=queued`, consumes no WIP, and starts automatically once capacity
opens. `PATCH {"status":"cancelled"}` preserves history and derives `cancelledAt`,
releasing WIP only after execution is settled. Cancelled tasks do not contribute
to delivery metrics; explicitly reopen to Ready to continue them. See [the task lifecycle](guides/task-lifecycle.md) for
transition, capacity, history compatibility, and migration policies.

### Task attachments

Project and standalone Tasks support up to four attachments of 10 MiB each.
Relay accepts PNG, JPEG, WebP, PDF, UTF-8 text, Markdown, CSV, DOCX, XLSX,
and PPTX. Each attachment has `id`, `filename`, `mediaType`, `bytes`,
and `sha256` fields.

- `POST /task-attachments?filename={filename}` accepts the raw file as its
  body and returns attachment metadata. Staged uploads expire after one day.
- `POST /tasks` and `PATCH /tasks/{id}` accept `attachmentIds` as an
  ordered list. Each ID must belong to the Task owner. A staged ID binds to
  one Task. On a PATCH, omit the field to keep the current list or send an
  empty list to remove all attachments.
- `GET /tasks/{id}` returns the current list in `attachments`. Existing
  Tasks without files return an empty list.
- `GET /tasks/{id}/attachments/{attachmentId}` returns bytes for the Task
  owner while the attachment is on the Task. Images display inline. Add
  `download=1` to download an image. Other file types download by default.

A Task execution keeps the attachment list it starts with through Workflow
steps, continuation, and retry. Relay retains removed files until Task
deletion so earlier executions can still read their inputs. The Daemon Node
must advertise `task-attachments` and must hold the active lease for the
`run.start` command that names the attachment.
When the Computer lacks this capability, Task start reports
`dispatch.state=rejected` and `dispatch.code=task_attachment_client_update_required`.

### Task tool permissions

`POST /tasks` and `PATCH /tasks/{id}` accept `permissionMode` with the value
`ask` or `yolo` (Full access). Tasks created by their owner default to Full
access in both Project and standalone workspaces. Project setup drafts also
use Full access. Tasks created through delegated MCP credentials default to
`ask`. An Automation's definition defaults to `ask`, and its runs
inherit the saved setting. Each dispatched Agent run takes the current mode.
Only the Task owner can select Full access. Older records without a saved
mode use `ask`.

YOLO answers Relay tool Permission Prompts with `allow` and records
`permissionMode: "yolo"` on the Thread's `agent.permission_resolved` event.
Questions still wait for a human answer. Runtime sandbox rules, Connection
Grants, Workflow approval steps, and Task acceptance use their own settings.

### Task review

`GET /tasks/{id}/review` uses the same Task access rule as its detail route.
It returns a derived review of the execution sent to Review: `taskId`, `revision`,
`status`, `canAccept`, `goal`, `description`, `sessionId`, `roundId`, `criteria`,
`reports`, `artifacts`, `verification`, and `missing`.

Reports retain stable run/agent ids, CLI status and exit code, agent-reported
notes/evidence/findings, and output-truncation warnings. For manifested work,
only assignments in the recorded Task round or Workflow Run are included. The
latest attempt supplies each assignment's report. Artifacts retain their exact
ids and source Thread. Continuity records are excluded. Legacy Threads without
manifests have no invented round attribution. If the reviewed Thread is
deleted, the review reports it as missing and cannot be accepted.

`verification` is `not_recorded` for Tasks without a required check. Agent
reports remain attributed claims. Tasks with a required check include
`verificationCheck`, and `verification` is `pending`, `passed`, `failed`, or
`error`. When a result applies to the reviewed round and check definition,
`verificationResult` includes the check, its `verificationCheckRevision`, the
candidate commit, the outcome, and bounded output.

Conditional acceptance sends only `{ "status": "done", "reviewRevision":
"<revision displayed to the person>" }` to `PATCH /tasks/{id}`. The backend
locks the Task and source Thread in the write transaction, reconstructs the
review, and refuses a changed revision with `409 task_review_changed`. The
revision tracks Task changes and the recorded work shown in the review. Thread
activity outside that work leaves the revision stable. The accepted revision
is retained on the `task.updated` event. Invalid revisions and combining
conditional acceptance with other edits answer 400. Clients can omit
`reviewRevision` only for Tasks without a required check or required Artifacts. The task review
controls always supply it.

For a personal Task with required Artifacts, the review may include
`reworkAgentId`. When the owner chooses Request changes, the next personal
`accomplish` message to that Agent in the reviewed Thread can carry the
displayed `reviewRevision`. The server checks the owner, active Task round,
revision and recipient before reserving another round for the same Task.
A superseded review returns `409 task_review_changed`. Use the same message
ID to retry a delivery. Ordinary messages have no review binding. Team,
Workflow and required verification runs keep their own execution rules.
The new round must deliver every required file again.

Review output links add `?snapshot=1` to the Thread artifact read route. A
missing snapshot answers `404 artifact_snapshot_unavailable`; this mode never
falls back to current workspace bytes. Reads without it keep their existing
live fallback for compatibility.

#### Reviewed Workflow assignments

A Task created by applying a Project Bot proposal with a reviewed Workflow
stores the integer `reviewedWorkflowVersion` beside `assignedWorkflowId`.
Manual and scheduled dispatch block with `task_workflow_review_required`
when the validated Workflow version changes. No step is dispatched.

The signed-in Task owner can call `GET /api/v1/tasks/{id}/workflow-review`.
The response contains `taskId`, `reviewed`, `current` and `canConfirm`.
Each definition includes `id`, `name`, `version` and the ordered `workflowSteps`
with instructions, approvals and checks. The Task selects the exact reviewed
event even after several edits. Clients cannot choose a historical version.
If the Task lacks a reviewed assignment, its history is unavailable or the
Workflow is disabled, the endpoint returns 409. The response uses
`Cache-Control: no-store` and supports conditional reads with `If-None-Match`.

When `canConfirm` is true, review the changes and send only these fields to
`PATCH /api/v1/tasks/{id}`, using the ID and version from `current`.

```json
{"assignedWorkflowId":"<current Workflow ID>","reviewedWorkflowVersion":2}
```

A stale version or a different assignment returns 409. Confirmation keeps
the current Task status. Explicitly start a blocked Task again. Changing
the assignment clears the prior confirmation. Ordinary assignments without
a reviewed version retain their existing behavior.

`POST /api/v1/tasks/{id}/pickups` accepts an eligible personal Agent.
An Automation definition returns 409 `automation_pickup_forbidden`.
A Workflow assignment returns 409 `workflow_task_requires_workflow_start`.
Use the runs endpoint for these starts. Invalid Project membership returns
400 `project_agent_not_member`. These refusals leave the Task unchanged.

#### Required Task artifacts

The signed-in owner can include the following field on an ordinary Task
in `POST /api/v1/tasks` or `POST /api/v1/tasks/runs`.

```json
{"requiredArtifactPaths":["output/results.csv","artifacts/summary.md"]}
```

Use 1–20 distinct workspace-relative paths in the Computer's deliverable
scope, with forward slashes and at most 512 characters each. The list is
fixed at creation. Automation definitions and explicit automatic acceptance
are incompatible. The Task uses human acceptance and includes the paths
in its execution goal.

`GET /api/v1/tasks/{id}/review` returns `requiredArtifactPaths` and
`missingArtifactPaths` for these Tasks. Only indexed workspace files from
successful current attempts count. Workflow retries and review loops replace
the attempt for each repeated step. Files from earlier attempts remain in
history. A parallel branch's private copy cannot satisfy a required path.
Write the integrated result in a sequential step in the shared Workspace.
Indexing can finish after the Agent exits. Refresh and check the returned
files. The owner must supply the
displayed `reviewRevision` for both Task acceptance and Thread `mark_done`.
Missing files block acceptance with 409 `task_required_artifacts_missing`.
Matching a path does not verify file contents or guarantee snapshot retention.

#### Required checks for Build → Review

On `POST /tasks`, a signed-in Project owner can opt in by setting
`assignedWorkflowId` to `preset:build_review` and supplying `verificationCheck`.
Set `commit` to the full ID of a commit with the owner's trusted check script.
Set `path` to the script's repository-relative path. The Task requires human
acceptance and an eligible builder and reviewer. The Project workspace root
must have its own `.git` directory. The BoxLite Computer must advertise
`task-verification`.

The builder commits the intended delivery locally. The Daemon Node freezes
`HEAD` before the reviewer runs. After review it checks the same commit in a
disposable guest with the network disabled and no Project workspace mount.
The guest runs the pinned script with Bash from the candidate checkout.
The candidate is a standalone checkout of the committed tree, with a 32 MiB
compressed object limit and no submodules. Exit `0` passes. Exit `1` requests
repair under the existing budget. Other exits and setup failures park the Task
for human input. The check has a two-minute execution limit. Keep the assertions
in the pinned script and provision dependencies in the guest image.

The owner can replace the definition with a PATCH containing only
`verificationCheck` while execution is stopped and the Task is open. Replacing
or restoring a definition requires another run. For these Tasks, both Task PATCH and Thread
`mark_done` require a signed-in owner, a current `reviewRevision`, and a passing
result. The Thread decision also requires that the displayed revision came from
that Thread. Review applies to the checked commit. Uncommitted workspace files
are outside that delivery.

### Legacy Account GitHub App

The legacy Account GitHub App connection is **coming soon**. `GET /api/v1/account/github` (browser login
required) answers `{configured: false, connected: false, comingSoon: true,
login: null, manageUrl: null}`. The authenticated connect and callback endpoints
answer `501 github_connection_coming_soon`, including when App environment settings
are present. `DELETE /api/v1/account/github` remains available for removing
previously saved credentials and pending authorizations.

### Project GitHub Issue Sync

The signed-in Project owner can configure one repository through
`/api/v1/projects/{projectId}/github-issue-sync`:

| Method | Behavior |
|---|---|
| `GET` | Read the configuration and current sync status |
| `PUT` | Enable or retry with exactly `{connectionId, repository}` |
| `DELETE` | Stop polling and keep read-only snapshots |

All successful responses are `{sync: null}` when disabled, or
`{sync: {connectionId, repository, status, lastSyncAt, error, linked, scannedPages}}`. Status is
`active`, `retrying`, or `paused`; `lastSyncAt` and `error` may be null.
Enabling requires the owner's connected GitHub Connection and an enabled,
unarchived Project. Changing an active binding returns
`409 github_sync_already_configured`; disable it first.

The backend reads open Issues into Backlog and skips pull requests and
existing references. `linked` counts live Tasks created by the current
binding in this Project. `scannedPages` counts pages in an unfinished scan.
GitHub requests are read-only. The manual preview and import routes are retired.
For Tasks with `externalSource.synced`, changes to `title`, `description`, `tags`
or `externalSource` return 409 `github_issue_read_only`, including after
disabling sync. Status and assignment changes remain local.

### Live Thread activity

`GET /api/v1/threads/activity/changes` opens an authenticated server-sent event
stream for the caller's Activity list and Home. Relay emits a `changed` event
with an empty JSON object after a Task status, deletion, or Thread link changes.
When the event arrives or the stream reconnects, refetch
`GET /api/v1/threads?view=summary&include=activity` and any active Home Task query
(`GET /api/v1/tasks?view=summary&scope=home`). Keep periodic refresh for missed
events.

The summary's `taskActivity.origin` identifies the originating Task. Threads
without a recorded origin use their earliest Task link. A deleted origin keeps its label
and carries `deleted: true`. Where present, `relatedTasks` lists the other live
linked Tasks. A Task or Automation deletion preserves a shared Thread while
another live Task links to it.

### Thread execution and deferred deletion

`GET /api/v1/threads/{id}/execution` returns the same `execution` object included
in thread detail and list responses. It reports `phase`, `executionConfirmed`,
`computerOnline` (daemon heartbeat liveness, or null when unknown),
`canDelete`, `blockingReason`, `deletionRequested`, `lastConfirmedAt`,
`queuedAt`, `nextRecoveryAt`, `canRetrySave`, and `canReportGone`. These capabilities
reflect current execution state; operation routes still check actor authorization
and revalidate state. `canReportGone` is false outside `recovery_required` and
when a terminal result is retained for finalization (a finalizing request or a
terminal command, unless its evidence is actually missing); saved evidence must be
recovered rather than discarded. Clients talking to an older backend must at
least gate recovery actions on `recovery_required`. Phases are `queued`,
`starting`, `running`, `stopping`, `unresponsive`, `finalizing`, `terminal`,
and `recovery_required`. A live command lease confirms
execution ownership; task/session outcome alone never proves remote termination.
A fresh computer heartbeat also does not prove execution exit. An online computer
with unconfirmed execution receives process inspection guidance rather than a
connection-loss message.

In the `queued` phase, `queuedAt` uses the current command's creation time and
falls back to the run request's creation time. In other phases, `queuedAt` is null.
For a daemon that reports native startup, `starting` carries `startingRunId`.
The matching runtime's first ready batch carries `runtimeStarted: true` in
`agent.output.batch` and advances the phase to `running`.

Both forms of `DELETE /api/v1/threads/{id}` return
`409 thread_required_by_task` if a Task owns an active execution in that
Thread, awaits a reply there or needs it for an automatic continuation.
The check precedes any stop or deletion request. Other historical Threads
of the same Task can still be deleted. Recovery rejects an older pending
request that would strand a Task and records `session.deletion_rejected`
to clear the pending marker.

`DELETE /api/v1/threads/{id}?stop=true` records an event-backed deletion request
and stops outstanding chat work. It returns `204` when deleted or `202` with the
execution object while cleanup is pending. Repeating a pending request does not
create another deletion event. Pending deletion prevents new admission and
remains visible in thread responses as `deletionRequestedAt`. The backend resumes
cleanup after restart, without requiring browser polling. It clears conversation
bindings and unlinks tasks before deleting thread history. Tasks, Automation
runs, and Automations are preserved even when their last linked thread is
deleted. Their lifecycle and configuration are unchanged. Blocker details
remain on the Task, with the deleted Thread link removed. Deleting a Task
deletes a linked Thread only after its last live Task link is gone. Deleting
an Automation also deletes its occurrences under the same rule.
Active execution or dispatch claims reject the deletion with
`409 task_execution_active`; the cascade is atomic. Workspace files are
not removed by this operation. When the execution already requires recovery
(`canReportGone`), the deletion itself is the operator's assertion that the
agent is gone: the backend applies the reconcile transitions and completes the
deletion instead of pending forever. A `finalization_failed` blocker is the
exception — the terminal result is retained and must be saved or explicitly
discarded first.

The existing unqualified DELETE remains synchronous and returns `409` while the
shared lifecycle says deletion is unsafe. All deletion and explicit recovery
endpoints require a human actor with access to the thread; daemon tokens cannot
use them.

`POST /api/v1/threads/{id}/execution/recovery` requests another bounded round of
finalization retries after a `finalization_failed` blocker. It does not clear a
live execution reservation or treat an unreachable computer as stopped. A
`missing_terminal_evidence` blocker with no retained report never offers it (`canRetrySave` is false):
with no evidence to save, a retry only re-marks the evidence lost. It offers
`canReportGone` instead, since a finalizing request was claimed from an exit
report and nothing retained remains to protect.
If a late report restores the evidence, the blocker becomes `finalization_failed`:
retry saving is available again, and reconciliation and deletion cannot discard
the retained result.

A stop intent — an explicit stop or the thread deletion itself, whichever came
first — that stays unconfirmed for 60 seconds surfaces `recovery_required` /
`termination_unconfirmed`, whether the daemon still holds its lease (`stopping`)
or stopped renewing it (`unresponsive`). Silence alone never releases anything.
A disconnected daemon surfaces `unresponsive`; once the delivered command's
lease has been expired for `RELAY_EXECUTION_UNRESPONSIVE_RECOVERY_SECONDS`
(default 600) and the computer is not online, it surfaces `recovery_required` /
`execution_lost`. A daemon that restarts and reports a journaled command it will
not resume surfaces `recovery_required` / `execution_interrupted`: a daemon
advertising `execution-journal-report` sends `journaledCommandIds` on
registration, and the response's `acknowledgedJournalIds` lists those the backend
accounted for so the daemon can drop their journal records. A daemon that cannot
verify a stopped run's process exit for a minute sends `run.exit_unconfirmed`,
which surfaces `recovery_required` / `termination_unconfirmed` at once. Heartbeat
and poll lease observations list `settledCommandIds`: submitted runs that already
have a terminal outcome, so a daemon holding a reported-gone run can give back
its slot. None of these release anything automatically; release still needs a
person's recorded assertion (deletion or reconciliation). A legacy
`orphaned_run` with no run request may be reported gone even when its last command
is terminal, because there is no request left to finalize that result into.

`backend/tests/unit/test_execution_escape.py` walks the whole input space of
the execution status and fails if any overdue deletion has neither a person's
action nor automatic progress; extend its axes when adding a phase or status.

### Thread tool permissions

`PUT /api/v1/threads/{id}/permission-mode` accepts an object with `mode` set
to `ask` or `yolo` and returns the updated Thread. It requires the Thread
owner's signed-in session. The selection is recorded in
`session.permission_mode` with the owner's ID and appears as
`permissionMode` on Thread snapshots and summaries. While a run's command
is active, `execution.permissionMode` reports its effective mode.

An explicit Thread selection overrides the mode inherited at dispatch from
the Task, with `ask` as the default for other runs. The new selection
applies to the current run and subsequent runs in the Thread. Switching to
`yolo` also answers open tool approvals and records the owner's ID on those
decisions. Questions still require an answer, and existing standing grants
continue to apply in Ask mode. The setting governs requests sent through
Relay's Permission Prompt broker.

`GET /tasks?view=summary&threadId={id}` includes
`threadTaskContext.permissionMode`, the Task default for a future
conversational run. A single Task owned by the Thread owner and linked in
the same Project scope can supply this default. Other Threads default to
`ask`. An Automation occurrence can supply its own mode.

`POST /threads/{id}/permission-requests/{requestId}` takes the Thread owner's
signed-in session and returns the updated Thread with its execution status.
The daemon's prompt deadline covers delivery retries and waiting for a decision.
A daemon reads its own prompt through
`GET /daemon-nodes/{sandboxId}/permission-requests/{requestId}?sessionId={id}`.
It can pass `waitSeconds` up to 10 to wait for a decision, with a periodic read
to recover a missed notification. A pending response from a completed long
poll carries `X-Relay-Permission-Wait: 1` so the daemon can reopen the wait
immediately.

## Legacy Team responsibilities and work acceptance

### Collaboration styles

These fields support legacy Team execution. New standalone clients assign a
saved Workflow as described in [Independent Workflows](#independent-workflows).
New Team `collaborationStyle` selections are `build_review` or `lead_led`.
Stored `pipeline` settings remain readable, but selecting Pipeline for new
work returns `workflow_retired`. Absence defaults to `build_review`; PATCH with `null` clears the
team setting. Tasks and routines accept the same optional field; PATCH with
`""` clears a task override. Routine occurrences inherit their routine's override.

Task dispatch resolves task override → team setting → `build_review`.
Thread messages accept a one-message `style` override and resolve message →
team → `build_review`; task settings do not override messages in their threads.
`POST /agent-runs` also accepts `style` when creating an unaddressed team round,
so a new thread's first message can choose a style. Both routes reject styles
for non-team, addressed-member, discuss, and review requests with
`Collaboration style applies to team work requests only.` Unknown values return
400 and list `build_review, pipeline, lead_led`. Explicit `solo` requests are
rejected. Legacy stored Solo settings resolve to Build → Review for new rounds;
historical snapshots are not rewritten.

The resolved style is frozen in `teamSnapshot.collaborationStyle` and the round
manifest's `style`. A one-member Build → Review round becomes Solo and records
`styleFallbackFrom: "build_review"`. Legacy manifests without `style` remain
Lead-led. Changing settings affects future rounds only. Message retry identity
includes an explicit style; reusing an idempotency key with a changed style is
a different semantic request and is rejected.

Existing teams without a style use Build → Review on their next work request.
Select Lead-led to retain lead planning and final synthesis. See
[ADR-021](adr/021-team-collaboration-styles.md).

### Team computer

A team lives on one computer, like a project's crew. `POST`/`PATCH /teams`
(and the `/admin/teams` variants) accept `computerId`, the stable computer
identity agent creation uses; the team records it and every member must have an
active placement there (`team_member_computer_mismatch`). A computer that is
not the owner's returns `team_computer_forbidden`, one that is unknown or
retired `team_computer_not_found`. A write that names no computer keeps the
team's recorded one, or — for a new or legacy team — takes the single computer
hosting the whole roster, refusing a roster no one computer hosts. Resending an
unchanged roster (a rename, a member's contract) is not a roster change, so
legacy teams saved before this rule stay editable.

### Responsibilities

Team create/update requests accept these optional fields in addition to the
existing name, lead, roster, and enabled fields:

```json
{
  "memberConfigs": {
    "agent-id": {
      "role": "implementer",
      "responsibility": "Own the reset API and its regression tests",
      "participation": "always",
      "required": false,
      "expectedOutputs": ["Endpoint implementation", "Regression tests"]
    }
  },
  "acceptanceCriteria": ["Existing clients remain compatible"]
}
```

Configuration keys must name roster members. Roles use the existing agent-role
vocabulary; `tester` is presented as Verifier in the UI. An omitted role inherits
the agent default. Participation is `always` (eligible for automatic work) or
`on_request` (only when addressed). Regular members are required by default;
explicit membership configuration can make a specialist optional. In Lead-led
rounds the lead coordinates and owns final synthesis. In other styles only the
compiled slots are required. An on-request membership cannot also be
required. Once a proposed plan selects work, that work is required to finish.

Responsibilities are limited to 4000 characters. Criteria and output lists allow
at most 20 nonempty strings of at most 2000 characters. Updates replace the
supplied configuration map; omitted maps remain unchanged. Removing a member
prunes its configuration. The API rejects capability/tool-policy fields in these
configs; roles and work scopes never grant permissions.

Configured teams and multi-member accomplish teams require a daemon advertising
`work-results`. Single-agent action runs also use this contract when the daemon
supports it; older daemons retain the legacy path. Protocol selection is frozen
when the run request is admitted. Its run-bound
`.relay/round-result.json` may contain a `work` object alongside the existing
aggregate `status` and `runId`:

```json
{
  "runId": "current-run-id",
  "status": "continue",
  "work": {
    "status": "continue",
    "evidence": ["Empty input returns 500; expected 400"],
    "findings": [{"workItemId": "implementation-assignment-id", "note": "Validate empty input"}],
    "messages": [{"kind": "handoff", "text": "Reproduction is in the test output"}]
  }
}
```

`work.status` is `done`, `continue`, or `blocked`. A successful turn may omit
the control file or evidence when `optional_completion_report` is true.
A report is a deliverable only when requested by the Task. Free-text requests
guide the Agent. Use named Workflow outputs or a verification check to enforce
delivery. Suggestions never require a response. Required failures, unanswered
questions and unresolved findings still prevent completion. A reviewer can
confirm a repair with `work.status: "done"` without an evidence narrative.
Human acceptance remains independent.

Execution completion and work outcome are separate. `session.completed` carries
an optional `workOutcome`, projected on full threads and thread summaries:
`reported_done`, `unfinished`, `blocked`, `needs_review`, `unverified`, or
`accepted`. `reported_done` is supported by attributed agent reports, not an
independent certificate. `accepted` represents an explicit human thread decision
and does not itself modify a linked task. Historical completion events without
the field replay as `unverified`. New execution clears the previous outcome;
summaries may return `null` while no outcome exists.

A valid `continue` report without unresolved findings can return a task to its
existing bounded continuation queue. Explicit blockers still need attention.
A thread-only run records unfinished work for its next
turn; it does not automatically become a scheduled task.

A coordinator can include `work.plan`, a list of up to 16 items containing only
`agentId`, `objective`, `acceptanceCriteria`, and `expectedOutputs`. The backend
validates the plan against admitted participants and required contributions and
persists an immutable child round before delivery. Clients still submit semantic
messages, not daemon assignments. Two repair cycles and two earlier-teammate
consultations are permitted per request. See
[ADR-019](adr/019-team-work-acceptance.md) for ordering, replay, and compatibility.

## Goal mode

`POST /agent-runs` and `POST /threads/{id}/messages` accept an optional
`goalMode` for an explicit work request in a Standalone Thread. For example,
select two participants with `assignments` on a new Thread or
`addressAgentIds` on an existing one and include this field.

```json
{
  "goalMode": {
    "criteria": ["Exports an empty CSV", "CSV regression tests pass"],
    "maxRounds": 3,
    "maxMinutes": 30
  }
}
```

The Chat composer maps `/goal` to one criterion, excluding leading mentions
and Skill requests. For example, `/goal @Ada @Ben $review Fix CSV` sends
`@Ada @Ben $review Fix CSV` with `Fix CSV` as its sole criterion. The API
accepts structured `goalMode` and leaves shortcut parsing to the composer.
Supply 1–12 nonempty strings totaling at most 4,000 characters including
newline separators. The time limit is 1–240 minutes (default 30). Relay's
limit includes the first round and defaults to the organization's
`maxTaskRounds` (initially 5), which also caps the request. Discussion,
approval, recovery, Task, Project Bot and custom Workflow entry are excluded.
Reusing a delivery key with different goal settings conflicts.

The daemon must advertise `goal-mode-v1`, `round-result` and `work-results`.
Each round manifest carries `goalMode` with a stable `goalId`, `driver`,
`criteria`, `deadlineMs`, one-based `iteration` and, for Relay, `maxRounds`.
Normal repairs and consultations run first. Every required contribution must include work evidence. The aggregate reporter writes
both statuses as `done`, supplies `work.evidence` and includes a version 1
`work.goalDecision` matching the goal, iteration and run. Its ordered
`checks` cover each criterion (`c1`, `c2`, …), each with state `met` or
`open` and `refs` containing that run ID. An open check requires verdict
`revise` and a nonempty `next` instruction (up to 1,000 characters).
Relay persists the normalized decision in the Agent Run's work result and
starts a child round in the same request with the original participants and
remaining gaps. Missing confirmation, repeated gaps with unchanged evidence
and exhausted rounds stop automatic progress. A `met` verdict requires all
checks to pass and represents reported completion. Stop uses the existing
Thread cancellation endpoint.

The composer sends one kind of Goal request. The backend resolves the
participants and Computer before choosing a driver. Native execution requires
one assignment outside a Team, text only, no explicit `maxRounds`, native
permissions on a local Computer and a matching daemon capability. Native
sessions exclude Relay delegation and never resume on ordinary follow-ups.

| Capability | Behavior |
| --- | --- |
| `codex-goal-v1` | Codex CLI 0.180.0 or later in the 0.x series. A fresh app-server thread must confirm the matching objective as complete after a finished turn. |
| `claude-goal-v1` | Claude Code 2.1.293 or later in the 2.x series. The stream launcher sends `/goal` once and correlates the local command event with a successful terminal result in the same session. |
| `antigravity-goal-v1` | Sends the Goal command over ACP and checks the run's evidence report. |
| `opencode-goal-v1` | Waits for the matching `opencode/goal` metadata after command acknowledgement. Long assignments use a private staged input file to fit the 4,000-character objective limit. |
| `grok-goal-v1` | Waits up to five seconds for the command list. A `goal` entry backed by a `SKILL.md` file uses Relay. A native command requires the xAI `goal_updated` notification for the current session, objective and goal ID. |

OpenCode and Grok Build require a matching `complete` status and a successful
prompt response. A paused, blocked, replaced or unconfirmed goal and a
conflicting work report all prevent completion. The daemon keeps the ACP
connection open for permissions and status updates until completion, Stop
or the deadline. Stop an active native goal before sending a new instruction
to either runtime.

For Claude Code and Antigravity, `nativeGoalStatus: "reported"` confirms
the command path ended successfully. The final reporter must also submit
the run-bound checks and evidence described above. Open or missing checks
require confirmation.

Antigravity, OpenCode and Grok Build check the selected ACP session's
advertised commands before the first prompt. If `goal` is unavailable or the
objective cannot fit, the adapter sends one ordinary prompt and reports
`nativeGoalStatus: "relay"` on success. Any further rounds then
stay on Relay. A native failure cannot start a second loop.

## Personal-computer installation

`GET /api/v1/computer-authorizations/setup-command` returns the browser-approved
setup command, which takes no arguments because the served script carries its
own backend origin. It names `RELAY_PUBLIC_WEB_URL` when set, whose host
forwards `/install.sh` to the backend:

```sh
curl -fsSL https://relay.example.com/install.sh | bash
```

The installer starts `POST /api/v1/computer-authorizations` with `workspacePath`,
`displayName`, and `workspaceId` (the stable host identity also reported at daemon
registration). Approval reuses a node only when its owner, host identity, and
workspace match. Two hosts with the same directory path enroll separately;
installers that omit `workspaceId` receive a separate node for each authorization
request. The identity survives browser approval and backend restarts. Approval
can return 409 either because another tab approved the request or because the
computer limit was reached; clients must read the grant status before treating
a conflict as success.

`POST /api/v1/daemon-node-enrollments/local` additionally returns `installCommand`,
the same pipeline with shell-quoted arguments scoped to the enrolled computer
(`… | bash -s -- --sandbox-id … --user-id … --workspace …`). It
contains no token; the installer reads the existing node token from `/dev/tty`.
`daemonCommand` and `daemonEnv` remain available for compatibility.

Both responses also carry `windowsInstallCommand`, the PowerShell twin. Setup is
`irm https://relay.example.com/install.ps1 | iex`; the enrollment form quotes
its arguments (`& ([scriptblock]::Create((irm '…/install.ps1'))) '--sandbox-id' …`)
because PowerShell would otherwise read `--sandbox-id` as a parameter name. It
needs no elevation and prompts for the node token with `Read-Host -AsSecureString`.

Public `GET /computer/update?installed=<version>` compares the installed client
with the served bundle using SemVer precedence. The JSON response contains
`clientVersion` and `updateDigest`, which is the archive SHA-256 for a newer
release and `null` otherwise. Invalid installed versions return 400. Missing or
unversioned releases return 503. Both installer scripts accept `?expected=<digest>`
and return 409 if the release changed after the check.

Public non-JSON download routes at the backend origin:

- `GET /install.sh`: shell installer pinned to the current client archive
  checksum and to this backend's origin, `Cache-Control: no-store`; 503 if the
  client was not built. `GET /computer/install.sh` serves the same script for
  commands copied before the root path existed.
- `GET /install.ps1` (and `/computer/install.ps1`): the Windows PowerShell
  installer, pinned the same way and served as `text/plain; charset=utf-8` so
  `irm` returns a string.
- `GET /computer/daemon-{sha256}.tar.gz`: compiled client archive, immutable
  caching; 404 if the requested digest is not the deployed release.

These routes serve build artifacts only. All enrollment and execution still
flow through authenticated registry routes and the user's daemon.

Computer credentials are stored as SHA-256 hashes. The compatibility route
`GET /api/v1/daemon-nodes/{id}/token` returns 409 to an authorized owner and
points to reissue. `POST /api/v1/daemon-nodes/{id}/token/reissue` rotates the
credential and displays the new token once, with `installCommand` when supported.
The Token drawer offers reissue for reconnection. BoxLite computers and records
lacking the owner/workspace needed by the installer retain `daemonCommand`;
neither response embeds the token in a command. Browser-approved device setup
issues its credential at the single-use device-token exchange.

A daemon whose registration, poll, or heartbeat receives 401 stops successfully
and asks the owner to run setup again, avoiding service-manager restart loops.
A 410 also stops successfully. Managed daemons save the enrolled sandbox id,
credential, owner, and sandbox mode in a private host state file before starting.
On process restart they reuse that identity instead of redeeming the expired
grant. Bootstrap state is scoped to the backend URL and provisioning grant and
must persist with the daemon host; deleting it requires a new provisioning grant.

The global Threads list includes standalone conversations, Task threads, and
Automation run threads across all Projects. Project conversations use
`/projects/{projectId}/threads/{threadId}` and display the same global thread list;
new Project conversations use `/projects/{projectId}/new`. Both select Threads
in the sidebar. The conversation's mobile Back control returns to Threads.

The Projects sidebar link opens `/projects` with the Project directory;
`/projects/{projectId}` shows the Project overview. Neither displays thread rows
in place of the Project directory. Existing nested Task conversation links
resolve to the conversation's Project or Computer workspace and share the same
conversation and access to its owning Task.

## Administrator user roster

`GET /api/v1/admin/users?view=web` returns 25 users at a time, the Computer
labels and presence for those rows, the requested page clamped to the filtered
total, and account-wide counts for the status filters. Pass `page`, `filter`,
`sort` and `q` to change the window. Search matches the user's name, email,
department, id, and assigned Computer names or ids across the entire roster.
The response carries an ETag and is held in the admin's in-memory query cache.
`GET /api/v1/admin/users` without the view retains the complete roster.

## Sign-in and account email

Every new Account carries a sign-in email: bootstrap, admin creation
(`POST /admin/accounts`, `POST /admin/users`), invite acceptance (the invite's
own address), and `python -m relay.init_users` (`--email` or
`RELAY_INITIAL_ADMIN_EMAIL`). An address is trimmed and lowercased, must look
like `local@domain.tld`, and belongs to one Account in any letter case (the
`uq_auth_accounts_email_lower` index). Accounts created before email was
required may have none and keep signing in by username. Rules:
`backend/relay/core/email_address.py`, `backend/relay/security/account_identity.py`.

| Method and path | Auth | Answer |
| :- | :- | :- |
| `POST /auth/bootstrap` | admin token in body | Body `{token, username, email, password}`. Creates the first admin and signs in. `400` missing/invalid email or weak password, `409` accounts already exist |
| `POST /auth/login` | none | Body `{username, password}`; `username` takes a username **or** an email (case and surrounding spaces ignored). An identifier two Accounts answer to (a legacy username equal to another Account's email) signs in neither. `401 "Invalid username or password."` for every failure, `429` rate limited |
| `POST /admin/accounts` | admin | Body `{username, email, password, role?, …}`. `400` invalid input, `409` `"username already exists."` or `"An account with this email already exists."` |
| `POST /admin/users` | admin | Body `{userId, username, email, password, …}`. `400` missing/invalid email, `409` handle, username, or email taken |
| `PATCH /admin/users/{id}` | admin | `email` on a User who signs in must be a valid, unused address and moves the Account's sign-in email and reset recipient with it; it cannot be cleared. `409` email taken |

A username may not equal another Account's email and vice versa, so one
identifier never names two Accounts. Before migrating, run
`relay audit-account-emails` (read-only): migration `20261113_0126` refuses to
add the index while two Accounts share an address and names their ids, and
logs the non-blocking findings (ambiguous identifiers, malformed or
unnormalized emails, Account/User email differences, Accounts without email).

## Waitlist

Only the public join is gated: `POST /waitlist` is mounted when
`RELAY_WAITLIST_ENABLED=1`, which `GET /api/v1/auth/status` reports as
`waitlistEnabled` and `GET /api/v1/admin/settings` as `capabilities.waitlist`.
The invite routes and the admin queue are always mounted. Invites are links
by default: the admin hands the link over and `delivery` is `null`. Email
requires `RELAY_WAITLIST_INVITE_EMAIL=1`, a configured mailer, and a public web
URL (`RELAY_PUBLIC_WEB_URL`, else `RELAY_PUBLIC_BACKEND_URL`) —
`capabilities.inviteEmail`. With invite email enabled and a configured mailer,
an unconfigured public origin produces `delivery.status: "skipped"`.
Rules and rationale: `docs/guides/accounts.md`.

| Method and path | Auth | Answer |
| :- | :- | :- |
| `POST /waitlist` | none | `202 {"ok": true}` for every valid body — new, known, declined, or honeypot (`website` non-empty). `400` malformed, `429` rate limited, `503` queue full |
| `POST /waitlist/invites/lookup` | none | Body `{token}`. `{invite: {email, name, suggestedHandle, expiresAt}}`; every dead token is one `404` |
| `POST /waitlist/invites/accept` | none | Body `{token, handle, password}`. Creates the account, sets the session cookie, returns `{user}`. `400` weak password or bad handle, `409` handle taken or `"An account with this email already exists."` (the invited address is now used by another Account), `404` dead invite; a refused accept leaves the invite live |
| `GET /admin/waitlist?status=&q=&limit=&offset=` | admin | `{entries, total, counts}`, oldest first |
| `GET /admin/waitlist/queue?q=&limit=&waiting=&invited=&joined=&declined=` | admin | `{bands: {waiting, invited, joined, declined}}`. Each band has `{entries, total}` after applying the search, oldest first. The four optional status parameters are zero-based offsets. `limit` is the page size per band (1–200) |
| `POST /admin/waitlist/{id}/invite` | admin | Rotates the token and returns its link. `{entry, inviteUrl, delivery: null \| {status, error}}`; `inviteUrl` is the only time the token appears |
| `POST /admin/waitlist/invitations` | admin | Body `{email, name?, locale?}` (`en`/`zh-CN`/`zh-TW`). Invites an address directly, reusing its entry if it asked (source `admin-invite` otherwise) and ignoring the queue cap; emailed now only when invite email is enabled. `{entry, inviteUrl, delivery}`. `400` malformed, `409` a live account already uses the email, or the entry joined and its account still exists (a deleted user's entry is reopened and re-invited) |
| `POST /admin/waitlist/invite-batch` | admin | Body `{count}` (1–50, oldest waiting first) or `{ids}`. `{invites: [...]}` with `delivery: null` by default. When email is enabled, emailable invites have `delivery.status: "queued"`; the emails go out after the response, so the links survive a slow mail service. A queued email whose entry was re-invited, declined, accepted, or erased meanwhile is not sent |
| `POST /admin/waitlist/{id}/decline` | admin | `{entry}`; clears any live invite |
| `PATCH /admin/waitlist/{id}` | admin | Body `{adminNote}`. `{entry}` |
| `DELETE /admin/waitlist/{id}` | admin | Erases the entry (an account it created is untouched) |

Invite links carry the token in the URL fragment (`/join#token=…`), and the
page sends it to the API only in a POST body, so no server or edge access log
records a redeemable token. `delivery` is `null` when invite email is disabled
or no mailer is configured. Otherwise `delivery.status` is `queued`, `sent`,
`bounced`, `failed`, or `skipped` (no public origin); it never changes the
entry's status.

## Run output retention

Administrators read `settings.outputRetentionDays` with
`GET /api/v1/admin/settings`. Send `{"outputRetentionDays": 7}` to
`PUT /api/v1/admin/settings` to update only this field. Valid values are
integers from 0 through 36500. Zero disables cleanup. The default is 7
unless the deployment sets `RELAY_SESSION_OUTPUT_RETENTION_DAYS`.
An explicit admin setting takes precedence across restarts.

Maintenance applies the policy to existing completed runs. Shortening the
window can permanently remove tool calls, tool output and reasoning. The
web client asks for confirmation before shortening the window or changing
zero to a positive number. API clients should do the same.

## Password Reset

Asking for a link needs email and a configured public origin:
`POST /auth/password-reset` answers `404` unless `RELAY_MAIL_*` and
`RELAY_PUBLIC_WEB_URL` (or `RELAY_PUBLIC_BACKEND_URL`) are set — an emailed link
is never built from the request's `Host` — and `GET /api/v1/auth/status` reports it as
`passwordResetEnabled`. Redeeming a link does not, so an admin-issued link
works on an install without mail. Rules and rationale:
`docs/guides/accounts.md`.

| Method and path | Auth | Answer |
| :- | :- | :- |
| `POST /auth/password-reset` | none | Body `{identifier, locale?}` — a username or an email. `202 {"ok": true}` whether or not an account matched; the lookup and email run after the response. `400` malformed, `429` rate limited (per IP) |
| `POST /auth/password-reset/lookup` | none | Body `{token}`. `{reset: {username, expiresAt}}`; every dead token is one `404` |
| `POST /auth/password-reset/complete` | none | Body `{token, password}`. Sets the password, deletes every session of the account, emails a "password changed" notice, and returns `{ok, username}` without signing in. `400` refused password (the link stays live), `404` dead link |
| `POST /admin/users/{id}/password-reset` | admin | Issues a link for the user's account, bypassing the request throttle, and emails it when mail and an address exist. `{url, expiresAt, delivery}`; `delivery` is `sent`, `bounced`, `failed`, or `skipped` |

Reset links carry the token in the URL fragment (`/reset-password#token=…`) and
the page sends it only in a POST body. A link expires after
`RELAY_PASSWORD_RESET_TTL_MINUTES` (default 30); one account is sent at most
one link per `RELAY_PASSWORD_RESET_COOLDOWN_SECONDS` (default 60) and
`RELAY_PASSWORD_RESET_MAX_PER_HOUR` (default 5).

### Personal account settings

`PATCH /api/v1/auth/profile` accepts `{ "displayName": "Ada Lovelace" }` for
only the signed-in user's linked profile. The trimmed name must contain 1–100
characters. Optional `displayRole` is a single line of up to 60 printable
characters for display only. It never changes the account's `role`.
Omission preserves the value and a blank string clears it to `null`.
The response returns `{ "user": ... }` with the same decorated account shape
as `/auth/me`.

`POST /api/v1/auth/password` accepts `currentPassword` and `newPassword` for
only the signed-in account. It requires the current password, applies the shared
password policy, and rejects an unchanged password. Success returns
`{ "ok": true }`, invalidates outstanding password reset links, and revokes all
other login sessions while keeping the calling session. Attempts are rate
limited. Both endpoints require a session cookie; invalid values return 400.
The browser exposes both forms at `/settings/account`.

### Notification inbox

`GET /api/v1/notifications?view=count` returns `{unreadCount}` for the
signed-in Account. It counts unread, uncleared notices outside the Account's
muted kinds. With the inbox closed, the web client polls that count and loads
the notice list on opening. Desktop notifications keep the list poll active
when enabled and granted by the browser. The list stays `no-store` and
supports `If-None-Match` for revalidation with an in-memory copy.

`project_task_decision` opens the affected Task for its owner. Its data
contains `taskId`, `projectId`, `botAgentId`, `title`, `status` and an optional
`number`. A current prompt takes precedence. This inbox kind is independent
of private Task updates and excluded from muted kinds and decision email.

`GET /api/v1/notifications/decision-email` returns `available` and `enabled` for
the signed-in Account. `PUT` on the same path accepts `{"enabled": true}` or
`{"enabled": false}`. Enabling requires an Account email address, a configured
mailer, and a trusted web origin. Emails link to the relevant Relay screen and
carry no Task or Thread content.

### Personal tag catalog

A person's tags are the names they saved plus every tag on the live Tasks and
Automations they own across all pages. Names follow the per-record rules (`core/task_tags.py`: trimmed,
inner whitespace collapsed, 1–32 characters, no comma; identity is
case-insensitive). Saved names live in `user_tags`; tags on work stay in the
task snapshots and change only through new `task.updated` events carrying
`tags`, `actorUserId`, and `tagOperation` (`rename` / `merge` / `delete`).
Earlier events are never rewritten. Status, assignment, and schedules do not
change, and nothing is dispatched. Only a sign-in session may call these routes
(no node or chat-service token); anonymous calls answer 401. Errors are
`{ "detail": "<code>" }`. Rules: `backend/relay/tags/catalog.py`.

```ts
type TagEntry = { name: string; taskCount: number; automationCount: number; saved: boolean };
type TagOperation =
  | { operation: "rename"; name: string; newName: string }
  | { operation: "merge"; sources: string[]; target: string } // 1–20 sources
  | { operation: "delete"; name: string };
type TagRecord = {
  id: string; number: number | null; title: string; isRoutine: boolean;
  tagsBefore: string[]; tagsAfter: string[];
};
type TagRecordGroup<T> = {
  taskCount: number; automationCount: number; // complete counts
  items: T[]; itemsTruncated: boolean;        // at most 50 items
};
type ExcludedReason = "project_unavailable" | "project_not_owned" | "project_disabled";
```

- `GET /account/tags?query=` → `{ tags: TagEntry[], total }`, sorted by name,
  `Cache-Control: no-store`. `query` keeps names containing it,
  case-insensitively. A tag shows its saved spelling, else the spelling its
  records use most. `saved: false` means the tag exists only on work.
- `POST /account/tags` `{ name }` → 201 `{ tag: TagEntry }`. 400 `tag_invalid`;
  409 `tag_exists` (saved, or already on any of your work, in any case); 409
  `tag_catalog_full` (500 saved names).
- `POST /account/tags/preview` `TagOperation` → `{ operation, previewToken,
  affected: TagRecordGroup<TagRecord>, excluded: TagRecordGroup<TagRecord &
  { reason: ExcludedReason }>, catalog: { removes: string[], saves: string |
  null } }`. 400 `tag_invalid` / `tag_operation_invalid` / `tag_unchanged`; 404
  `tag_not_found` (the source is in neither your saved names nor your work);
  409 `tag_exists` (a rename onto a different existing tag — offer merge
  instead; renaming only the letter case is allowed).
- `POST /account/tags/apply` `TagOperation & { previewToken }` → `{ operation,
  updated: { taskCount, automationCount }, excluded: { taskCount,
  automationCount }, tags: TagEntry[] }`. 400 `tag_preview_required` or a
  validation code; 409 `tag_preview_stale`. Re-preview and confirm again.

Scope and exclusions: a record in a project is changed only while the project
is yours, unarchived, and enabled (the task PATCH rule). Other records are
listed under `excluded` with a reason and left unchanged. The reason carries no
project details, and the tag stays listed through those records. Delete removes
the tag from affected records and drops the saved name; it never deletes a Task
or Automation. Merge replaces every source with the target at the first
position any of them held, removing duplicates. Rename and merge also save the
new name. An Automation's next occurrences inherit its updated tags; earlier
occurrences are ordinary Tasks and are covered by the same operation.

Concurrency: `previewToken` fingerprints the affected records (id, version,
outcome), the excluded ones, and your saved names. Apply takes a per-user lock,
holds the matching rows for update, recomputes the preview, and answers 409
`tag_preview_stale` on any difference. That covers a new or edited record, a
project change, a concurrent apply (exactly one wins), and a reused token. So a
preview never authorizes records it did not show. All record events and the
catalog change commit in one transaction or none do. A task saved afterwards
from a client that still holds the old tags writes them back; the tag then
reappears as an unsaved tag.

Cache: after create, invalidate the catalog query (or insert the returned
`tag`). After apply, replace the catalog with the returned `tags`, and
invalidate task and automation lists and any open task detail or tag picker
caches, because record versions and tags changed.

### Thread image attachments

- `POST /api/v1/thread-attachments`: authenticated raw image upload, with
  `Content-Type: image/png`, `image/jpeg`, or `image/webp`; maximum 10 MiB.
  Returns `201` with `{id, mediaType, bytes, sha256}`. Uploads are private and
  staged for their uploading User until admitted to a Thread.
- `GET /api/v1/thread-attachments/{id}`: image bytes, authorized for the uploading
  User while staged and by Thread access after admission. Responses are private,
  non-cacheable, and carry `X-Content-Type-Options: nosniff`.
- `POST /api/v1/threads/{id}/messages` and `POST /api/v1/agent-runs` accept
  `attachmentIds` (up to four UUIDs). The message event stores metadata only;
  the opening message stores it on `session.created`. A message with images may
  omit text; new `/agent-runs` requests still require `taskGoal`.
- `GET /api/v1/daemon-nodes/{node}/attachments/{id}?commandId={command}`:
  daemon-token authentication plus a dispatched `run.start` command belonging
  to this node and naming this image. Browser credentials alone do not grant
  daemon download access.

For daemon image and Task attachment reads, a quoted SHA-256 digest in
`If-None-Match` permits a bodyless 304 after command authorization, including
the active lease check for Task inputs. A match needs only the stored digest.
The daemon retains at most 64 verified inputs and 24 MiB in process memory.
Keys include the workspace, attachment kind, ID, digest and byte count.
Every use rechecks access with the backend. Denials and network failures
cannot fall back to cached bytes.

`run.start.attachments` contains the same immutable metadata, never image bytes,
R2 credentials, or expiring URLs. The daemon verifies size and SHA-256, writes
private temporary files within the mounted workspace, and removes them after
execution, including failures. Codex receives native image inputs, including through
its app-server adapter. Claude receives structured image blocks on stdin. Google
Antigravity receives image blocks through ACP. The Computer must advertise
`image-attachments`, and the configured model must support image input.
The most recent image-bearing message remains visual context for subsequent
turns and recovery.

Hosted installs reuse `RELAY_BLOB_STORE=r2`; without it, bytes remain in the
existing database-backed deployment mode. Apply Alembic revision `20261103_0109`
before starting the new backend and rebuild the Computer bundle. Thread deletion
removes bound upload rows and schedules R2 object deletion after commit. Each
upload also prunes up to 100 abandoned uploads older than 24 hours; a quiet
installation retains them until the next upload. Object deletion is best effort,
so failed deletions require storage maintenance. Uploads use the existing
per-process auth rate limiter with a separate per-User key.

## Service Connections

See [How Agent Runtimes use Connections](guides/connection-runtime-integration.md) for a JSON-RPC example and the command lease exchange.

The browser manages service Connections at `/connections`, under **Resources**.
Legacy `/settings/connections` links resolve to the same page and preserve OAuth results.

The provider-neutral Connections API is separate from the legacy Account GitHub
App API. It authenticates external identities for use in Threads, Tasks, and
Automations. GitHub Issue Sync requires the Project owner’s selected Connection.

`GET /api/v1/connection-providers` returns deployment availability and supported
actions. `GET /api/v1/connections` returns only the signed-in User's redacted
identities. `POST /api/v1/connections/authorizations` accepts `provider`, a safe
local `returnTo`, and optionally `reconnectId`. For Gmail, pass the boolean
`readMessageBodies` to select list-only access (false) or listing and reading
bodies (true). New Connections default to reading bodies. The callback saves
the choice on the Connection. Omitting it on reconnect preserves the previous
choice. The browser follows its `url`;
the provider callback validates the initiating session and single-use state.
Gmail callbacks append a `connectionResult` to the validated return
URL and include `connectionResultId` on success. Fetch the Connection list to
confirm the connected identity.

Work access is read and replaced through
`/api/v1/connection-grants/{thread|task|automation}/{id}` (GET/PUT). A PUT body
contains `grants`, each naming `connectionId`, `resources`, and `actions`.
Preserve returned `id`/`revision` pairs when editing. For both PUT and Task
PATCH, send `expectedGrantIds` with the full set of originally loaded Grant
IDs, including deletions. Omission assumes an empty set. A stale pair or
changed set returns 409 `connection_grants_changed`. A Connection event
requires list access to the selected resource. Removing its required Grant
pauses an active Automation.

Task create/PATCH, new `/api/v1/agent-runs` requests and custom Workflow starts
at `/api/v1/workflows/{workflow_id}/runs` accept `connectionGrants` before dispatch.
Generated Automation Tasks expose read-only access snapshots.

Thread GET and PUT use the executing Task, then the live, linked originating
Task for follow-ups. If that origin was deleted or unlinked, GET returns
empty read-only access and PUT returns 409. Send the GET response’s `targetId`
as `expectedTargetId` on PUT to reject a change of Task even if both Grant
sets are empty. A removal may retain unchanged Grants on unavailable accounts.

`DELETE /api/v1/connection-grants/thread/{thread_id}/{grant_id}` revokes only
the owner’s direct Thread Grant shown in Settings, including older Grants
on Task Threads. It returns 409 if the direct Grant is already gone.

Permission edits replace the previous Grant identity. Existing run snapshots
cannot recover a removed permission when it is added back later. Disconnect
removes saved credentials and pauses dependent active Automations without
claiming that an executing agent has exited. Run-scoped MCP calls use
`POST /api/v1/connection-tools`; browser sessions cannot authorize those calls.

Gmail exposes the `inbox` resource and provider-prefixed
`list_messages` and `get_message` actions. The body-read action requires the
list action in the same Grant. Lists accept optional `unreadOnly`,
`receivedAfter` (RFC 3339), `limit` (1–25, default 20), and `cursor`. Reuse the
same filters with `nextCursor`. `get_message` takes a `messageId` from the same
run's list result and returns a plain-text body capped at 16 KiB with a
`truncated` flag. Message references and cursors expire after 15 minutes.

See [Connections](guides/connections.md) for all routes, resource pagination, provider
configuration, supported runtime adapters, and deployment verification limits.

## Project Bot management

The owner can set the boolean `taskUpdatesEnabled` on
`PUT /projects/{projectId}/manager` for a private Project Bot. It defaults
to false and resets when the bot is removed.

The same owner request with `agent` and `expectedVersion` accepts
`taskRecoveryMode` as `notify`, `assisted` (default) or `autonomous`.
Omitting the field keeps the saved mode. Removing the bot resets it to
`assisted`. Chat service requests cannot set it. Invalid modes return
400 `project_task_recovery_invalid`. Older Project records can omit the field.

[Task recovery](guides/project-bot.md#task-recovery) records a
`task.activity` with `botAgentId` and `recoveryAction` (`suggest` or `retry`).
A Workflow retry by the bot records `actorBotId` on
`workflow.recovery_decided`. This is an internal event. The public Workflow
decision endpoint still requires the owner.

`GET /threads/{threadId}/deliberations/{roundId}/progress` requires Thread
access. It returns `participants` for the active Project Bot discussion,
or an empty list when inactive. Each entry has `agentId`, a delivery
`status` and up to 160 characters of question or response `text`.

The owner can create an optional private Agent on the Project's Computer.
The Project returns `botAgent`, `botName` and `botAgentId`. The private Agent
is absent from account Agent endpoints. Task, Automation and Workflow
assignments to the bot fail with `project_bot_cannot_take_tasks`.

Existing linked bots still support `agentId` writes. The legacy `leadAgentId`
grants no authority. `managerAgentId` and member `projectManager` reflect the
bot for older clients. These routes require the Project owner.

- `GET /api/v1/projects/{id}/manager` returns the binding, eligible candidates,
  availability reason, the historical shared Thread ID if present, and recent proposal cards. Reading
  writes nothing: it never assigns the role and creates no Thread or run.
  Use `proposalAgents` for placed Project members eligible to execute work.
  The `workflows` previews include the current version, steps and `available`
  flag. Availability checks membership and Placement. Dispatch checks capacity
  and Computer capabilities separately.
  Archived history remains readable.
- `PUT /api/v1/projects/{id}/manager` accepts `expectedVersion` and `agent`.
  Send a profile such as `{"displayName":"Atlas","executorKind":"codex","defaultRole":"planner"}`
  to create or update the private bot. Updates preserve the Agent ID. Send
  `agent: null` to delete the bot and retain discussion history. Reassigning
  a private bot through `agentId` or roster changes is rejected.
- `POST /api/v1/projects/{id}/manager/conversation` creates a new Project
  Conversation on each request and returns `threadId` and `agentId`. The current
  Project Bot joins as its first Agent participant. The Thread snapshot and
  summary carry `projectLeadDiscussion: true`. Messages without an explicit
  recipient go to the current Lead when dispatched.
- `GET /api/v1/projects/{id}/manager/overview` returns live Project context,
  complete task counts, recent tasks, capacity, and retrieval coverage.
  The manager's MCP overview includes Project Workflow previews with up to
  120 steps across complete definitions and signals omitted definitions with
  `workflowsTruncated`. The brief includes the first 240 characters of step
  instructions and up to three acceptance criteria of 160 characters each.
  Project reader tools omit these previews.
- `GET /api/v1/projects/{id}/manager/proposals?threadId={threadId}` returns the
  most recent 50 proposals scoped to the owner's requested Project Thread.
  Pending proposals containing creates can offer `discussionRefs` from the
  same Thread. Each option identifies a completed Project Bot discussion
  by `roundId`, opening `messageId`, timestamp and a short topic.
- `POST /api/v1/projects/{id}/manager/proposals/{proposalId}/apply` accepts an
  `idempotencyKey`, optional `expectedRevision`, optional `operationIds`, and an
  optional `fields` map keyed by operation ID. It atomically applies selected
  edits through ordinary task operations. A stale Task or invalid prerequisite
  rejects the whole batch. Retrying an identical application key and payload
  returns the recorded result; reusing the key for a different payload conflicts.
  For a new Task, `fields.assignedWorkflowId` selects one existing Project
  Custom Workflow. It excludes Agent and Team assignments. A proposed Workflow
  records `workflowVersion` on its operation. A create operation may include a
  `rationale` of up to 1,000 characters alongside `fields`.
  Apply must include `workflowReviews` keyed by operation ID for every selected
  Workflow and every proposed Workflow the owner replaces or clears. Each
  entry is the reviewed `{"id":"…","version":2}` or `null` for explicit removal
  together with replacement fields. A missing review, changed version or
  unavailable selection fails the whole batch with HTTP 409. A fresh review
  can choose the new version. Applied creates include `taskId` and
  `atApplication` (`ready`, `waiting` or `unassigned`) as historical context.
  Optional `discussionRoundId` selects one of the offered references for the
  new Tasks. The Task event stores IDs and a timestamp. The owner's Task
  review resolves the topic only while the original Thread is still accessible
  in the same Project. Moving the Task removes the association.
- `POST /api/v1/projects/{id}/manager/proposals/{proposalId}/dismiss` settles a
  pending proposal without changing tasks.

New tasks stay in backlog. Applying changes does not start work, accept review,
answer a Wait, or reconcile execution. Disabled and archived Projects refuse
new manager work and proposal applications.

`POST /api/v1/daemon-nodes/{id}/project-manager/tools` remains a compatibility
adapter. It requires node authentication plus the currently dispatched command
and lease, and validates the pinned manager Project/Agent run context rather than
a canonical Thread ID. New daemons route both native MCP and isolated host/guest
calls through the MCP bearer-token API using a command-bound token held in daemon
memory. Both MCP paths expose scoped reads, Task/Automation management and proposal
staging, never owner Apply. The legacy JSON adapter retains its read/proposal
operations. See the [Project Bot guide](guides/project-bot.md)
for runtime installation and rollout requirements.


### Relay MCP bearer-token API

`POST /api/v1/mcp/tokens` (owner session) accepts `{name, projectIds?}` and returns
`{id, token, ...metadata}` once, with `Cache-Control: no-store`. All Projects
must belong to the caller. Explicit Project lists grant read-only Project access;
omitting `projectIds` also enables standalone Task/Automation management and reads
of owned Projects. Neither form grants Project Bot authority. Tokens expire after 90 days. `GET /mcp/tokens` lists
metadata only; `DELETE /mcp/tokens/{id}` revokes the owner's token.

`POST /api/v1/daemon-nodes/{id}/mcp-token` uses the enrolled Computer credential
and returns a separate MCP token scoped to its owner and Computer. Optional
`{commandId, leaseId}` binds it to an active command, including standalone runs;
authentication stops when that run ends. Each issued run token lasts at most
24 hours; the daemon refreshes near expiry using the same active command/lease
scope. Concurrent requests share one refresh. HTTP 401 clears the refused token
for the next explicit call, but the refused request is never replayed automatically.
Every run may manage
the owner's standalone Tasks and Automations. Project reads require the admitted
Project's enabled roster identity. Writes and Task execution controls require
its current Project Bot. `tools/list` omits `relay_propose_task_changes`,
`relay_start_task` and `relay_stop_task` for readers, while still exposing
standalone mutation tools. Unauthorized Project writes return a tool error
`project_manager_required`; omitting `projectId` never bypasses stored resource scope.

`POST /api/v1/mcp` is the canonical MCP Streamable HTTP endpoint, hosted by
`backend/relay/mcp/` using the official Python SDK. It supports initialization,
notifications, `tools/list` and `tools/call` with stateless JSON responses. The
Python catalog defines Project reads, Task/Automation CRUD, Task execution controls, review
and Task proposal tools. The local Node
stdio bridge forwards messages unchanged. No separate MCP deployment is needed.
The SDK endpoint is registered directly as an ASGI route and is not enumerated
in FastAPI's generated OpenAPI schema. Its catalog and schemas are discovered
through MCP `tools/list`.

Enabled Project Agents with a run grant can create Tasks in Backlog. They can
edit or delete records they originally created as Tasks in that Project. The
creation event records the authenticated `createdByAgentId` and original work
scope. The current Project Bot can manage any Task in the Project and move
Tasks to Ready. Member deletions
preserve linked Threads. Automation writes, Workflow creation, and proposal
staging require the current Lead's run grant.

`relay_start_task` accepts `taskId` and optional `projectId` from a current Project Bot
run. It uses the Task's saved assignment and the ordinary Task dispatch path,
including prerequisites, capacity and Workflow approval gates. The response
includes `task`, `dispatch` and a nullable `threadId`.

When ordinary Project work enters execution, Relay records
`task.supervision_started` for the current private Project Bot unless it
already follows the Task. The reason `project` identifies automatic
supervision. No Task creation parameter is needed. The Task record’s
`supervision` includes the pinned `projectId` and `botAgentId`. During active
execution, `?view=record` adds `phase`, including `consulting` while the Bot
answers a question. The projection excludes the question and the reply.

The Project Bot sees supervision details in `relay_get_task` and the
recent Tasks in `relay_project_overview`. The checkpoint carries the
execution revision, Task event sequence, phase, outstanding question and
advice. The Task record retains milestone history in its events.

Independent execution reviews append a `task.activity` event with
`activity.reviewVerdict` (`on_track`, `scope_drift` or `uncertain`),
`reviewId`, `botAgentId` and execution `revision`. A conclusive verdict
references a one-based `evidenceIndex` in the private review input. The
activity message uses fixed text and contains no transcript excerpt.
A scope concern uses the same Task guidance limits as an Agent report.

Guidance follow-ups use `reviewVerdict` values `corrected`, `persisting`
or `uncertain` and link to the original request through `guidanceId`.
The Agent's own `guidanceState` stays separate. Reviews include
`reviewTokens` when the runtime reports a total. Missing usage is unknown.

- `relay_request_task_progress` accepts `taskId`, `requestId` and `topic`
  (`status`, `blocker` or `evidence`). Only the current Project Bot can ask.
  One question may be pending at a time, with up to ten explicit requests
  per execution. Retry with the same request ID and topic.
- `relay_task_progress` takes an empty object to read the question or a
  `milestoneId` and plain-text `summary` (up to 500 characters) to report.
  When a question is pending, answer it and pass the returned `sequence`
  as `questionSequence`. A stale answer leaves the question open.
  Relay derives the Task and sender from the active command. Reusing a
  milestone ID on that run with different text fails. Relay accepts up
  to 50 milestones per execution. Both ID fields accept 1–64 ASCII
  letters, digits, underscores or hyphens. Omit credentials, links and logs.
  The Project Bot receives the latest milestone even with Task updates off.
  Optional milestone fields include a stable, non-sensitive `errorCode`
  (same format as `milestoneId`) and boolean `scopeDrift`. When the read
  returns `guidance` (`stalled`, `repeated_error`, `scope_drift` or
  `unresolved`), include `guidanceOutcome` (`resolved`, `unresolved` or
  `declined`) with the answer. A summary alone records an answer without
  asserting resolution. Reusing an ID with changed metadata fails.

`relay_stop_task` accepts `taskId`, optional `projectId` and optional `reason`.
It keeps the Task and its assignment and asks the daemon to stop any active
execution. The response includes `task`, a nullable `threadId` and `outcome`
of `idle`, `stop_requested` or `settled`.

This endpoint is separate from Service Connections' `/api/v1/connection-tools`;
its MCP tokens do not authorize external-provider calls. See the
[implemented tool architecture](system-architecture.md#41-implemented-mcp-boundaries).

Every request requires `Authorization: Bearer <MCP token>`; browser cookies alone
are refused. All responses are `no-store`, untrusted browser Origins are refused,
and each concurrent request has its own grant. Requests are limited to 128 KiB;
serialized tool results are limited to 1 MiB. Authenticated GET/DELETE return 405
(`Allow: POST`); there is no resumable session or server event stream.

Older JSON clients and workspace helpers retain these compatibility routes,
which delegate to the same Python authorization and operations:

| Route | Behavior |
| --- | --- |
| `GET /api/v1/mcp/projects` | List only Projects in token scope. |
| `POST /api/v1/mcp/projects/{id}/tools` | `{tool, arguments}` for overview, tasks, task, review, activity, threads, thread, workspace metadata, or propose. Scope and ownership checked on every call. |
| `POST /api/v1/projects/{id}/manager/conversation` | Owner session: create a new Project Conversation without dispatching a run. |

`propose` accepts `arguments.operations` with the same validated operation format
as manager proposals. Direct MCP proposals have `source: "mcp"`, token provenance
and the Project Bot's actual run ID. They remain pending until the owner applies them with
a browser session. MCP bearer tokens cannot use owner mutation endpoints.


### MCP renewal and manager handover

An enrolled Computer can check its standalone MCP credential with
`POST /daemon-nodes/{id}/mcp-token` and `{existingToken}`. Healthy grants return
metadata and `renewed: false`, with no plaintext token. Within seven days of
expiry, or after expiry, the backend atomically revokes the old credential and
returns its replacement once with `renewed: true`. Revoked/unknown grants return
403 and cannot be renewed. Renewal cannot be combined with a command scope.

Manager reassignment, whether through PUT manager or PATCH Project members,
changes only the roster. It writes nothing to any Thread: the manager Thread
keeps its participants and history, and the former holder stays an ordinary
Agent that may still be addressed there. Every round in a Project — Task
run, Automation occurrence, Thread message, or continuation — resolves manager
capability from its pinned roster, for the holder's assignment only, alone or
beside other Agents; proposals keep their own Thread/run identity. A computer without `project-manager-mcp` still runs the holder,
without the tools, and the manager view reports
`project_manager_update_required`. Older Threads may carry the retired
`thread.project_manager_assigned` event; it still replays.


Thread follow-up queues are database-backed `session.queue` events. The owner
may `enqueue` text with a stable message `id`, `remove`, `edit` (take the message
back into a local draft), `revise` text in place, `promote` a message to send next, `steer` to send a
message to the running agent now, `pause`, or `resume`.
`import` accepts legacy browser messages in a paused queue. The response is
`{ messages: [{ id, text, addressAgentIds?, addressTeamId?, revision?, deliveryUnknown? }], paused, sending?, live?, error? }`.

For addressed messages the composer sends `revise` with the message `id`,
replacement `text`, and current `revision` (initially zero). This increments
the revision and keeps the original recipients, queue position and enqueue
receipt. A stale revision, active send or uncertain delivery returns 409.

`steer` first hands the message to the live run when the run's Computer
advertises `live-messages` and the message names only the working Agent or has
no explicit recipient. The queue records `live: { id, commandId, until }`,
holds the message from edits and other sends, and queues a `run.steer` command.
Google Antigravity can steer an active turn through a second prompt in the
same ACP session on Computers running its adapter with a live-message broker.
The Computer's `run.steered` answer settles it — `delivered` removes the message
from the queue and appends a `user.live_message` event (shown in the transcript
as the person's message, marked as sent while the agent worked; it is not a new
user turn, but later runs see it in their conversation history). The command
acknowledgement and Thread changes commit together. An `unavailable` or
`failed` reply can stop the addressed run while the steer is pending.
A reply after Stop leaves the queue paused. If a newer run is active, the
message stays queued until the Thread is free. An `unknown` reply or a missing
reply at `until` (two minutes) pauses the queue with `error: "live_delivery_unknown"`.
The affected message carries `deliveryUnknown: true`. Resuming the queue or
sending a different message skips held messages. Only an explicit `steer` or
`promote` of the held message releases it. Undoing removal restores its hold.
The daemon deduplicates replays of the same command while allowing a new
command for the same message. Backends that accept `unknown` set `reportUnknownDelivery: true`
on `run.steer`. Updated Computers answer `unavailable` before handing an
unnegotiated steer to a runtime.
Without live delivery, `steer` stops the current execution and
sends the message next.
Enqueue retries use durable receipts, including after a message has been sent.
There are at most 20 messages, each at most 100,000 characters. Leading mentions
resolve when enqueued; runtime placement and authorization are checked again
at dispatch. Editing a message another client already took returns 409.

The existing task scheduler dispatches one queued message per thread per tick,
through ordinary collaboration admission. It requires confirmed execution exit
and holds automatic dispatch while the thread needs human input. Failed
admission retains the message and pauses the queue. An interrupted dispatch
retries with the same idempotency key after a five-minute claim lease. A
`steer` request holds the queue until the stop is recorded. The chosen message
then waits for confirmed exit. An execution that never reached a Computer is
cancelled immediately. Explicit `promote` and `steer` requests have a short-lived
dispatcher that checks for exit between scheduler ticks. Disabling
`RELAY_TASK_SCHEDULER_ENABLED` disables the regular sweep. Cancellations pause
the queue by default. Clients may pass `preserveQueue: true` to keep its state.

### Legacy Project Team workflow definitions

These Team fields/routes remain compatibility adapters. New clients use the
independent Project Workflow endpoints documented below.

`POST /api/v1/teams` and `PATCH /api/v1/teams/{id}` (including admin
variants) accept the opt-in contract below. Responses and Team events preserve
these fields. Legacy Teams omit both fields and keep their existing behavior.

| Field | Type and validation |
| --- | --- |
| `projectId` | Nonempty string, at most 128 characters; live enabled Project owned by the Team owner. Once set it cannot be removed, cleared or changed. |
| `workflowSteps` | Ordered array of 1–64 steps; required with `projectId`. Replacing it changes the saved order. It cannot be cleared to restore legacy execution. |
| step `id` | Client-assigned stable string, 1–64 ASCII letters, digits, `_` or `-`; unique within the workflow. Preserve it when editing/reordering a step. |
| step `name` | Nonempty string, at most 200 characters; free text, not an Agent role. |
| step `agentId` | Nonempty string, at most 128 characters; one pinned Team member. Repeated assignees across steps are allowed. |
| step `instructions` | Nonempty string, at most 8,000 characters. |
| step `expectedOutputs` | Optional list of 1–32 required report output names. Required on the first three steps of the legacy four-step Parallel Workflow. |
| step `maxRetries` | Integer from 0 to 3. Defaults to 0. Each additional attempt needs fresh approval if gated. |
| step `executionMode` | Use `parallel` to join the previous stage or `review` for an independent reviewer outside the preceding stage. Omit for a sequential step. Incompatible with `repeatOnChanges` and legacy `parallelWithPrevious`. |
| step `parallelWithPrevious` | Boolean. Set to `true` on the second step of a four-step Parallel Workflow. The first two steps use different Agents, and the fourth step has an Agent distinct from the third. The parallel group and the sequential review loop are mutually exclusive. |
| step `acceptanceCriteria` | Optional array of up to 32 nonempty strings, each at most 2,000 characters. The Agent checks these criteria. Evidence is optional. |
| step `kind` | Deprecated compatibility metadata (`work` or `deployment`); omitted for new steps. Steps have no predefined type. |
| step `requiresApproval` | Boolean; defaults to `false` for every step, independently of legacy `kind` metadata. This records future per-attempt gates; W1 cannot approve or execute them. |

Text is trimmed before persistence. Unknown step fields and unknown workflow
Team write fields are rejected. Both fields must be supplied when opting an
existing legacy Team into workflow mode. A workflow cannot also specify a
non-null `collaborationStyle` or enable the legacy `humanApproval` policy;
clear those legacy settings explicitly during conversion. A workflow is not a
Pipeline and never falls back to role ordering.

Every create/update rechecks all members, including unchanged rosters: each
must be a live enabled Agent owned by the owner, an enabled Project Agent,
and actively placed on the Project's Computer. `computerId` must match that
Computer (inferred on creation when omitted). Rejected writes leave the Team
snapshot and event sequence unchanged. Agent removal can retain historical
step assignees; a subsequent definition save must repair the invalid roster.

Only the Project owner's signed-in user session can create, update or delete
these definitions. Administrator status, admin bearer tokens, chat service
credentials and Computer credentials confer no workflow management authority.
The admin routes apply the same owner rule. The owner can delete an invalid or
archived Project's Team without restoring its roster first.

No database migration is required: the fields live in existing Team snapshots
and authoritative `team.created`/`team.updated` events. Names remain unique per
owner, as with legacy Teams. Project manager Team lists exclude workflows
belonging to other Projects on the same Computer.

The internal Python session reducer additionally recognizes `workflow.started`
and `workflow.gate_decided` for a frozen run and revision-bound gate ledger.
`POST /api/v1/teams/{teamId}/workflow-runs` starts a frozen first attempt;
`/workflow-gates` is an alias. The body contains exactly `requestId` (UUID string)
and `taskGoal` (nonblank text, at most 20,000 characters). The Project owner's
login session and an enabled workflow Team are required. Live Project, roster,
Placement and Computer checks precede admission.

The server atomically creates a Project-scoped Thread, `workflow.started`, and
a durable prepared request bound to the frozen assignments. A pending first-step
gate creates no daemon command or execution reservation. An ungated first step
publishes one `run.start` through the existing daemon queue. Publication and
request linkage share the database transaction; a refused start leaves no Thread.
Success returns the Thread snapshot (201). Unknown fields/invalid input return
400; invalid live admission or unavailable Computer capacity returns 409.

Retain the request UUID for retries. Reusing the same owner, Team and UUID with
the same goal returns the frozen Thread, without resetting its gate or delivering
another command. A different goal returns 409. Definition edits do not rewrite
an existing run. A linked command is replayed as existing work, without rerouting
its assignee. A cancelled Thread cannot be reopened. Different UUIDs create
separate Threads. Cancellation/deletion requires the owner's login session;
service headers with an owner cookie cannot confer that authority. Cancellation
remains available after live Agent admission becomes invalid.

For an existing ledger, `POST /api/v1/threads/{sessionId}/workflow-decisions` records a gate
answer or recovery action. Its JSON body must contain exactly `kind` (`approve`, `reject`, `retry`, `rework`, `cancel`, `answer`, `pause`, `guide` or `resume`),
`workflowRunId`, `workflowStepId`, `workflowAttempt` (positive integer),
`assignmentId`, and `expectedRevision` (nonnegative integer). An `answer` also
carries `answer` (1–4,000 characters after trimming). A `rework` also requires
`redoStepId`, the step to repeat. All decisions bind to the current attempt.
On a ready step with continuation enabled, `pause` prevents its next automatic
continuation and `guide` requires an `answer` for the next attempt. Each is
accepted once per attempt. Neither interrupts a delivered command. A paused
continuation accepts `resume` with optional `answer` and exactly the additional
budget fields listed in `requiredBudget`. Their values are integer increases
at least as large as the listed minima, up to 10,080 for `extraMinutes` and
100,000,000 for `extraTokens`. Guidance uses the same bounds as answers.
The server supplies
the audit actor, event identity and timestamp. Unknown fields are rejected.
The response includes the updated Thread with its current `execution` phase,
so clients can show an admitted retry or answer immediately.
When a Workflow awaits approval, awaits input, or is blocked, its prepared
request has no live attempt. Thread reads report `execution.phase: "terminal"`
with `workflow_waiting_for_human` or `workflow_blocked` as the blocking reason.
A Task Workflow keeps its Thread until the owner resolves the gate or stops
the Workflow. Stop and delete can cancel a standalone chat's prepared request.

A step that stops with a blocked round result carrying a question (`note`,
optionally `options`) records an attempt result with status `question` and parks
the ledger at `awaiting_input` (a linked Task reads `waiting_for_human`) instead
of `blocked`. Only `answer` or `cancel` applies there. An answer allocates the
step's next attempt, sets the ledger to `ready` without asking the step's
approval gate again, and queues it with every earlier question and answer for
that step in its brief. Like retry, it requires exit evidence for the asking
attempt.

Only the owning user's real login session may decide; service actors (including
service headers with an owner cookie), Computer credentials and foreign admins
are refused. The live Project must still belong to that owner and match the
frozen Computer. Approval revalidates the frozen roster's enabled Project
membership, Agents and Placements. Definition edits do not rewrite the waiting
run. Rejection remains possible with a disabled assignee.

Success returns the updated Thread snapshot (200). Invalid bodies return 400;
a missing Thread returns 404; ownership violations return 403; stale, duplicate,
closed or mismatched attempts and invalid live approval admission return 409.
Approval, the gate event and current-step publication share one transaction;
conflicting decisions cannot both consume the same revision. A publication or
live-admission failure rolls back the approval and command. Approval sets the
ledger to `ready` and queues exactly one command for the frozen current attempt;
`agentRuns` and the durable request record the execution. Rejection sets
`blocked` and queues nothing. Imported ledgers without the linked prepared
request are refused; this endpoint does not invent execution linkage for them.
No client should use the legacy decision route for workflow gates.

**Sequential execution and owner recovery are supported by the workflow-specific
adapter (W2b).** Each command requires a daemon advertising both `round-result`
and `workflow-results`. The latter guarantees the daemon forwards the verified
`runId` with the structured report; older clients must update before dispatch.
For a successful step the Agent writes the run-bound result with outer
`status: "done"`, matching `runId` and `work.status: "done"`. Completion
evidence is optional. For a step without a required handoff, the matching
`runId` and outer `status: "done"` suffice.
Every frozen `expectedOutputs` name requires a nonblank value. When supplied,
output maps contain at most 32 entries, keys at most 2,000 characters, values at most
8,000 characters, and at most 65,536 characters combined. The normal work report
validation also applies. These are attributed reports, not backend verification
of artifact correctness or satisfaction of the acceptance criteria.

`workflow.step_finished` records the attempt result and advances the frozen
index on successful execution with the required outputs, decisions and checks.
New runs freeze `requiresStepDecision: true` on each assignment.
For them, `optionalReport: true` makes evidence optional but still requires
a decision. Without the assignment flag it also permits missing reports.
Older events retain their original requirements and reasons during replay.
Failures can retry within the step allowance or block for the owner.
A retry carries the previous attempt's
recorded failure reason into the new step brief when one is available. Earlier
successful results, including evidence and any recorded outputs, are included in
every successor's assignment brief. Repeated assignees retain distinct step/attempt
identities. The final successful step completes the Thread. No legacy repair,
consultation, delegation or report-reminder policy applies.

An optional integer `maxContinuations` (0–10) permits
automatic continuation after a confirmed, successful exit with a run-bound
`continue` report. New runs default to 5 when omitted. Earlier frozen
runs retain 0 when omitted. A bare outer `done` paired with only an inner
`blocked` counts as empty progress on new runs under
[ADR-044](adr/044-workflow-step-decisions.md). Optional integer
`continuationMinutes` (0–10,080) and `continuationTokens` (0–100,000,000)
limit further continuation within one review iteration. Zero means unlimited.
The result retains `workflow_result_not_done` and records `autoContinue`
(1-based) for a scheduled attempt or `continuationPause` (`pause`, `stalled`,
`limit` or `budget`) for a blocked step. The latter requires owner recovery.
Clients should use the current assignment and revision from the refreshed
snapshot. See [ADR-043](adr/043-workflow-continuation.md).

Each step accepts optional `maxRetries`, an integer from 0 to 3. Omission means
0. The editor initializes new steps to 1. An automatic retry requires matching
`run.executing` and confirmed terminal evidence. Execution failures, invalid
reports and missing required outputs or review fields are eligible.
Questions, explicit blocks, uncertain delivery, cancellation, admission failures,
review decisions and verification failures are ineligible. A step with a required
check can retry automatically only after a nonzero exit before verification.
The failed result stores `autoRetry` (1-based) when it creates a new attempt.
That attempt repeats its gate and keeps successful siblings and the current
`loopIteration`. A new review iteration or owner retry starts a fresh allowance.
Exhaustion leaves the step blocked. Clients refresh the Workflow Run on
`workflow.step_finished` to get its authoritative assignment and revision.

A successor gate remains `awaiting_approval` until the owner approves that exact
attempt/revision. Ungated successors revalidate the live Project, current enabled
roster membership, pinned Logical Agent/Placement, Computer and executor before
publication. Invalid admission records `workflow.admission_blocked` and requires
owner retry. Transient capacity/liveness unavailability leaves the successor
prepared and unreserved for recovery; it does not rerun completed work.

`retry` is accepted only for a blocked attempt with no live command, running
Agent projection or active execution reservation. Terminal projection or an
explicit owner reconciliation must have settled the previous execution first.
It appends `workflow.recovery_decided`, allocates the next deterministic attempt
identity, preserves the frozen definition and successful predecessor outputs,
and requires a fresh approval if the step is gated. Stale/concurrent retries
return 409 and cannot publish two commands. `cancel` records the owner decision
and cancels the workflow without requiring a valid live roster. Delivered
execution reservations remain held until daemon exit or recorded human
reconciliation; late success cannot advance a cancelled workflow.

An owner retry can adopt a correction to the assigned Agent's model or
reasoning effort. Sequential rework applies the same rule to the first step
of the loop. The server records the updated Agent version and model policy in
`workflow.recovery_decided.retryProfile`. Clients cannot supply this field.
The retry and later pending steps for that Agent use the corrected settings.
Completed results and active branches keep their original assignments.
Changes to instructions, skills, tools, runtime or Computer still prevent
the retry from adopting the new version.
If the model still rejects the reasoning effort, a sequential retry returns
409 with `detail.code` set to `unsupported_reasoning_effort` and a readable
`detail.message`. The blocked attempt remains available for retry.

Parallel Workflow Runs use the same decision route. Each attempt still
carries its own binding. Synthesis waits for both accepted investigations,
and review waits for synthesis. The final review submits `work.outputs.reviewVerdict`
with `pass` or `revise`, plus `reviewFeedback` when changes are requested.
An owner can send `kind: "rework"` with the blocked review attempt binding and
`redoStepId` from an upstream step. Relay allocates fresh attempts for the
selected step and its dependent steps, retaining the other branch's output.
`parallelSteps` and `parallelDelivery` describe step status and command delivery.
Accepted results carry the `inputAssignmentIds` they consumed.

An isolated command includes `workflowIsolation.parentRequestId` so the BoxLite
Daemon Node can retain the original capture across retries and restarts. A
heartbeat can include `workflowSnapshotRequests` with up to 50 parent UUIDs.
Only submitted terminal Workflow parents belonging to the authenticated node
appear in `settledWorkflowRequests`. An absent response field releases nothing.

The existing `/execution/reconcile` route additionally requires the workflow
owner's real session. For an interrupted workflow that has not been cancelled,
it records both `session.execution_reconciled` and `workflow.interrupted`, leaves
the current step blocked, and permits a separate explicit retry. It never
converts human assertion into successful execution evidence.

Terminal projection and cursor updates are atomic. Prepared successor recovery
uses the same ledger-bound admission adapter; published commands are never
recreated on replay. Workflow events are authoritative and materialize on
restart. Project Tasks may assign a workflow Team only in that Team's Project.
`POST /tasks/{id}/runs` and the background scheduler (assigned Tasks and Automation
occurrences, acting for the Task owner — `tasks/workflow/scheduled.py`) enter the
dedicated adapter: Task dispatch claim, frozen
Thread, durable workflow request, `task.execution.claimed` generation and Task/Thread
link commit atomically. Gates and retries retain this generation and request;
stale generations cannot publish successors or change a newer Task owner. A gate
projects `waiting_for_human`, a failed/rejected step `blocked`, and complete workflow
success follows the Task's existing acceptance policy (`review` for human acceptance).
Cancellation retains delivered execution reservations until exit/reconciliation.
When a workflow step asks its owner a question, its linked Task records a
`waitingRequest` of kind `question` with a stable per-attempt `questionId`,
`inputQuestion`, and optional `inputOptions`, plus `waitingSessionId`. Task list
and detail responses expose this through the shared `awaiting` projection.
Answering through `/threads/{id}/workflow-decisions` or cancelling clears the
wait; another question from a later attempt receives a new id.
Task Activity reads all linked Threads' frozen ledgers, including every failed and
retried attempt, outputs, evidence, timestamps and decisions. Generic Agent-run,
conversation, legacy approval and unsupported staged-command recovery remain
fail-closed with `team_workflow_execution_unavailable`. Standalone or another
Project is refused with `team_workflow_project_mismatch`.

The web client (W2c) projects `workflow.started`, `workflow.gate_decided`,
`workflow.interrupted`, `workflow.admission_blocked`, a `cancel` recovery
decision, and a cancelling `session.status` exactly as the session reducer does
(`web/src/lib/workflowRuns.ts`). It does not recompute a step result
(`workflow.step_finished`) or a retry's next attempt identity: those, and any
event whose revision does not match the cached run, mark the thread as owing a
snapshot, and the client refetches `GET /threads/{id}` instead of guessing.
`backend/tests/unit/test_workflow_client_parity.py` pins the shared fixture
`web/tests/fixtures/workflow-events.json` that both sides are tested against;
regenerate it with `RELAY_UPDATE_FIXTURES=1` after an intentional reducer change.
The W3 editor, run start, thread progress and decision slip use only the routes
above. Integrated release verification, including themes/device sizes against a
real backend and daemon, remains W4; this API does not claim release readiness.

### Independent Workflows

Custom definitions have exactly one immutable scope: a Project, a legacy Team,
or a standalone Computer. Standalone definitions belong to the signed-in User
and accept `computerId` instead of `projectId` or `ownerTeamId`. Their steps name
that User's Agents placed on the Computer. Project definitions apply within
their Project; Team definitions retain their existing direct-run contract.
The owner-session API is `GET/POST /api/v1/workflows`,
`GET/PATCH/DELETE /api/v1/workflows/{id}`, and
`POST /api/v1/workflows/{id}/runs`. List accepts optional `projectId`; run
accepts `requestId`, `taskGoal`, and optional eligible `teamId`. Team-owned
definitions additionally require their owning Team and an execution `projectId`.
A new run freezes `workflowSnapshot`, retaining `teamSnapshot` as a wire alias.
Project runs also freeze `projectSnapshot` for the step briefs. A later run in
the same Thread uses the current Task goal in `taskGoal`. Each step still
checks live access before dispatch.

A custom definition can set `repeatOnChanges: {"fromStepId":"build","maxIterations":3}`
on one review step. The step ID must be earlier in the saved order, and the
iteration limit is an integer from 2 to 10, including the first pass. An
incremental step patch can remove the configuration with `"repeatOnChanges":null`.
The review reports `work.outputs.reviewVerdict` as `pass` or `revise` in its
completed report and supplies `work.outputs.reviewFeedback` for `revise`.
Runs with a loop expose the range, current iteration, and limit under `loop`.
Results for steps inside that range include `loopIteration`. At the automatic
limit a `revise` verdict blocks the review with `workflow_loop_limit_reached`.
The owner can send `kind: "rework"` to the Workflow decision route with the
current review binding and `redoStepId` equal to the frozen `fromStepId`.
This allocates fresh attempts from that step through the review, carries the
latest findings, and requires fresh approvals. The iteration increases once
per decision and may exceed the unchanged `maxIterations`. A further `revise`
blocks again. Other targets, stale decisions and rework on an execution failure
return 409. A `retry` on the same block reruns only the review.
If admission fails after rework, the response shows the new step as blocked
with `admissionError`. Retry that step after correcting the problem. The
review findings carry forward and the retry consumes no additional iteration.

For independent Tasks, create a standalone definition with `name`, `computerId`,
`workflowSteps` and optional `enabled`. List its definitions or choices with
`GET /api/v1/workflows?scope=standalone` or `?scope=standalone&view=choices`.
The management page uses `?scope=standalone&view=preview` for step summaries
and reads `GET /api/v1/workflows/{id}` for the selected definition. Previews
omit step instructions and acceptance criteria. Choices include `computerId`,
`stepAgentIds`, and `kind` when present. The existing unscoped
`view=choices` remains Project-only. `scope=standalone` cannot combine with
`projectId` (400 `workflow_scope_invalid`). Names are case-insensitively unique
per User and Computer. A duplicate name returns 409 `workflow_name_taken`.
Assign it through `assignedWorkflowId` on an independent Task with the same
`computerId`, without `assignedAgentId` or `assignedTeamId`, then start using
`POST /api/v1/tasks/{id}/runs`. The Task uses its durable Task Workspace and
the existing Workflow approval/recovery routes. Standalone definitions do not
use the Project-only `POST /workflows/{id}/runs` entry. Ready Tasks use the
same execution path through the scheduler. Standalone Automations select the
same definitions. Their occurrences retain the Workflow assignment.
Migration 0136 also updates the dispatch queue index so Ready independent Tasks
with only `assignedWorkflowId` are discovered by the scheduler.

Migrated Build → Review and Lead-led definitions have `kind: "predefined"`,
`workflowSteps: []`, and a `predefined` object containing `template`,
`memberAgentIds`, `leadAgentId`, `memberConfigs`, `acceptanceCriteria`, and
`humanApproval`. The choices response can include `legacyWorkflows` for
displaying saved assignments, with `stepAgentIds` derived from those members.
The runtime compiles the saved roles and approval policy when an already
assigned Task starts. The owner can rename or soft-delete the definition.
Changes to other fields, including `enabled`, return 400
`workflow_predefined_immutable`. New assignments and direct starts of a
predefined workflow return 409 `workflow_retired`. A retry of an already
accepted direct start can still return the original Thread. Workflow creation
accepts custom steps.

#### Legacy standalone Team conversion

After schema 0136, enabled startup repairs copy eligible standalone Team
defaults and Team-owned custom definitions into Computer-scoped Workflows.
`RELAY_STARTUP_REPAIRS=0` disables this data repair. Schema upgrades alone do
not convert the records.

Task resolution uses the explicit `assignedWorkflowId`, then its
`collaborationStyle`, then the Team default. The repair records `computerId`
and replaces `assignedTeamId` with `assignedWorkflowId` through Task events
in one transaction. The repair creates no runs. The first imported default
uses the Team ID when available. Other copies use deterministic UUIDv5 IDs.
Copies retain `legacyTeamId` and `legacyWorkflowId` for provenance. Repeated
startup repairs reuse existing imports and preserve owner edits.

The repair preserves source Team records, original Workflow definitions,
historical events, and frozen runs. Project Tasks, Project definitions, and
Project-scoped defaults retain their existing behavior. Invalid ownership,
missing or split Computers, unavailable Agents, disabled selections, retired
Pipeline selections, and workspace conflicts remain unchanged. Startup logs
name each skipped record and its reason. Refused Team rosters retain their
original Lead and members across restarts. Active dispatch claims and
dedicated custom Workflow runs defer Task conversion until a later startup.
Existing ordinary Team rounds finish using their frozen manifests.

#### Legacy Team compatibility APIs

The compatibility Team profile reads `GET /api/v1/teams/{teamId}?view=preview` for Workflow
previews and its members' Agent placements. The Team roster keeps the smaller
member summaries.
The roster editor reads `GET /api/v1/teams/{teamId}/member-choices` for Agent
choices on the Team's Computer and current members who may have moved. Both
responses carry the placement fields needed for Computer labels and routing.

Team assignment uses `PUT/DELETE /api/v1/teams/{teamId}/workflows/{id}/link`.
Unassignment preserves the definition.
The owner can read `GET /api/v1/teams/{teamId}/workflow-choices` for enabled
Project Workflows whose steps fit the Team roster and whose Projects are active
on the Team's Computer. It returns Workflow IDs, names, and Project IDs, along
with IDs and names of Projects used by the choices or linked Workflows.
Already linked eligible Workflows remain in the projection. Project-scoped Team defaults use
`PUT/DELETE /api/v1/teams/{teamId}/workflow-defaults/{projectId}` (PUT body:
`{workflowId}`). They materialize in `projectWorkflowDefaults`.

Task and Automation assignments may include `assignedWorkflowId` without
`assignedTeamId` for a Computer-scoped custom or migrated predefined Workflow.
Project Tasks retain Project-owned definitions and `preset:*` choices from
the enabled Project roster. Legacy Team selections keep their compatibility
contract. Every run still checks live participant access and Computer scope.
See [Teams and Workflows](guides/team-workflows.md) for payloads, compatibility,
and migration 0129's forward-only recovery boundary. See
[ADR-027](adr/027-standalone-task-workflows.md) for the standalone scope and
legacy conversion decision.
