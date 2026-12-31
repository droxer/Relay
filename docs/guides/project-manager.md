# Project Bot and Relay MCP

A Project works with or without a bot. To add one, open the Project dashboard
and choose **Create Project Bot**. Give it a name, choose an Agent Runtime
and role, and optionally set the model and level. Pick one of six robot icons.
The same icon and name appear on the dashboard and in discussion replies. The Computer is fixed to
the Project. The bot appears only in that Project. For example, type
`@Atlas What should we tackle next?` in a Project Conversation.

Use **Edit bot** to change its profile while keeping its identity. You cannot
replace it with another Agent. **Delete bot** removes it from the Project
and keeps existing Tasks and discussion history. A bot coordinates work.
Other Agents execute Tasks, Automations and Workflow steps. Manage those
Agents in **Collaboration**.

Each click on **Discuss** starts a new Project Conversation (`useProjectLeadDiscussion` →
`POST /projects/{id}/manager/conversation`). The menu offers everyday
topics (`web/src/lib/projectLeadTopics.ts`: project update over the last seven
days, what needs me, next tasks, plan work) that open a new Thread with an
unsent question drafted in its composer.

Reopen private bot discussions in the Project's **Discussions** tab.
A new discussion starts with the bot as its first participant. Messages to
the bot resolve within the Project at dispatch, including queued follow-ups.
The owner can also select or mention individual Agents.

To start a Project Conversation, open **New chat** and choose a **Project**
below the composer. **New discussion** in the Project's **Discussions** tab
preselects that Project. You can change or clear the selection before sending
and keep the text and images in your draft.

In the Project's **Discussions** tab, the row menu lets the owner pin, unpin,
or delete a discussion. **Select** lets them delete several discussions with
one confirmation. If a deletion fails, that discussion stays selected for retry.

The role reads live Project records, updates the backlog, assigns work, reviews
evidence, starts and stops Task execution, manages Automations, and saves
reusable Workflows through Relay MCP. The bot can also stage batch Task changes.
The owner reviews proposals in the Thread, selects operations, and applies or
dismisses them. Proposal application uses ordinary validation, revision checks
and idempotency, and leaves new Tasks in backlog. The owner accepts outcomes
and reconciles runs.

### Review a proposed assignment

Ask the bot to plan a change and explain how it should be checked. The bot
can recommend a single Agent or an existing Project Workflow for each new
Task. Compare the steps, approval requirements and rationale. Edit the goal,
acceptance criteria and prerequisites as needed. When two Workflows are
plausible, you can choose one or leave the Task unassigned. If a Workflow
changed while you were reviewing it, review its latest steps and select it
again. An unavailable Workflow cannot be applied.

A Task created from this review keeps the confirmed Workflow version. If the
definition changes before a manual or scheduled start, the Task blocks before
any step runs. Inspect the updated steps and approvals. The signed-in owner
can [confirm the new version through the API](../api.md#reviewed-workflow-assignments)
and start the blocked Task again. Changing the assignment explicitly removes
the earlier confirmation.

If this Thread has earlier completed group discussions led by the bot,
choose a source discussion to attach to the new Tasks. The selector shows
up to 20 recent rounds. Leaving it empty keeps the Tasks independent of
those discussions. Task review links to the original Thread and provides a
download for the selected round. A discussion is context for a decision.
Execution reports and checks still supply the evidence for acceptance.

Use the links on the applied proposal to open the new Tasks. The labels
describe the moment of application. Check the Task for its current state
before starting it. With Task updates enabled, the bot flags missing execution records,
failed checks and missing deliverables. A successful run can omit its
completion report. When a supervised Task
finishes, the bot checks up to 20 direct dependents and identifies Backlog
Tasks whose prerequisites have all cleared. You decide whether to start them.

## Ask the bot to lead a discussion

Start a text message with the bot and the Agents you want to hear from.
For example, send `@Atlas @Lin @Sam Can we release Friday?` Atlas frames
the decision and asks Lin and Sam for evidence. Each gets a turn before
Atlas asks follow-up questions or gives a recommendation. Atlas calls out
missing answers and disagreements and can suggest who should take each
next step. The discussion itself cannot change Tasks or start work.

Mention only the bot for a direct question. Leave the bot out to let the
other Agents discuss the question themselves. Pause holds the next turn.
Stop ends the discussion without requesting a final recommendation.

## Capability resolution

Relay stores the private Agent with its Project and identifies it by
`botAgentId`. Existing linked bots remain supported. A legacy lead alone gives
no management access. The round manifest pins the Project, Agent and binding revision.
Only the holder's assignment receives management tools. Setup drafts use
a separate planning contract. Proposals appear in the Thread that produced them.

Every other enabled Project Agent runs with a `project_reader` scope, the
existing wire name for Project member access. It can read the overview, Tasks,
Automations, review evidence, activity and Threads. It can create Tasks in
Backlog and edit or delete Tasks it created through Relay MCP. The backend
records the creating Agent on `task.created` from the authenticated run, so
the permission follows the Agent across runs and survives assignment changes.
Older Tasks with no recorded creator are managed by the Project Bot or owner.
Member deletions preserve linked Threads.

Only the holder's `project_manager` scope grants Project-wide Task management,
Task execution controls, Automation writes, Workflow creation and proposal
staging. Transfer the bot role explicitly in **Project → Collaboration** before removing
the current bot while other members remain. The catalog uses the current
roster and bot. Project members see an overview limited to Project metadata,
and their catalog omits management operations.

The backend requires an issued Project grant as well as live roster membership.
Reader scopes go to Computers advertising `project-reader-mcp`. Setup runs,
out-of-roster runs, and runs without the required Computer capability receive
no Project access. The Project workspace scope also blocks standalone work.

Holding the role never stops an Agent from running. On a Computer that does not
advertise `project-manager-mcp`, the holder runs without the tools and the
manager view reports `project_manager_update_required` to the owner.

`GET /projects/{id}/manager` reports the holder, candidates, availability reason
and proposals. Its historical Thread ID refers to the Project's original shared
bot discussion when that record exists.

## Local Agent Runtimes

After registering a local Computer (`sandboxMode: none`), the daemon installs
Relay MCP into each ready Codex, Claude Code, OpenCode, or Pi runtime.
Codex uses its TOML `mcp_servers`; Claude uses `mcpServers`; OpenCode uses
its local `mcp` configuration. Pi receives a user extension that connects to the
same stdio MCP server and registers its advertised tools. Restart an already open
Agent Runtime to load the configuration. Direct local CLI sessions can use it,
as can Relay-started local sessions.

Every installed server has a stable `relay-projects-<computer/backend hash>`
name, avoiding the permission broker's `relay` server and other Computers. The
installer preserves other servers, settings and JSONC comments. It records the
entries it owns and refuses an unowned or edited entry with the same name.
Concurrent installers use an exclusive installation lock with an owner PID;
a dead owner's lock is reclaimed, while an active installer remains exclusive.
An unowned lock abandoned before its owner file was written becomes reclaimable
after two minutes. Configuration conflicts preserve user changes and report the
affected runtime, server name, and configuration path for review against the
ownership record at `~/.relay/mcp/installed-servers.json`. Invalid TOML or
JSON/JSONC reports the file to repair without printing its contents. A busy lock
or filesystem error reports a retrying installation failure rather than a blocked
configuration conflict. An unsafe lock stays blocked for inspection. Other
runtimes are still configured.

Setup reconciles beside command polling: transient failures retry with backoff,
ready configurations are rechecked every 15 minutes, and newly ready runtimes
trigger immediate reconciliation. The daemon records `mcp-status.json` in its
private state directory; `relay-daemon doctor` reports ready, retrying, blocked or
stale status. Revocation stays blocked until explicit reconnection. Managed
launches verify their own runtime configuration before execution and fail closed
on configuration conflicts.

Installing or updating the Computer client warns about saved Relay MCP failures
(including conflicts, retrying, stale or unreadable status) and continues when
backend authentication and workspace checks pass. It preserves runtime settings
and the saved MCP status; the daemon reconciles after startup. An explicit doctor
check still reports the MCP failure. Updating alone does not resolve an edited
or unowned runtime entry.

The installed process is the bundled Node executable and `relay-mcp.js`, with
`--config <private-config.json>`. `relay mcp --config <path>` is also available
through the installed Relay control CLI. The config contains a backend URL and
a token-file path. Neither runtime config nor Project workspace contains the token.

## Token authentication

The local bridge forwards MCP messages to `POST /api/v1/mcp` with
`Authorization: Bearer <MCP token>`.
It permits up to eight outstanding requests, pausing stdin at that limit.
Initialization and its initialized notification remain ordered; subsequent
responses can arrive out of order and clients must match their JSON-RPC IDs.
Clients must await a call before sending another that depends on its result or mutations.
The managed-run file bridge also permits eight active requests, so a slow tool
does not hold up unrelated calls. Shutdown waits for accepted work to settle.
It does not forward the daemon credential or use a browser cookie. The backend
stores only a SHA-256 digest; issuance returns plaintext once with `no-store`.

For standalone local CLI sessions, an enrolled Computer obtains a 90-day token
using its existing daemon credential.
That token manages only standalone Tasks and Automations bound to its Computer.
It cannot read or mutate Project work. It cannot act as a Project Bot, and stops
working if the Computer is retired or ownership changes. Tokens can be revoked
individually. Reconciliation checks the saved credential with the backend and
renews it within seven days of expiry, including recovery after expiry. Renewal
revokes the old token and issues its replacement atomically. Existing server
processes read the token file for each call, so rotation needs no runtime restart.
A revoked or unknown credential is never automatically replaced. After checking
the reason, explicit reconnection removes only that Computer's
`credentials/mcp.token` and restarts its daemon; enrollment is the authority to
request a fresh credential.

Owners can also issue a 90-day token restricted to an explicit list of owned
Project IDs using `POST /api/v1/mcp/tokens`. These explicit Project grants are
read-only and do not grant standalone access. Omit `projectIds` for an owner
grant that manages standalone work and reads owned Projects. Save the returned token in a private
file (mode `0600`), outside the Project, and point a private server config at it.
List token metadata with `GET /api/v1/mcp/tokens`; revoke with
`DELETE /api/v1/mcp/tokens/{id}`. Metadata never returns the token or its hash.

## Managed run credentials

The daemon advertises `relay-work-mcp` for transport on every run. Older clients
are marked outdated and must be updated to expose standalone work tools. The
installer manifest uses the same capability list as daemon registration.

Relay-managed native processes receive daemon-owned `RELAY_MCP_RUN_CONTEXT`
metadata in their execution environment. It contains an optional Project ID and a path to
the run's host transport, never a credential. Codex configuration explicitly
forwards that environment variable, and Claude configuration expands it into the
MCP child's environment. OpenCode inherits the process environment; Pi's
extension spawns its MCP process with the same environment. Before each managed
launch, Relay checks its owned runtime configuration independently of standalone
token health. Revoking a standalone token does not substitute a new broad grant
or prevent a separately authorized managed run from using its own scope.

An installed Relay MCP server in a managed process uses only that run context.
Other Projects/backends are refused. Standalone runs manage only Tasks and
Automations bound to their Computer. Project runs stay in their admitted Project; none of these processes fall back
to the standalone Computer credential.
The daemon proxy lazily obtains a command-bound MCP token and calls the same
MCP API using that token. Isolated runtimes use their host/guest transport to the
same proxy. The run token stays in daemon memory, outside the workspace and
Agent environment. Its Project access is limited to the admitted Project and it stops authenticating
when the run ends. Each issued token lasts at most 24 hours; the daemon refreshes
it near expiry while the same command/lease remains authorized. Concurrent calls
share the refresh, and a late refusal for an older token cannot discard a newer
one. A refused request is not replayed automatically; a 401 clears its credential
for the next explicit call. Proposals retain the
actual Logical Agent, run and producing Thread. Each call rechecks enabled
roster membership. Transferring the role immediately revokes the former
bot’s Project-wide write authority. An enabled former bot retains
member permissions. Subsequent rounds resolve the new holder.

These are tool-request scope guarantees. Native runtimes share the owner's OS
account; host filesystem isolation requires a sandbox rather than file modes
alone. Configuration forwarding is checked against the runtime sources:
[Codex](https://github.com/openai/codex/blob/main/codex-rs/rmcp-client/src/utils.rs),
[Claude](https://code.claude.com/docs/en/mcp),
[OpenCode](https://github.com/anomalyco/opencode/blob/dev/packages/opencode/src/mcp/index.ts).

## MCP tools

The dedicated `backend/relay/mcp/` module owns the catalog, schemas, MCP protocol,
authorization and dispatch. It uses the official MCP Python SDK with stateless
JSON Streamable HTTP at `POST /api/v1/mcp`, inside the existing backend deployment
and lifespan. It calls existing Project application operations directly; no
additional service, port or Python installation on Computers is required.

The local Node process handles newline stdio framing and authenticated HTTP
forwarding. It forwards messages and negotiated protocol metadata without a
second catalog or tool dispatch table. Managed messages travel through the
existing daemon transport with a daemon-held run token. Pi discovers tools from
the hosted catalog.

Every HTTP request authenticates independently, including initialization and
notifications. Cookies do not grant MCP authority. Request-local grants remain
isolated across concurrent calls. Origin checks use the backend policy; all
responses carry `Cache-Control: no-store`. Authenticated GET/DELETE return 405
because this endpoint offers no server event stream or resumable session.
Requests are bounded to 128 KiB and tool responses to 1 MiB, including both text
and structured content. HTTP redirects are refused; errors exclude credentials
and internal exception details. Backend URLs require HTTPS, except loopback HTTP
for local development. Existing `/mcp/projects` JSON routes remain compatibility
adapters over the same Python operations for older clients and workspace helpers.

- `relay_list_projects`: discover token-visible Projects.
- `relay_project_overview`: current brief, roster, counts, flow and availability.
- `relay_list_tasks`, `relay_get_task`, `relay_task_review`: current Task records
  and evidence, including revisions for proposed edits.
- `relay_create_task`, `relay_update_task`, `relay_delete_task`: direct Task management.
- `relay_start_task` starts an existing Project Task from the current bot's run.
  Use `taskId` and optionally `projectId`. Relay uses the saved assignment and
  enforces prerequisites, capacity and Workflow approval gates. The result
  contains the Task, dispatch outcome, and Thread ID when available.
- `relay_stop_task` requests a stop for a Project Task's active execution.
  Use `taskId`, optional `projectId` and optional `reason`. Relay keeps the
  Task and its assignment. `stop_requested` indicates that the daemon still
  needs to confirm exit. `settled` and `idle` report the other outcomes.
- `relay_list_automations`, `relay_get_automation`, `relay_create_automation`,
  `relay_update_automation`, `relay_delete_automation`: Automation records,
  schedules/triggers, assignment, pause/resume and deletion.
- `relay_create_workflow` saves a reusable Workflow in the Project of the current
  bot run. Pass `projectId`, `name`, `workflowSteps` in execution order, and
  optionally `enabled` (defaults to `true`). Each step takes `id`, `name`,
  `agentId`, `instructions`, `acceptanceCriteria`, and optional `requiresApproval`.
  The tool returns the saved definition for use in Project → Workflows.
- `relay_project_activity`, `relay_project_threads`, `relay_get_thread`: scoped
  activity and conversation history with bounded coverage.
- `relay_propose_task_changes`: stage create, update and prerequisite operations
  for owner review. Proposals record MCP provenance and the bot's actual
  daemon run. Pi adds the installed server suffix to tool names.

Work lists and creates accept optional `projectId`; omitting it selects the admitted Project for a Project run and the current
Computer for a standalone run. Get/update/delete use `taskId` or `automationId`; the stored record's Project
determines authority even when no `projectId` was supplied. Create/update take
`fields`. Use `assignedAgentId` or `assignedWorkflowId` to assign Project work.
Automation fields include `routineTriggers` and `routineState`
(`active`/`paused`). Lists are bounded to 100 snapshots with a keyset `nextCursor`.
Standalone Agents may manage only their Computer's standalone work. Enabled
Project Agents may read Project work, create Tasks, and edit or delete their
own Tasks. The admitted Project Bot can manage any Project Task, move Tasks
to Ready, control Task execution, and stage proposals. Local Computer and
owner tokens carry their own scopes. Writes cannot change resource
ownership or move work between Projects. Proposal application, acceptance and
execution reconciliation require browser owner authentication. Assigning ready
work or activating an Automation may let the scheduler
dispatch it through the ordinary daemon path.

Replacing or clearing a saved Agent or Workflow assignment requires owner
approval. MCP updates that attempt it return
`task_assignment_approval_required`. The owner can edit the assignment in
Relay. An Agent can also propose changing a Project Task's Agent assignment
for the owner to apply. An unavailable assigned Agent remains assigned.

## Verification and rollout

Migrations 0113 (proposals), 0114 (Connections), 0115 (MCP token digests) and
0121 (bounded Project reads and Unicode search) must run before serving this
version. See [the 0121 rollout and rollback procedure](backend-operations.md#project-mcp-read-migration).
Rebuild and install the Computer client advertising `project-manager-mcp`; older
clients run the bot without its tools until updated. Native provider
sessions are not simulated by the browser fixtures; actual stdio/API transport,
configuration preservation and authorization have separate tests.

The role-as-flag model needs no migration: stored rosters with the legacy
`project_manager` role are upgraded when read, and the retired
`managerInitialized` field is dropped from responses. Projects the removed
startup backfill never reached simply show the role as unassigned until the
owner picks a holder. `backend/tests/api/test_project_manager_api.py` covers the
flag, handover without Thread rewrites, read-only views, multi-Agent rounds and
older Computers.

### Transport hardening evidence (2026-11-07)

These journeys came from the MCP latency/reliability review: Agents must keep
Unicode arguments intact, receive complete responses, continue beyond 1,000
calls, make independent calls concurrently, and retrieve small Project pages
without loading unrelated records or full histories. Native managed MCP must
keep its backend credential in the daemon and avoid per-call subprocesses.

RED checkpoints `a46d626e` and `4678be24` preserve the failing regressions:
split UTF-8 was corrupted, a delayed response write caused a JSON parse error,
the file bridge stopped at 1,000 calls, a slow Connection call blocked later
calls, Project reads reached forbidden full-history helpers, and the native
IPC module and search migration were absent. The corrected implementations
pass the same targets, with additional security and interoperability checks.

| Guarantee | Regression target | Verification |
| --- | --- | --- |
| Split UTF-8 survives; slow stdout bounds accepted work | `relay-mcp-hardening.test.ts` | Real subprocess streams |
| Responses publish atomically; calls continue past 1,000 | `relay-mcp-hardening.test.ts` | Delayed-write fault injection and 1,009 file requests |
| Native IPC authenticates, multiplexes, bounds frames and stops with the run | `relay-mcp-native.test.ts` | Private sockets, bad capabilities, oversized/malformed frames and disconnects |
| Connections overlap calls with at most eight active and preserve initialization/EOF | `connection-tools.test.ts` | Real local HTTP server and stdio subprocess |
| Native and file transports preserve Python Project scope and proposal provenance | `test_relay_mcp_transport.py` | Real Node → daemon proxy → Python round trips |
| SQL pages retain Unicode/literal search, exact totals and owner scope without full histories | `test_project_mcp_query_bounds.py` | SQLite and PostgreSQL API/store checks |
| Backfill retries and rollback preserve records | `test_mcp_read_bounds_migration.py` | 501-row SQLite backfill and populated PostgreSQL downgrade/upgrade |

Commands run after implementation:

```bash
npx tsc -p packages/tsconfig.json
node --test dist/packages/relay-daemon/tests/relay-mcp*.test.js \
  dist/packages/relay-daemon/tests/project-manager.test.js \
  dist/packages/relay-core/tests/connection-tools.test.js
uv run --project backend --extra dev pytest \
  backend/tests/api/test_project_manager_api.py \
  backend/tests/api/test_project_mcp_query_bounds.py \
  backend/tests/api/test_relay_mcp_api.py \
  backend/tests/api/test_relay_mcp_protocol.py \
  backend/tests/api/test_relay_mcp_transport.py \
  backend/tests/unit/test_mcp_read_bounds_migration.py -q
```

Results: 28 Node checks and 49 backend checks passed. A disposable PostgreSQL
run also passed 17 schema-drift checks and 42 Project/MCP API checks. Node's
test coverage measured 90% lines / 84% branches for the new native transport and
shared stdio module; pytest-cov measured 100% for the new SQL read module and
86% across it and the Project read dispatcher. Coverage includes executable
transports; it does not establish behavior of every external Agent CLI release.

A 30-call local no-op comparison measured file transport p50/p95 at
116.36/118.41 ms and native IPC at 0.025/0.087 ms. These are transport-only
measurements on one workstation, excluding backend/storage/provider work.

The production build and 846 React tests passed. The broad Node run passed
3,007 checks and failed three model-discovery checks, also reproduced on the
pre-fix baseline. The security-dependency entrypoint found an installed
`deepmerge` 4.3.1 instead of the repository's vendored `4.3.1-relay.1`; its two
failures also reproduce on baseline. The broad backend run passed 3,804 checks
and exposed three failures: two absence-of-configuration tests needed isolation
from local dotenv files, and an older migration test needed to seed rows before
downgrading away the new writer's column. Those test fixtures were corrected
and their owning targets rerun. No user configuration or live database was
migrated as part of this change.

## Consulting other Agents

Mention the Project Bot and the Agents you want to consult. The bot frames
the question and gathers replies. Agents can answer together when the
Computer has capacity. Check delivery and answer previews above the composer.
Pause holds new turns while current replies finish. Stop ends the discussion.

A plain follow-up goes to the Project Bot. Mention an Agent to address
that Agent directly, or choose **Continue with group** to ask the same
participants again. **Retry summary** uses the recorded discussion.

## Coordinating execution

Ask the Project Bot to check the existing Task first. For example, “Check
#12, tell me what is blocking it and start it if it is ready.” The bot can
read its assignment, check progress, review evidence and request an update.
Starting the same active Task again returns `task_execution_active`.
A replacement assignment needs owner approval. Create a separate Task
for a distinct deliverable and link its prerequisites as needed.

An unaddressed action in a Project Conversation goes to the bot when one
is configured. Address a worker directly for a separate conversation.
For a group discussion, invite the bot and the Agents together. A targeted
question from the bot uses a tool-free turn on supported Computers. The bot
cannot send execution directly to another Agent from a conversation. If its own
runtime fails, Relay does not transfer the bot's work to a specialist.
Agents executing a Task can still collaborate within that Task.

## Task supervision

Choose the Agent or Workflow that should do the work. When execution starts,
the Project’s private Bot automatically follows the Task, whoever created it.
The Task record shows the Bot and follow-up status beside the assignment.
Tasks the Bot created or proposed for you to apply keep their existing
supervision. The Bot receives the result at review or completion and
checks verification and dependent Tasks. Ask it “Which Tasks need me?”

On a supported Computer, an individual Agent can ask the Bot for a next
step when progress stalls. The Bot reads the goal, Project context and
question in a tool-free turn. The same Agent resumes and checks the advice.
A decision reserved for you opens a question in the Task Thread. Each
round allows up to two consultations. These use additional Agent turns.
Notify only disables this exchange. Teams, Workflows and Tasks with a
verification check keep their own execution steps and still get supervision.

An Agent with Relay MCP can report a milestone at a natural checkpoint.
For example, it can report that the API contract is ready, three checks
passed and a deployment decision is pending. The Project Bot can ask for
status, evidence or blockers. The Agent picks up the question on its next
progress check. A quiet Agent may never check in. Relay never stops a run
to force an answer.

After 15 minutes without a meaningful change, Relay checks the existing
execution and Computer. A live run gets a progress check. A lost
execution gets a recovery recommendation. Waiting for capacity, prerequisites
or approval is tracked separately. The bot can identify dependent Tasks
that are ready for normal scheduling. Backlog Tasks still need assignment,
and required approvals remain with the owner.

### Proactive guidance

In Assisted and Autonomous modes a private Project Bot can advise the
assigned individual Agent while a Task is running. A confirmed live run
without a milestone for 15 minutes gets a progress check. Three consecutive
milestones with the same error code prompt a change of approach. When the
Agent flags work outside the Task goal, the Bot asks it to narrow the change.
The Bot can also spot a change of direction during independent execution review.

Codex and Pi can receive a live reminder on Computers with live messages.
The Agent can also read the advice through Relay MCP or when it resumes
within the same execution. Delivery does not prove the issue was resolved.
Check Task history for the suggestion, any live delivery receipt and the
Agent's response. The Agent can decline unsafe advice.

Guidance has a five-minute cooldown and a limit of three suggestions per
execution. Two consecutive unresolved or declined suggestions trigger an
in-app decision notice. The Agent keeps its assignment and approval rules.
Notify only keeps ordinary status checks. Teams, Workflows, Tasks with a
verification check and Automations do not receive proactive guidance.

### Independent execution review

For example, a Task asks the Agent to verify a release. The Agent says
it is redesigning a billing page but reports no blocker. At the next
eligible check, the Bot can compare that statement with the release goal
and ask the Agent to return to the original scope.

In Assisted and Autonomous modes Relay checks for review evidence after
a Milestone or at a 15-minute progress check. An eligible review uses one
extra tool-free Bot turn in a private Project Conversation. It compares the
Task goal with up to three recent Agent statements or changed file names
from the current run. It cannot inspect the workspace or see changes that
the runtime has not reported. Sending the Agent a live message excludes
that run from further independent review. Unchanged evidence is reviewed once, with
at least five minutes between reviews and at most three per execution.

Task history shows whether the work appears on track, outside the goal,
or unclear. Only a clear scope concern triggers corrective guidance.
An unclear result at a stall leads to a normal progress check. Reviews
require spare capacity, supported output and a Bot using Codex, Claude or
Pi. They work with private Task updates off. Choose Notify only to disable
them. Review never approves a Task or replaces its verification checks.

### Guidance follow-up

After the Agent answers a suggestion, the Bot can check whether the work
changed. For example, if the Agent says it fixed a scope problem, the Bot
looks for new evidence of work toward the Task goal. It excludes output
recorded before the suggestion. A follow-up uses the same three-review
budget and waits at least five minutes after the suggestion.

- **Corrected** returns the Task to ordinary supervision.
- **Persisting** can trigger a second suggestion asking for a concrete change
  and a way to verify it. If the issue persists again, the owner gets one
  decision notice and the Bot stops sending suggestions for that execution.
- **Uncertain** leaves the outcome open for new evidence.

No answer or no usable output means the Bot cannot confirm a correction.
An explicit unresolved or declined response still uses the normal guidance
rules. Follow-up never grants approval or stops the Agent.

To evaluate recorded follow-ups locally, run
`python3 backend/tests/benchmarks/guidance.py < reviews.json` with an
`activity` array from Task history. Optionally include a `labels` object
mapping review IDs to independent human judgments of `corrected` or
`persisting`. The correction rate covers conclusive Bot judgments.
The false positive rate counts persistent findings among human-confirmed
corrections. Missing denominators produce `null`. The report lists
inconclusive reviews and missing token totals separately.

## Task recovery

Open **Manage** for the Project Bot and choose **Task recovery**. The setting
covers new failures in ordinary Project Tasks, including Tasks you started
yourself. It also covers individual Workflow steps. Automations keep their
own failure handling.

| Mode | What happens |
| --- | --- |
| Notify only | Turn on **Task updates** for private notices. The bot adds no recovery guidance and never retries. |
| Assisted recovery (default) | The bot writes a suggested next step in Task history. You decide whether to retry or reassign. |
| Autonomous recovery | The bot can queue one eligible retry per Task. This can use an extra Agent run. Other failures get guidance. |

Relay can retry a newly rejected Task start when the Agent was offline
or its configuration was pending and execution never began.

For a failed read-only step in an isolated parallel Workflow, Relay must
have seen the step start and end. Full access on the Task or Thread
disables step retries, including while a retry waits for capacity.
BoxLite runs do not show tool permission prompts. The step must have no
Service Connection grants and require no approval or verification.

Successful steps keep their results. If another step is blocked or a
question is pending, you decide what to do next. Once you retry a step
or request rework, the bot leaves further retries in that Workflow run
to you.

For example, if one of two investigation steps returns no required output,
the bot can retry that step and keep the other result for synthesis. If the
retry fails, check the step report in the original Thread before trying again.
The bot can suggest another Project Agent and list affected Tasks. It never
reassigns work, answers a question, approves a step or accepts a result.

If the Bot cannot resolve a failure or confirm an execution, you get an
in-app decision notice. Open it to see the Task and any suggested next step.
Relay uses an existing approval, question or permission request when one
already covers the decision. No separate mute setting applies.

Changing recovery mode or renaming a Task can stop a pending intervention.
A current failure still reaches your inbox. Private Task updates are optional.

## Task updates

Turn on **Task updates** in Project Bot settings to receive a private update
when a Task finishes, fails, becomes blocked or needs your input. This setting
starts off. Supervised Tasks can also report milestones, round results,
delays and review requests. Relay combines milestones during a quiet window
of one minute. These private reports may consume Agent runs. Turning off
updates leaves supervision available when you ask the bot. Updates stay in
the Project Conversation. Automation reports and
Channel delivery have separate settings.
