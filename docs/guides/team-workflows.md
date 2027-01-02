# Teams and Workflows

A standalone Workflow belongs to its User and is bound to one Computer. Create
it from **Workflows → New workflow** to run independent Tasks without a Team or
Project. The Workflow catalogs and assignment pickers offer Custom Workflows.

Existing Workflows retain the Team or Project where they were created. Create a Team
workflow from **Team → Workflows → New workflow**, without selecting a Project.
Run it directly with its owning Team in a Project. Create a Project workflow
from **Project → Collaboration → Workflows**. It is available to Tasks and
Automations in that Project. Usage and Team links do not transfer
ownership. The backend enforces these scopes as well as the selectors.

Team workflows retain explicit step Agents from the Team. Select a Project for
execution; its enabled roster and Computer
must support those steps. A Team definition remains reusable after each run.

## Quick Task and Auto

In the Task tab of a new Thread, type the goal and choose the Project or
Computer. In the **New task** drawer, choose **Auto** in the assignment
menu to get the same recommendation. The drawer still opens with its
original assignment. Auto considers available Agents and their roles. For example, an
API permissions fix can go to a backend engineer followed by an independent
reviewer. This is a local text and role match. If no specialist matches,
Auto looks for a full-stack engineer or implementer and otherwise leaves
the Task unassigned. A review-only request needs a reviewer, security
specialist or tester.

A follow-up review uses a different Agent and an isolated workspace
snapshot. The Computer needs BoxLite and the parallel Workflow capability.
A missing verdict or a request for changes stops the Workflow. Choose
rework to send findings back to an earlier step.

If review is unavailable and you explicitly requested it, change the
assignment or confirm **Skip review for this task** before creating the
Task. When Auto suggested the review based on risk, you can proceed
after a warning. An explicit request to skip review suppresses the
suggestion. Saved Workflows, approval gates and acceptance requirements
stay unchanged. Use the assignment menu to
choose an Agent or saved Workflow, or to leave the Task unassigned.

Open the one-line plan to change Agents and instructions, add or remove steps,
or ask for approval before the last step. Apply the plan to this Task.
Creating without starting preserves the steps until the Task runs. The
temporary process stays with that Task across retries and reruns.

After completion, open run details in the Thread or the Task's Activity tab
and choose **Save as workflow**. Check the instructions for task-specific
details before saving. The new Workflow belongs to the same Project or
standalone Computer.

## Project work

Create a Workflow in its Project, assign each step to an enabled Project Agent,
and add instructions, acceptance criteria, and optional approval gates. Every
step Agent needs an active Placement on the Project's Computer. A Project with
no Teams can create and run a Workflow. Start run asks for the goal and defaults
to independent execution; an eligible assigned Team can be selected optionally.

Project Tasks and Automations can select a Project-owned Workflow directly, with no Agent or Team assignment. Choosing an individual Agent clears the Workflow. Standalone Tasks and Automations can select an Agent or a Computer-scoped Custom Workflow. An incompatible selection blocks saving/dispatch
instead of silently changing the process.

Teams list their assigned custom Workflows with Project links and step previews.
Assign workflow offers definitions on the same Computer whose step Agents are
all Team members. An assignment never remaps step Agents. Set as default applies
to that Project only; clear that default before unassigning, disabling, or deleting
the definition. A selected but invalid default requires explicit repair.

Existing predefined assignments and runs use the roles of the Project Agents or Team members:

| Workflow | Behavior |
| --- | --- |
| Build → Review | Roles choose a builder and reviewer; findings can trigger repair. |
| Lead-led | The lead plans, delegates dynamically, and reviews the result. |

Choose **Edit steps** on a Custom Workflow to manage its ordered Agents,
instructions, and approvals. Existing Tasks and Automations retain their previous
predefined assignments until you replace or clear them.

For work assigned to a Team, Relay resolves the explicit Task choice first.
It then checks the Team's defaults for the Project and for the Team, followed
by the system default. Existing legacy custom defaults remain readable
until changed.

Predefined Workflows are retired. Saved Tasks and Automations still dispatch in
role order, and existing runs can finish. Create a Custom Workflow when
assigning new work, or set one as the default in the Team's Workflow library.

### How roles affect the order

For a saved Pipeline or Lead delegation round, Relay orders participating
specialists by [SDLC stage](../../GLOSSARY.md#agent-role). Requirements,
architecture and design precede implementation. Testing and code review
come before documentation, deployment and operations. Relay skips stages
without participants. A lead still coordinates and summarizes the work.

In a Custom Workflow, your step order and approval settings take precedence.
For a release that requires sign-off, put an approval on the deployment
step. Assigning the DevOps role alone grants no deployment permission.

For individual work, use Delegate to request a different specialty while
keeping the original Agent responsible for verification. Use Hand off to
give another Agent the next turn. Automatic recovery from runtime failure
requires an eligible Agent in the same role or a compatible implementation
role. If no suitable Agent is available, choose a recipient manually.

## Continue unfinished work automatically

In the step editor choose **Automatic continuations** from 0 to 10. For new runs,
an unset limit defaults to 5, including steps saved before this setting was
available. Set 0 to turn off automatic continuation. Runs already started
keep their original settings. For work that may publish, send a message or
overwrite data twice, set both continuations and failure retries to 0.

Relay asks the Agent to finish everything it can safely do in the current
attempt, including fixing recoverable errors and rerunning checks. If one check
needs access, the Agent should complete independent work before asking for help.
The Agent sees how many automatic continuations remain, even when that number
is zero.

When the Agent reports more work with `continue`, Relay keeps the same step
and supplies the last progress note and evidence. Each new attempt repeats any approval gate.
Sequential work keeps its workspace. Private parallel attempts receive the same
input snapshot and must describe progress in their report. A question waits
for your answer. Steps with a verification check require manual recovery.

**Pause continuation** lets the current attempt finish. It prevents automatic
continuation if the Agent reports more work. A successful step still advances.
**Add instructions** saves guidance for the next attempt of this step.
After two empty or repeated progress reports, check the work and add guidance.
**Continue once** after exhaustion grants a single additional attempt.

Optional minute and token budgets are checked before automatic continuation.
They include earlier attempts of this step in the same review iteration.
Token usage includes input, output and cache writes. Missing token counts
pause a step with a token budget. Add budget to proceed. A single attempt can
exceed the budget before it finishes.

## Set automatic retries for a step

Open a step and set **Automatic retries after failure** from 0 to 3. A new
step in the editor starts at 1. Existing steps without a setting stay at 0.
Choose 0 for actions that could send a message, publish twice or overwrite
work if repeated. A failed process may already have changed files.

Each step must report its decision for the current attempt. Evidence is
optional. A missing decision can trigger a failure retry and cannot release
the next step.
Relay still checks named outputs, review decisions and configured checks.
A failed execution, invalid result or missing required output can trigger a
retry of that step. The Agent sees the previous failure reason.
Successful parallel steps keep their results. Each retry requires a fresh
approval if the step has a gate. Questions, uncertain delivery, cancellation
and failed verification checks never trigger automatic retries.

For example, with one retry, a missing review verdict lets the reviewer try
again in the same iteration. A valid request for changes sends the work back
to the configured step. Each step gets its retry allowance again in the new
iteration. After the last failed attempt, use **Retry step** or cancel the run.

## Retry a step after a model error

If the model does not support the selected reasoning effort, open the
stopped step's Agent profile. Choose a supported effort or restore the
runtime default, then return to the Thread and choose **Retry step**.
Relay keeps earlier results and review feedback. Later pending steps for
the same Agent also use the corrected settings. Approval gates still apply.

## Run steps in parallel

The parallel starter with independent review requires at least two eligible
Agents. Add another Agent before choosing it. Use **Outputs** to name the
values a step must report, one per line.

In the Workflow editor, open a step and choose **In parallel with previous step**
under **Execution**. Mark more consecutive steps to extend that group. Choose
**After previous stage** to start a new stage. You can put parallel groups
anywhere in the Workflow and use multiple groups. Name the required outputs
for each step in a group so later steps can use its findings.

Project and standalone Tasks use the same groups on manual or scheduled runs.
Automation occurrences use the groups in their assigned Workflow as well.

For example, prepare the Workspace, run requirements, code, and test checks
in one parallel group, then combine their findings in a sequential step. Add
another group for follow-up checks or choose **Independent review** on a step
to require a verdict. Assign a review to an Agent who did not participate in
the preceding stage.

Parallel groups and independent reviews require a BoxLite Computer with
parallel Workflow support. Each member of a group receives a private copy of
the same captured Workspace. Those copies exclude Git metadata, Relay control
files, dependency directories, and symlinks and are limited to 512 MiB and
30,000 entries. Members pass named outputs and evidence through step reports.
Sequential steps can update the shared Workspace. The Computer's available
capacity governs how many members start together.

Sequential integration steps receive a named output manifest grouped by output
name. Every entry retains its source step, attempt, assignment, execution IDs,
and reported evidence. Duplicate names appear in an explicit conflicts list;
the integration step must record its resolution and chosen sources or ask the
owner for a decision. No branch output silently replaces another. Only current
successful attempts enter the manifest. Private snapshot files are not copied
back: branches must report content or accessible artifact references, and the
sequential step writes the integrated deliverables to the shared Workspace.

The next stage waits for every member of the current group to succeed. The
Thread shows which steps are waiting and records the result versions each
step consumed. Retrying a blocked step preserves successful sibling results.
When an independent review requests changes, **Rerun affected steps** retries
the selected upstream step and its dependents. Approval gates still apply.

## Repeat when a review requests changes

In the Custom Workflow editor, add at least two steps and choose a **Review step for the loop**.
Under **Repeat from**, choose the earlier step where revisions should start.
Set **Maximum iterations** to a value from 2 to 10, including the first pass.
For example, choose Verify as the review step and Build as the repeat point in
Build → Verify → Publish.

Relay asks the review Agent for a pass or a request for changes with specific
findings. A pass advances to the next step. A request for changes starts a new
iteration with those findings. At the automatic limit the run blocks and shows
the latest findings in the Thread and in Task Activities.

- **Send back** starts one extra cycle at **Repeat from** and carries the
  latest findings through review. Earlier work stays in place. Another request
  for changes waits for a new owner decision.
- **Recheck** runs just the review. Use it after fixing the work separately.
- **Cancel run** is available in the actions menu.

For execution or reporting failures, **Retry step** still repeats only the
stopped step. Each repeated approval gate needs a fresh decision. Run details
show which iteration produced each result.

You can queue text messages in the Thread while a Workflow Run is open.
They wait through approvals, questions and retries, then send in order after
the run completes. Use the Workflow controls above the message box to answer
a step or approve it. Cancelling the run pauses the queue and keeps your
messages for you to resume or remove.

## Require a Git check

Open the final sequential step and select **Require a pinned Git check**.
Supply the full commit ID containing your trusted check script and the script's
repository-relative path. An earlier step can prepare the Git repository and
commit the candidate. The final step reviews that commit and leaves `HEAD`
in place. Keep the check outside the review loop.

Relay runs the pinned script against the candidate in a disposable BoxLite
guest with networking disabled. The Computer must advertise `task-verification`.
A missing, failed, or invalid result blocks the step. Run details retain the
candidate commit and bounded check output. Retry the final step after preparing
the intended candidate. A saved Workflow Run keeps its original check.

## Execution

A run freezes its definition, explicit participants, Project, and optional Team
in a new Project Thread. Later definition edits do not alter its ledger. The
owner answers approval and questions, retries failures, or cancels from the
Thread. Project/Agent availability and Placement are checked on admission;
a run naming a Team also requires that Team's live availability and membership.
Removing access cannot be bypassed by a frozen snapshot. Tasks, scheduler starts,
and Automation occurrences use the same admission and execution path.

Daemons execute every step. Revision-bound decisions, deterministic request
replay, retries, cancellation, Task generations, and exit/reconciliation
reservations retain the existing runtime behavior. When the Daemon confirms
it refused a start because capacity was full, Relay queues a new command for
the same step attempt and keeps its approval and any successful sibling results.
Standalone runs create no
synthetic Team and need no lead. New ledgers expose `workflowSnapshot`; the
historical `teamSnapshot` field remains a wire alias for older clients.

Task Activities shows the current Workflow Run first, or the latest one when
none is current. Its summary shows the current step, Agent, status, and step
count. Expand each Run to review its steps or open its Thread. The Thread owner
can approve a waiting step from Task Activities when that Run is current.

In the Thread, select **View run details** to review all steps, attempts,
and output in one scrollable view. Press Escape to close it and return focus to
the button.

## API

All paths below are under `/api/v1`. These routes require the owner's signed-in
session; service actors cannot manage or start definitions.

| Method and path | Purpose |
| --- | --- |
| `GET /workflows?projectId={id}` | List the owner's definitions, optionally by Project. |
| `POST /workflows` | Create a Project definition. |
| `GET /workflows/{id}` | Read the owned definition. |
| `PATCH /workflows/{id}` | Edit the definition. |
| `DELETE /workflows/{id}` | Soft-delete after repairing referencing defaults. |
| `POST /workflows/{id}/runs` | Start independently or with optional `teamId`. |
| `PUT /teams/{teamId}/workflows/{id}/link` | Assign the definition to an eligible Team. |
| `DELETE /teams/{teamId}/workflows/{id}/link` | Unassign without deleting the definition. |
| `PUT /teams/{teamId}/workflow-defaults/{projectId}` | Set the Project default with `{workflowId}`. |
| `DELETE /teams/{teamId}/workflow-defaults/{projectId}` | Clear that Project's custom default. |

Definition writes accept `name`, `workflowSteps`, optional `enabled`, and exactly
one of `projectId`, `ownerTeamId`, or `computerId`. A Computer-scoped definition
belongs directly to its User and applies to independent Tasks on that Computer,
without a Team or Project. List these definitions with `scope=standalone`, or
add `view=choices` for their Task selector projection. Assign the definition
with `assignedWorkflowId` and the Task's matching `computerId`, then start the
Task through `/tasks/{id}/runs`; its Task Workspace and approval gates are
preserved. The direct `/workflows/{id}/runs` endpoint remains Project-only.
Migration 0135 adds the standalone scope without converting existing Team
assignments or changing historical runs.
Team creation routes supply the Team owner. Names are case-insensitively unique for new definitions/renames in a
Project; migration preserves existing duplicates. Owner scope cannot change.
Run requests accept a UUID `requestId`, `taskGoal`, optional `teamId`, and a
`projectId` for Team-owned definitions. Team-owned runs require their owning Team.
Retrying the same request returns its original Thread; changing goal or Team
with that request conflicts. Project Task/Automation records use `assignedWorkflowId`
without `assignedTeamId`; an individual `assignedAgentId` conflicts.
Historical records can reference `preset:build_review`, `preset:pipeline`, and
`preset:lead_led`.

The old `/teams/{teamId}/workflows` CRUD/run routes and legacy Team definition
fields remain adapters to the same canonical definitions. Team responses retain
`workflows` and `workflowOptions` as projections of assigned definitions and
`projectWorkflowDefaults` as a Project-to-Workflow map. Existing global
presets can be echoed when saving other Team fields. Set a Custom Workflow ID
to change the default, or send `defaultWorkflowId: null` to clear it.

## Migration and operations

Run `make backend-migrate` before serving the new version. Migration 0130 adds
Team ownership and requires exactly one Team/Project owner; existing definitions
retain their Project ownership. Migration 0129
extracts old nested/legacy definitions into `workflows`, with versioned
`workflow_events` and `team_workflow_links`. It preserves IDs, Project scope,
steps, enabled states, timestamps, and existing defaults. Team snapshots retain
compatibility markers, but their nested collection is no longer a second
writable source of definition data. Historical/active run snapshots are untouched.
Database-only test/direct-store construction performs the same idempotent import.

Once definitions exist, the migration refuses downgrade: Project-only definitions cannot
be represented losslessly in the old Team aggregate. Use a forward fix after
rollout. Restore a pre-upgrade backup only as an explicit recovery operation;
older code cannot safely dispatch standalone Workflow Task assignments.

## Unified entry and compatibility

A new owner-session Team conversation with a custom selection or applicable
custom default opens that Workflow's Project Thread. Existing Team Threads
keep their last predefined round policy when a later custom default cannot run
in that Thread. Explicit predefined selections return `workflow_retired`.
Retries of accepted requests still return the original Thread. Custom
conversation starts reject attachment, connection-grant, and assignment overrides.

Scheduled Tasks with an unavailable custom selection or missing Project block
once. An offline Project Computer keeps the Task queued and records the wait
only when it changes. Existing execution reservation and recovery rules apply.

Legacy Team and Task records retain their `collaborationStyle` values. An
existing Task with a required Git verification check retains its Build → Review
assignment and verification policy.

See [ADR-025](../adr/025-independent-project-workflows.md) for independent
Workflows and [ADR-026](../adr/026-team-and-project-workflow-ownership.md) for
the current Team and Project ownership rules.

## Execution tests

The [Workflow execution tests](../../backend/tests/api/test_workflow_daemon_e2e.py)
cover ordered steps, gates, retries, cancellation, and backend restart. The
[Task and Automation tests](../../backend/tests/api/test_task_automation_daemon_e2e.py)
cover command delivery for standalone and Project work. Both use a real local
backend and daemon with a deterministic Agent Runtime. The
[browser tests](../../web/e2e/teamWorkflows.spec.ts) exercise the UI with API
fixtures. When changing the Workflow UI, check that the editor footer and
decision controls are reachable at 200% browser zoom and on narrow screens
in both themes.
