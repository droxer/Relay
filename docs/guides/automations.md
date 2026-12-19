# Automations

An Automation is a routine Task definition. A trigger creates an occurrence,
which uses the normal Task dispatch path to a Daemon Node. The backend never
executes an Agent Runtime. The product says Automations; storage, events, and
API fields retain `routine*` names.

## Configure and operate

- New Automations complete successful runs automatically. Choose **More
  options → Run completion → Require review** to accept runs yourself. Changes
  to this setting apply to future runs. Existing Automations keep their saved
  setting.
- Workflow approval gates and missing required evidence still pause the run
  for attention. Open the Runs tab for run history or configure reporting
  separately to receive notifications.
- Choose up to five triggers, combined with OR: schedule, Task event, run event,
  or webhook. At most one webhook is allowed. With no triggers, the automation
  shows **Manual runs only**.
- Schedules support hourly, daily, weekday, weekly, monthly, one-off, and
  five-field cron forms. Cron fires no more often than every 15 minutes.
  Select an IANA timezone; an unspecified zone uses
  `RELAY_TASK_SCHEDULER_TIMEZONE`, then the server's zone.
- Pause a definition to stop automatic firing. Run now remains available on an
  owner-paused definition, subject to admission and rate limits.
- A Relay pause records a cause: rate limit, repeated failed occurrences,
  missing target, or invalid schedule. Resolve the cause and use Resume.
  Resume clears pending events and recomputes the next scheduled run.

Three consecutive failed occurrences pause an active definition. A failed
agent turn inside a round is not itself a failed occurrence. Schedule fires
are exempt from the non-schedule hourly cap
(`RELAY_AUTOMATION_MAX_RUNS_PER_HOUR`, default 6).

Use the [API reference](../api.md) for the exact trigger schema, failure-counting
rules, owner/assignee permissions, preview, Run now, Resume, and webhook endpoints.
Webhook tokens go in `X-Relay-Automation-Token`, never in a URL; rotation returns
a plaintext token once and stores only its hash.

## Notify via Project Bot

In a Project’s **Automations** tab, create or edit an Automation. When the
Project has a private Project Bot and a bound Feishu or Telegram Channel,
**Notify via Project Bot** appears beside the schedule. It starts off. The
names under the switch show which private Channels will receive reports.
Choose **Notifications** to set the mode, provide reporting instructions,
select lifecycle alerts or send a test. With a bot alone, choose **Post
reports in Relay only**. Standalone Automations have neither option.

- **Always** reports every automatically completed run.
- **Only when relevant** uses the Agent's findings. A stable incident key
  suppresses repeated alerts for 24 hours unless severity changes or the
  incident recovers. Missing evidence prompts a review.
- **Exceptions only** skips successful completions. Failure, human attention,
  automatic pause and start alerts each have a separate switch. Accepting
  reviewed work does not generate a second completion notice.

The Project Bot can also configure these preferences in conversation. For
example, ask it to send a private Channel report for the morning digest only
when a critical issue changes. Use **Edit bot** to pause reports across the
Project. Connecting another Channel affects future reports for Automations
with Channel delivery enabled. Removing a bot suspends reporting until the
owner explicitly enables it again.

The Runs tab shows delivery per Channel and separate report token usage.
Reply to a specific private message to discuss that run. Confirm before
retrying an uncertain delivery since the provider may have received it.
If a Channel predates verified delivery destinations, send `/link` privately
and link it again in Channels. Check and activate it before sending a test.

### Operating reports

Apply migration `20261219_0149` and restart the API and background worker.
Reports share the scheduler enable switch and run in both embedded and
external worker modes. Enable Channels on both backend and web builds and
set `RELAY_PUBLIC_WEB_URL` for external deep links. A daemon advertising
`automation-report` can compose a report with Codex, Claude or Pi using
bounded Project evidence and a separate restricted invocation. Other
runtimes or unavailable bots use a basic status message. Each report row
also serves as its durable outbox entry. Provider sends happen after commit,
with retries after 1, 5 and 30 minutes for confirmed transient failures.

## Delivery and recovery

Project Tasks and Automation occurrences retain Direct Delegation and Handoff.
An individual Agent can delegate to another enabled Project member and receives
control back to verify the result. Delegation respects the Agent's target
restrictions and the shared Computer boundary; membership is rechecked before
the delegate is dispatched. A Handoff transfers the next turn to an enabled
Project member while retaining the same Thread and Task execution scope.

Every trigger passes through the same pending state. Firings coalesce behind a
running occurrence; missed schedule slots collapse into one catch-up. Pending
events expire after 24 hours. Self-origin events, own occurrences, and chains
beyond depth 3 are excluded.

Task and session stores produce transactional `automation_outbox` records.
`backend/relay/automations/` owns normalization, schedule evaluation, the clock,
matching, and firing. Persistence owns routing projections and cursors; the
scheduler invokes the service and dispatches ready Tasks.

Discovery and routing are bounded by `RELAY_AUTOMATION_OUTBOX_BATCH`. Broadcast
pages, pending delivery, occurrence creation, and routing progress commit
together. See [backend operations](backend-operations.md#bounded-automation-discovery-and-routing)
for scaling and migration cautions, and [background jobs](background-jobs.md)
for the worker configuration.

## Compatibility and upgrades

Use `routineTriggers`, `routineState`, and `routineNextRunAt` for new writes.
Legacy events still replay through the pure model upgrade. A legacy definition
with no next date becomes Run-now only. The clock seeds missing next-fire times
because a reducer cannot resolve the server's timezone.

Apply migrations before starting the matching backend and worker release; follow
[the migration guide](../../backend/migrations/README.md). During a legacy-to-v2
cutover, stop the old scheduler: it does not share the v2 transaction lock.
Regression tests live in `backend/tests/` and `web/tests/`; completed delivery
plans and test transcripts are retained in Git history.
