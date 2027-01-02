# Relay Orchestration

Relay coordinates user-owned agents while keeping execution on registered
computers outside the control plane.

## Language

**User**:
The person who owns agents, computers, threads, tasks, and projects. Stored in
`users`; owner fields read `ownerUserId` / `owner_user_id`.
_Avoid_: Employee (the pre-rename name; old data and daemons are upgraded by
`backend/relay/core/legacy_names.py`), Member

**Channel**:
A User’s Feishu or Telegram connection for messaging Project Bots. Only its
owner can manage its credentials, pair their account, and bind it to one of
their Projects. Each active Channel binds to at most one Project Bot at a time,
and can be bound from either Project Bot settings or the Channel's own
configuration. An administrator has the same personal scope as any other User.

**Automation report**:
A Project Bot’s account of one Automation run or a request for attention.
The owner can enable reports in Relay or opt into delivery through the bot’s
associated private Channels. A report can reference a run without taking its
execution claim. Reporting and delivery have their own outcomes and never
trigger another Automation.

**Skill Publication**:
A user-owned, versioned bundle of agent instructions in the skill catalog.
`private` visibility permits only its owner to view and use it; `public`
visibility permits every signed-in User to discover and use it. Visibility
never transfers ownership: only the owner edits or deletes the publication.
Public visibility makes a skill available, while assignments choose which
agents receive it. The `org` assignment target is a delivery scope, not a
publication visibility.
_Avoid_: Organization-visible skill (the retired `org` visibility)

**Account**:
A User's login credential — username, password hash, role, preferences —
stored in `auth_accounts` and pointing at its User through `userId`. Sessions
belong to an Account.
_Avoid_: User (for the credential), Login

**Waitlist Entry**:
A person's request to try Relay, keyed by a normalized email. It is not a User
and owns nothing; an accepted Invite creates the User and Account and links the
entry to that Account (`accountId`).
_Avoid_: Lead, Signup, Applicant, Pending user

**Invite**:
A single-use, expiring credential issued to one Waitlist Entry. Redeeming it
creates an Account; only its SHA-256 is stored, and re-inviting rotates it. An
admin can invite an address that never asked; it still gets a Waitlist Entry,
so one address has one invite at a time.
_Avoid_: Invitation code, access key

**Password Reset**:
A single-use, expiring credential issued to one Account that lets whoever holds
it set that Account's password once; redeeming it signs every session out and
signs nobody in. Only its SHA-256 is stored, and issuing a new one retires any
earlier one for the same Account.
_Avoid_: Recovery token, reset code, magic link

**Computer**:
The product-facing execution host on which agents are placed and collaborate.
Personal Computer enrollment uses its stable host identity, scoped to its User;
a workspace directory path alone cannot identify a Computer across hosts.
_Avoid_: Machine, worker

**Daemon Node**:
The execution-plane runtime registered for one computer.
_Avoid_: Sandbox, agent

**Outdated Client**:
A Computer whose Daemon Node did not advertise every capability this backend
knows at its last registration. Derived on read (`clientOutdated` on node
records), never stored. A personal Computer can also have a newer release
available from the installer (`clientUpdateAvailable`) while supporting all the
backend's capabilities.
_Avoid_: Old version, stale daemon (stale means it stopped heartbeating)

**Notification**:
A notice in one person's inbox that something they own changed while they may
not have been looking: a Task they own or are assigned finished
(`task_completed`), a team awaits their approval before its next step
(`approval_requested`), a Computer they hold went online or offline
(`computer_status`), a Computer runs an Outdated Client or has a newer
client release available (`client_outdated`), or a Computer has a transport incident
(`computer_transport`). A transport incident updates one notice through recovery
without resetting its read or cleared state. Shared hardware no User holds notifies every admin. It
carries facts, not prose; muting a kind hides its notices without deleting
them.
_Avoid_: Alert, message (a Thread message), event (an event-log record)

**Logical Agent**:
The durable user-owned identity built on an Agent Runtime through a
Placement. Its configuration is independent of the computer that executes it,
and it does not own a workspace.
Once a Task or Automation names a Logical Agent, execution keeps that identity.
An Agent cannot replace or clear it, or substitute a Team; the User must approve
the change through an explicit assignment edit or an owner-applied Project Task
proposal. This applies equally to Project and standalone work.
_Avoid_: Executor, CLI

<a id="agent-role"></a>

**Agent Role**:
The responsibility a Logical Agent takes for its part of a round. Relay groups
roles by software development lifecycle (SDLC) stage. Each stage describes
the primary deliverable. A role can contribute earlier or return for repairs.

| Stage | Roles and stored IDs | Handoff |
| --- | --- | --- |
| Discovery and requirements | Research Analyst (`researcher`), Product Manager (`product_manager`), Data Analyst (`data`) | Evidence, scope and acceptance criteria |
| Architecture | Architect (`planner`) | Interfaces, risks and verification plan |
| Interaction design | Interaction Designer (`designer`) | User flows, states and accessibility needs |
| Implementation and maintenance | Software Engineer (`implementer`), Frontend Engineer (`frontend_engineer`), Backend Engineer (`backend_engineer`), Full-Stack Engineer (`fullstack_engineer`), Bug Fixer (`fixer`) | Changes, tests and regression evidence |
| Testing and verification | QA Engineer (`tester`), Security Engineer (`security`), Performance Engineer (`performance`) | Reproducible checks, findings and benchmarks |
| Code review | Code Reviewer (`reviewer`) | Blocking findings and evidence for rechecking fixes |
| Documentation | Technical Writer (`writer`) | Verified usage, migration guidance and limitations |
| Deployment | DevOps Engineer (`devops`) | Readiness, monitoring and rollback plan |
| Operations and feedback | Operations (`operations`) | Adoption, support feedback and follow-up work |

Pipeline and Lead delegation sort participating specialists in this order,
preserving input order within a stage. Custom Workflows keep their configured
steps. A stage grants no new permission to deploy or publish. The Bug Fixer
handles maintenance throughout the lifecycle. Failures go back for repair
and retesting, and rollout feedback informs new requirements.

Execute and review gives preference to the implementation roles for the
builder slot. It excludes Research, Product Management, Data, Design, Security,
Performance, Writing, DevOps and Operations from the reviewer slot.
Each role carries a charter
(`backend/relay/core/role_charters.py`) saying what it delivers and what it
leaves to the others. An optional **Role Level** (`roleLevel`: `junior` or
`senior`) qualifies an Agent Role's seniority on a Logical Agent or Team
member, enriching both display and the role's prompt charter without changing
Pipeline stage order. A round's lead is a coordinator, not a role. An agent has
its own role (and optional level), chosen at setup and editable on its profile;
a Team records a role (and optional level) for each member, starting from the
agent's own when it joins, and plays that one — changing the agent's role later
leaves the team's choice alone.
_Avoid_: Tech Lead (for the planner), job, persona

**Agent Runtime**:
A capability on a Computer that can execute one implementation such as Codex,
Claude, Pi, OpenCode, Google Antigravity, or Grok Build. `Logical Agent.executorKind` selects
the required runtime.
A Computer may bound concurrent runs separately for each Agent Runtime; all
runtimes also share the Computer’s total run capacity. Logical Agents using the
same runtime share that runtime’s capacity.
A Computer can report subscription usage for the provider account connected to
an Agent Runtime. The provider’s allowance can be shared across Computers and
other clients signed in to the same account.
A runtime is not an Agent and never creates one by registering. A connecting
Computer *offers* a **Default Agent** per ready runtime — an ordinary Logical
Agent named after the runtime — and its User accepts or declines each, once
per Computer and runtime. Computers enrolled before the offer existed were
seeded once, unasked. A Default Agent snapshots the runtime’s configured
default model into its model policy when created, if the Computer reports it;
otherwise it follows the runtime’s automatic model selection.
_Avoid_: calling the runtime itself the Default Agent, Agent identity

**Direct Delegation**:
A Logical Agent's bounded request for another eligible Logical
Agent to contribute to its work, without creating a Team. The requesting Agent
yields while the delegate works in the same Thread's workspace, then receives
the delegate's result and remains responsible for checking it and completing
the original request. A delegate's report is a claim, not acceptance. Both
Agents belong to the same User and run on the Thread's Computer; a Project
Conversation, Task, or Automation additionally limits delegates to its enabled
Project Agent roster, checked again before dispatch. Task and Automation
Handoffs also stay within that roster and retain the original work scope.
All eligible Agents are available by default, including Agents created later.
The User may restrict the requesting Agent's targets or disable delegation.
For an individual action, the requester sees each candidate's role, SDLC
stage, optional level and runtime. Choosing Delegate on a mention supplies the objective
directly. The selected Agent works first and the requester verifies its result.
Both turns use their own role and applicable Project instructions.
_Avoid_: Handoff (which transfers the next turn without a return obligation),
subagent (an Agent Runtime's own internal child, not a Logical Agent)

**Handoff**:
Transfers the next turn to another Logical Agent in the same Thread and
workspace. An individual action round can hand off once after the daemon
confirms a runtime failure. This includes a quota rejection that the Agent
Runtime could not recover from, even if the CLI exits successfully. A usage
warning alone does not trigger a Handoff.
Automatic handoff uses the failing Agent's allowed
targets. It prefers a different Agent Runtime for the same role or a
compatible implementation role. A specialist needs a replacement in the
same role, even when another specialist shares its stage. With no suitable
target the run fails and the User can choose a manual Handoff. Manual Handoffs use the selected eligible Agent. The
receiving Agent continues the original work with the failure and prior output
in its handoff context.

**Placement**:
The active binding of one Logical Agent to one Agent Runtime on one stable
Computer. The current Daemon Node is resolved at dispatch time and may be
replaced without moving or recreating the Agent or Placement.
_Avoid_: Assignment, deployment

**Node-scoped Team**:
A lead and member Agents bound to one Computer chosen when the Team is set up
(`computerId`). Every member's active Placement must be on that Computer; an
unplaced Agent or an Agent on another Computer is not eligible to join. A
Thread may address a Team only when the Team lives on the Thread's Computer.
_Avoid_: Cross-node team, shared-path team

**Workflow**:
A reusable process. A standalone **Custom Workflow** is owned by a User and
bound to one Computer. Its independent Tasks run in their own Task Workspace
without a Team or Project; step Agents must belong to that User and be placed
on that Computer. Existing Team- and Project-owned definitions retain their scopes.
A **Custom Workflow** defines
steps with an Agent, instructions, acceptance criteria, and an optional
approval gate. A **Parallel Workflow** is a Custom Workflow with one or more
groups of adjacent steps that can run concurrently on a BoxLite Computer.
The next stage waits for the whole group. Each step in a group receives an
isolated copy of the same workspace snapshot. Sequential work can write the
shared deliverable. Optional independent reviews use their own workspace
copies and can request rework. The Workflow Run holds one Task execution
reservation while each dispatched step holds its own attempt and capacity slot.
A sequential Custom Workflow may repeat one sequence of consecutive
steps when its review step requests changes, up to its saved iteration limit.
The owner manages it where it was created. A Team-owned Workflow runs with its owning Team through a direct Workflow Run.
A standalone Team's default and Team-owned custom definitions can be migrated to
Computer-scoped Workflows. Saved standalone Predefined Workflows retain their
roster, lead, and approval policy. The owner can rename or soft-delete a saved
Predefined Workflow. Legacy definitions and frozen runs remain readable.
A Project-owned Workflow is available to Tasks and Automations in that Project
without an assigned Team. Direct Workflow Runs may name an eligible Team. Using a Workflow never transfers its ownership.
A Project is selected for execution; its enabled Agents and Computer constrain
the actual participants. Team-owned steps also require membership in their Team.
Removing a Team's reference to a Project Workflow preserves that definition.
A **Predefined Workflow** assigns work by Team roles or by the roles of enabled
Project Agents: Execute and review or Lead delegation. Execute and review can run
with a single builder when it cannot fill the review role. Lead delegation
uses the first eligible worker to plan, delegate, and synthesize the result.
A lone worker completes the work in one turn. Saved Project configurations
can limit eligibility to specific enabled Agents. A Workflow with no
eligible Agent cannot start. Saved independent review policies require a second
eligible Agent. Tasks and Automation occurrences block until that role can be
filled.
A Team can set a Custom **Default Workflow** and a default for each Project.
Existing Tasks and Automations can still inherit their saved Team default.
Predefined Workflows are retired for new selections. Saved assignments and runs
keep their role-ordered execution. New Workflow selections use a Custom Workflow.
Incompatible selections are refused rather than replaced with another process.
_Avoid_: Collaboration style (a compatibility name for a Predefined Workflow),
Workflow Team (a legacy representation combining roster and process)

**Reviewed Workflow version**:
The version the owner confirmed for a Task when applying a Project Bot
proposal or reviewing a later edit. Relay checks it again when starting the
Workflow Run. An explicit change of assignment removes that confirmation.

**Auto**:
The assignment option in Quick Task and the new Task drawer that
recommends an eligible Agent or a
Temporary Workflow from the Task text and available roles. The owner sees
the proposed assignment before creating the Task and may override it.

**Temporary Workflow**:
An ordered Custom Workflow recorded on a single Task assignment. It runs
in that Task's Project or on its Computer. It is absent from the reusable
Workflow catalog. The owner can save a completed run's steps as a new
Workflow in the same scope.

**Workflow Run**:
One execution of a Workflow, recorded in a Thread. Project execution uses a
Project Thread with an optional Team. Standalone execution uses its Task's
Thread on the Workflow's Computer. Its definition and participants are
frozen when the run starts, so later edits or deletion of the Workflow do not
change its steps, acceptance criteria, or approval gates. Live Project access
and, when selected, Team membership still govern each step's admission.
The owner answers gates and handles stopped steps in the Thread or Task Activities.
A Task's execution remains linked to that Thread across gates and retries.
Assigned Tasks and Automation occurrences enter the same runtime through the
scheduler. A step may pause to ask its owner a question; answering reruns that
step with the answer while preserving the run's frozen definition.
A **Workflow step continuation** gives the same Agent a fresh attempt to
finish work it explicitly reported as incomplete and safe to continue. Each
step has a separate automatic continuation allowance per review iteration.
A pause preserves progress and lets the owner provide instructions or budget.
A step can allow up to three automatic retries after a confirmed failure.
Each retry gets a fresh attempt and repeats any approval gate. Retries keep
successful parallel results and use no review iterations. The retry limit
starts over when a loop returns to the step or the owner starts a new attempt.
Every loop iteration uses fresh attempts for its steps and carries the prior
review findings forward. A passing review advances the run. A review that
requests more changes at the automatic limit blocks the run for its owner.
The owner can send the work back for one more cycle from the configured
repeat point, recheck the review after a separate fix, or cancel the run.
Approval records a decision for a specific run, step, attempt, and revision;
it does not itself prove command delivery or execution.
_Avoid_: Workflow (when referring to an execution rather than its reusable definition)

**Thread Runtime**:
The computer selected when a thread is initialized. The selection is persisted
on the thread, cannot change after the thread starts, and bounds every agent
eligible to participate in that thread.
_Avoid_: Per-turn computer, movable thread

**Thread**:
The activity and conversation record for work, including Task and Automation
runs. The UI collection is **Activity** (活动); its types are **Chat** (会话),
**Task run** (任务运行), and **Automation run** (自动化运行). Deleting a Thread
removes its history and links; its Tasks, Automation runs, and Automations keep
their own lifecycle and are preserved. A Thread needed for Task execution,
a reply or an automatic continuation must stay until that work is resolved.
A Task-started Thread records its
originating Task. Activity displays other live Tasks linked to the same Thread.
Deleting a Task or Automation deletes the Threads for which it removes the last
live Task link. An Automation deletion also removes its run records.

**Standalone Thread**:
A Thread linked to neither a Task nor an Automation. It is an ongoing chat
without a persistent lifecycle status in the UI; live execution, requests for
input, and execution recovery still surface while relevant. A Project
Conversation can also be a Standalone Thread.

**Goal mode** (目标模式):
An explicit execution request in a Standalone Thread with completion criteria
and a time limit. Relay can dispatch further rounds of work and review. A
single Agent using a native goal lets its Agent Runtime control continuation.
A Project's standing goal does not enable Goal mode.

**Computer Workspace (UI)**:
The client surface for a Computer's standalone Threads, Tasks, and Automations.
The main navigation's Threads, Tasks, and Automations entries open global
collections. Opening a placed record resolves its owning Project or Computer;
unplaced work stays on its global record route, and local workspace tabs keep
their scope. This navigation scope does
not make the Computer's storage root a shared execution workspace: standalone
Threads and Tasks retain the isolated directories described below. Tasks and
Automations save a stable `computerId` before running; legacy unplaced work
can be explicitly placed from a Computer's Tasks or Automations tab.

**Thread Workspace**:
The writable work context of a Thread that belongs to neither a Task nor a
Project. Every Agent participating in that Thread shares it; no Agent workspace
survives or spans Threads.
_Avoid_: Agent Workspace, shared Computer workspace

**Thread Records**:
The `.relay/threads/<threadId>/` directory inside a Thread's bound workspace,
beside Relay's other control files in `.relay/`. `HANDOFF.md` records status,
progress, decisions, blockers, verification and next actions. It is the only
handoff file Agents maintain. Older `HANDOFF.json` snapshots remain readable.
Automation runs share one `HANDOFF.md` at `.relay/threads/<routineId>/` in
their bound workspace. Other Threads have their own records even when
several Threads share a Task or Project workspace. Older runs left them in
`.threads/<threadId>/` or `threads/<threadId>/`; the daemon moves them on the
Thread's next run.

**Artifacts Directory**:
Where a run writes generated deliverables, relative to its bound execution
workspace. A standalone Thread uses `<threadId>/artifacts/`; a backlog Task
uses `tasks/<taskId>/artifacts/`; each Automation run keeps its own
`tasks/<routineId>/artifacts/<taskId>/` inside the one Automation directory its
runs share. A Project has no artifacts directory: the Project workspace itself
(including a Linked Directory) is the deliverable location, and files go where
they belong in it. The backend names the directory on every `run.start`
(`artifactsDir`, null for a Project); a Computer without the `artifact-layout`
capability keeps the older per-run Automation directory and an `artifacts/` in
every workspace. Source code stays in its project location. Existing files keep
their paths; this convention guides new deliverables rather than moving files
that may already be referenced.

**Task Workspace**:
The writable work context shared by every round of one backlog Task
(`tasks/<taskId>/`), or by every run of one Automation (`tasks/<routineId>/`,
with per-run Artifacts Directories under it). It is bound once at first
dispatch (`task.workspace_bound`) and reused by every later round; a Computer
without task-workspace support is refused rather than degraded. A Task in a
Project uses the Project's workspace instead.
_Avoid_: Thread Workspace (for task rounds), round directory

**Node Workspace Root**:
Storage configured on a Computer that contains Thread Workspaces, each under
its `.threads/<threadId>/` directory. It is not a
workspace, identity, or scheduling boundary by itself.
_Avoid_: Workspace, Agent home

**Project**:
A user-owned collaboration boundary with one persistent workspace, an
ordered roster of Project Agents, and any number of Project Conversations.
Project Tasks and Automations may be assigned to enabled Project Agents, Project-owned Custom Workflows, or Predefined Workflows, without a Team. Standalone Tasks and Automations may be assigned to Agents or Computer-scoped Workflows. Legacy Team assignments remain readable. Eligibility is checked again when work is dispatched.
Project, Task, Automation, and Thread records are private to their owning User;
an Account's admin role and a Task's assignee do not grant access to another
User's records. Administrative hardware and account management are separate
authorities.
_Avoid_: Folder, Team

**Linked Directory**:
An existing directory on a Project's Computer that the Project uses as its
persistent workspace instead of one Relay creates under the Node Workspace
Root. This is the existing-project creation path: such a Project keeps the
name, brief, and roster its owner gives it, so setup drafting is offered only
for fresh projects, while planning further work is offered for either. The
Computer decides which directories may be linked; deleting the
Project forgets the link and leaves the directory in place. UI copy calls it
the project's folder — the folder is the directory, never the Project itself.
_Avoid_: Project path, mount, external workspace

**Project Agent**:
A Logical Agent enlisted in a Project with responsibilities inherited from
its Agent Role, plus optional Project-specific instructions.
The Agent's profile supplies its Agent Role and Role Level for display and
new runs, including the Pipeline stage and phase.
Each round records the identity it used in its snapshot.
_Avoid_: Project Member, collaborator

**Project Conversation**:
A Thread that belongs to one Project and therefore shares that Project's
persistent workspace and Project Agent roster. The owner can pin standalone
Project Conversations above the rest of the Project's **Discussions** list.
Pinning is a display preference and preserves the Thread's activity timestamp.
_Avoid_: Project, room

**Project Bot**:
An optional private Logical Agent created on a Project dashboard. Its name,
profile and identity belong to that Project. The owner can edit it in place
or delete it. It is absent from the account Agent list and cannot be selected
in another Project. The bot participates in Project Conversations, including
direct mentions and group discussions. It never takes Tasks, runs Automations
or performs Workflow steps. It coordinates the roster, explains progress and
priorities, manages Project Tasks and Automations, and can start or stop Task
execution. It can consult Agents and answer an executing Agent’s question
in a tool-free turn. In an individual Project Conversation action requested
by the User, it can initiate Direct Delegation and check the returned work.
Tracked execution stays in Tasks. The Project Bot can stage batch Task proposals. The
owner applies proposals, accepts work and reconciles executions. Other enabled
Project Agents can read Project records, create Tasks, and edit or delete the
Tasks they created through Relay MCP. Relay records the creating Agent on the
Task independently of its assignment. Project runs may access only their
admitted Project.
The owner can start a discussion from the dashboard or address the bot by
name in a Project Conversation. Edits preserve its identity and history.
The owner can enable active, linked Feishu and Telegram connections separately for each
Project Bot. Private text messages continue a Project Conversation for that
sender and bot. Deleting the bot removes its connection selection.
_Avoid_: Project Manager, Project Owner, global Agent Role

**Relay MCP**:
A Python MCP module hosted in the Relay backend, reached through a local Node
stdio bridge installed in an Agent Runtime. Python owns tool discovery, schemas,
protocol and Task, Automation and Project operations. The bridge forwards messages
using a private, revocable bearer token scoped to the user's Projects or Computer.
It exposes Project records and Task/Automation management. Project writes require
an explicitly granted Project run. An enabled Project Agent can create Tasks
and edit or delete the Tasks it created. The Project Bot can manage any Project
Task and controls execution, Workflows, Automations, and proposal staging. Batch
Task proposals still require a separate owner Apply.
Runtime configuration references a private token file rather than embedding
credentials in a Project workspace or prompt. Managed
runs use a separate run-scoped grant held by the Daemon Node, including runs
outside Projects. Standalone runs manage work only on their Computer; Project runs cannot
access standalone work. Project access stays limited to the admitted Project
and enabled roster identity. The standalone
Computer grant is never a fallback for a managed run. Capability is
resolved from the Agent's enabled Project role and pinned in its run context,
then checked against live roster membership and leadership on each call,
independently of which Thread carries the conversation.
_Avoid_: daemon token (a separate execution-plane credential), shell helper as MCP

**Prerequisite**:
A Task in the same Project that must be done before another Task may run.
A Task waiting on one keeps its status; "waiting on" is derived, never stored.
_Avoid_: Blocker, dependency link, parent task

**Project Plan**:
An ordered list of proposed Tasks, with their Prerequisites, that a Project's
lead drafts on request. Nothing changes until the Project Owner applies it.
_Avoid_: Planner agent, roadmap

**Project Owner**:
The user who owns and can currently access a Project. Human collaborator
membership is a separate future authorization concept, not the Project Agent roster.
_Avoid_: Project Agent, lead Agent

**Tag**:
A free-form label a person files a Task or Automation under, to group and
filter them. Tags are compared case-insensitively and carry no behaviour of
their own; an Automation's tags are copied onto every Task it fires. A
person's tag catalog is the tags they saved (kept even when nothing uses them)
plus every tag on their own work; renaming, merging, or deleting a tag there
edits that work through ordinary task events.
_Avoid_: Label, category

**GitHub Issue Sync**:
A Project owner's opt-in to read open GitHub Issues from one repository
through the owner's Connection. Relay creates a Backlog Task with a read-only
snapshot of the original title, body, labels and source. Task status is local
to Relay. No Task change writes to GitHub. Tasks receive no Connection Grant.
Disabling sync stops polling and keeps existing snapshots read-only.

**Connection**:
A User-owned authorization to use one external service identity and
its permitted resources. Connecting a service makes it available for explicit
use by work; it does not give every Agent access. A Gmail Connection
gives work read-only access to an external mailbox's Inbox through an explicit
Connection Grant.
_Avoid_: Integration (the existing administrative chat-client configuration),
Account (the User's Relay login credential)

**Connection Grant**:
An authorization for a Thread, Task, or Automation to use specified
resources and actions through one Connection. A Thread uses the executing
Task's Grants or, for follow-ups, its live and still-linked originating Task's
Grants. Other historical links confer no access. An Automation's generated
Tasks receive a bounded snapshot.
_Avoid_: Skill, Placement, global agent access

**Connection event**:
An Automation trigger that polls one explicitly granted Inbox or GitHub
repository for new messages, new Issues or Issue state changes. It uses the
Automation’s Connection Grant and establishes a fresh baseline on resume.

**GitHub Connection**:
A Connection through a GitHub OAuth App. Selected work can read Issues.
The Project owner can separately enable GitHub Issue Sync. The older
Account GitHub App installation flow remains disabled.

**Wait**:
A Task parked at `waiting_for_human` on a person, recorded as its
`waitingRequest`: a `questionId`, a kind — `question` (the agent asked),
`check` (a gate stopped the round), `budget` (continuation rounds ran out), or
`approval` (the Team stopped before its round's final step for its person to
approve) — and, for a question, the agent's words and offered answers. It names the
Thread it is answered in. Every surface renders the API's `awaiting`
projection of it rather than re-deriving one.
_Avoid_: Block (a blocked Task is stuck on an impediment, not on a person),
pending decision (a rejected turn's own control)

**Answer**:
A message sent in the Thread a Wait names, carrying that Wait's `questionId`.
It resumes the Task as its next round only while the Task still waits on that
question; an Answer to a replaced question is refused (`question_superseded`).
An Answer to an `approval` Wait approves the held step (`approve: true`) or,
written, asks for changes; either resumes the same round rather than starting
a new one.
_Avoid_: Reply (any message)

**Permission Prompt**:
A live run paused before a tool call, asking a person to allow or deny it
(`permissionRequests` on the Thread). Unlike a Wait, the run is still
executing and no Task changes status; it closes once — allowed, denied, or
expired when its run ends first. A Computer running outside BoxLite with
the native permission policy can produce one. Each supported Runtime asks
through its own adapter on one broker.
_Avoid_: approval request, pending approval (both read as a turn decision),
Wait

**Task Permission Mode**:
A Task setting that controls tool Permission Prompts for its Agent runs.
`ask` uses the normal prompt flow. `yolo` automatically allows tool requests
and records each decision in the Thread. Questions still go to a person.
Tasks created by their owner default to `yolo` in Project and standalone
workspaces. Project setup drafts use `yolo`. Each dispatched Agent run takes
the current setting. An Automation supplies the setting to each new occurrence
when it is created.

**Thread Permission Mode**:
The Thread owner's choice of `ask` or `yolo` for tool Permission Prompts,
available in the chat input during a run. An explicit choice applies to
current and later runs in that Thread. Without one, a Task run uses its
dispatch-time mode. A conversational run can inherit from a single Task
linked in the same Project scope and owned by the Thread owner. Other runs
use `ask`. Switching to `yolo` also allows open tool approvals. Runtime
questions still require a person's answer.

**Completion report**:
An account of completed work and supporting evidence produced on request.
For a direct Task the Agent finishes by delivering its answer. It signals
remaining work or a need for human input separately. A question, required handoff,
Workflow output, verification check or approval still follows its own rules.
An Automation report is a separate delivery to a person.

**AI acceptance**:
An optional Task policy that asks a different Logical Agent to inspect a
single Agent's delivery. The reviewer can pass the work, request specific
changes or defer to a human. Each revision returns to the same reviewer.
At the rework limit a further request for changes sends the Task to Review.
Automatic completion relies on the executing Agent alone.

**Task Review**:
A view of the recorded execution sent to Review for one Task: the requested
outcome, available acceptance criteria, attributed Agent reports, and exact
Artifact versions. Agent-reported evidence remains a claim; a CLI exit code
records execution, not verification of the outcome. Accepting from this view
names its `reviewRevision`. Task changes, a new Task round, or updated evidence
in the review require the person to refresh and review again. Conversation
activity outside the reviewed work leaves the revision stable. If its Thread is
deleted, the review evidence becomes unavailable and the Task can be run again.
Artifact links
target the versions recorded for the review.
An opted-in Execute and review Project Task also shows the Daemon Node's required
check result for an exact Git commit and owner-selected check definition. The
owner accepts that candidate using the current review revision after it passes.

**Required Artifact**:
A workspace file the Task owner names by relative path at creation. Task
Review checks that a successful current attempt has an indexed Artifact for
each required path. The owner reviews the content and accepts the recorded
revision. Requiring a file does not change the meaning of a Prerequisite.

**Image Attachment**:
A private PNG, JPEG, or WebP upload referenced by a Thread's opening message
or a later message. Postgres owns its metadata and Thread binding; the
configured blob store owns its bytes (R2 in hosted deployments). A Daemon Node
may download it only through an active run command naming that attachment,
then materializes a temporary file visible to its Agent Runtime.
_Avoid_: public image URL, artifact (an agent-produced deliverable)

**Task Attachment**:
A private file the owner adds to a Project or standalone Task. The Task event
log records its attachment list. Each execution keeps the list it starts with
through continuation and retry. A Daemon Node can fetch a file under a lease
for a run command that names it. Relay retains the bytes until Task deletion
so an earlier execution can still read its inputs after an edit.
_Avoid_: artifact, workspace file, Thread image attachment


**Queued Task**:
A Task whose start is waiting for its responsible User's work-in-progress
capacity across Projects or an execution slot on its Computer
(`status=queued`). The scheduler retries when capacity opens. A first start
reserves a Task Capacity slot on admission.

**Cancelled Task**:
An abandoned Task (`status=cancelled`) whose history remains readable. Cancellation
releases WIP only after execution is settled; it does not mean accepted delivery.
Reopening to Ready reacquires capacity for previously started work.


**Task Capacity**:
The maximum Tasks a User may have admitted for execution across Projects. The
control panel's Concurrent task limit defaults to five. Extra starts enter Queued.
A Task releases capacity on entry to Review, automatic completion, cancellation,
or deletion. Blocked execution and waits for input during execution retain their
slot after the process exits. A hold on Review stays within Review, and taking
the Task back for rework requires capacity again. A Computer's run capacity
separately bounds simultaneous agent processes. Project directories impose no
additional serialization limit. Each concurrent run keeps its result and
next-step control files separate.


### Multi-Agent conversation

In a Thread, start a message with two or more @mentions to address those
Agents together. They take turns, see prior messages and may ask one another
to reply by name. The owner can interrupt, invite another Agent or stop.
When the owner includes the Project Bot in a group message, it frames the
question, gives every invited Agent a turn, follows up on missing evidence
and closes with a recommendation. Other group messages require no Team,
moderator or fixed speaking order. Ending a conversation
does not imply consensus. The owner can ask a participant to summarize
agreements, disagreements, evidence and open decisions without starting work.
When applying a Project Bot proposal, the owner can link new Tasks to a
completed discussion in the same Thread. Task review can show the source
discussion alongside the separate evidence from execution.

**Task supervision**:
A private Project Bot automatically follows ordinary Project Tasks during
execution, whoever created or started them. It also follows Tasks it created
or proposed when applied. It can request a milestone from the active Agent, review
results and identify affected dependents. The subscription belongs to
the current bot within one Project and grants no execution authority.

**Independent execution review**:
A private Project Bot’s assessment of a running Task against its goal
using recent evidence from the executing Agent’s runtime. The Bot can
identify scope drift without a request for help. Verification and owner
acceptance remain separate.

**Task guidance**:
A bounded suggestion from a private Project Bot during an individual
Agent’s execution. A progress check, repeated error code or reported
change of scope can trigger it. The Agent reports the outcome in a
Milestone. Guidance grants no new permissions.

**Guidance follow-up**:
An independent execution review of work recorded after Task guidance.
It checks whether later evidence supports a correction, shows the same
problem persisting or leaves the outcome uncertain.

**Task recovery**:
How a private Project Bot responds to a failed Task or Workflow step,
including work started by the owner. Assisted recovery records guidance
in Task history. Autonomous recovery also permits one eligible retry per
Task. Notify only skips intervention. Automations have separate failure
handling.

**Project Task decision**:
An in-app notice to the owner when the Project Bot cannot resolve a Task
blocker. It opens the Task. A pending approval, permission request or
question takes precedence. This notice is independent of private Task updates.

**Milestone**:
A short progress report from a Task’s executing Agent to its supervising
Project Bot. It can answer a pending question. Verification and owner
acceptance remain separate.

**Task update**:
A private Project Bot message about a milestone, delay, review, completion,
failure, blocker or request for input. The owner enables these per Project.
An update can flag missing evidence or identify Backlog Tasks whose
prerequisites have cleared. The owner still decides whether to start them.
Automations have separate reporting settings.

**Agent message**:
A question or response exchanged between the Project Bot and one invited
Logical Agent in a discussion. Each response links to its question. An
Agent’s inbox shows messages addressed to it and its outbox shows messages
it sent in that round. Delivery does not imply agreement or authorize work.

### Open discussion

A text-only Thread discussion with two to six Logical Agents. Participants take
turns sharing opening views, then replying. Each sees all earlier views
and replies. One participant acts as moderator and summarizes the
evidence, disagreements and recommendation. The owner can pause between
turns, resume or stop. The discussion never starts work on its recommendation.

### Independent discussion

A text-only Thread discussion in which each Logical Agent submits a position
and evidence before the designated arbiter sees the submissions. The arbiter
also submits independently, then records disagreements, a recommendation and
its rationale. Only the previous summary carries into a new ballot. An
unresolved final ballot asks the owner to decide. No recommendation starts
execution.

### Thread message queue

Text follow-ups submitted while a Thread is running belong to its durable,
owner-managed message queue. The backend dispatches them in order after the
current execution exits, even when all browsers are closed. This is distinct
from a composer draft (unsent text local to one browser) and a run waiting for
Computer capacity (an already accepted execution). Project workspaces permit
concurrent Tasks: a Thread's follow-ups do not reserve the shared directory or
block another Thread. Shared non-Project Task workspaces retain their current
Thread's follow-up priority until the queue drains or pauses; human input and
approval gates still apply.
Stop pauses follow-ups;
resuming or choosing a message to send next is an explicit owner action.
