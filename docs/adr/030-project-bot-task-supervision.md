# ADR-030 Project Bot Task supervision

## Status

Accepted for new Project Bot work. [ADR-031](031-project-bot-task-recovery.md)
supersedes the automatic retry restriction only for explicitly enabled Task recovery.

[ADR-032](032-project-bot-execution.md) extends supervision and owner notifications.

[ADR-041](041-project-bot-direct-delegation.md) allows bounded Direct Delegation in individual Project Conversation actions.

## Context

The [discussion mailbox](029-project-bot-discussion-messages.md) closes
with a round. A Task can stay queued, cross several rounds and acquire
a new execution owner. An executing Agent needs a way to report to its
Project Bot without granting a background process authority to run work.

## Decision

Record supervision in the Task log for a current bot’s creations,
owner-applied proposals and admitted starts. Bind deferred starts to
the exact dispatch claim and check the bot again on admission. Keep
creator authority separate from supervision. The Task store advances a
single durable inbox row with the Task event sequence in the same
transaction. Earlier milestones remain in the log. Replacing the bot,
archiving the Project, moving or deleting the Task retires the subscription.

Require a live command and matching execution owner for Agent milestones.
Use fixed questions for clarification. A milestone can acknowledge the
pending question and never changes Task status. Do not steer an Agent
with an owner message or infer completion from a report.

The existing report worker checks due rows in bounded batches. A conditional
write on the subscription, sequence and due time guards each decision and
its outbox insert. New progress supersedes old decisions. The worker can
request progress, check verification, identify dependent Tasks and suggest
recovery. The scheduler still enforces [prerequisites](024-task-prerequisites-and-project-plans.md),
capacity and approvals. No automatic retry, reassignment or acceptance.

Private notifications use the existing Task updates preference, delivery
leases and tool-free daemon path. No Channel receives milestone reports.

## Execution boundary

The Project Bot coordinates execution through the Task record. It can ask
an Agent a question in a tool-free turn. Route unaddressed Project actions
to the bot alone and reject mixed execution requests. Direct Delegation
and automatic handoff of a failed bot turn are unavailable. Check the
pinned bot identity when
interpreting a round result and the current Project role again before a
staged command becomes claimable. A refused delegation gives the bot one
chance to look up the existing Task. Relay cannot infer Task identity
from free text, so refusal creates no Task and starts no worker.

## Rollout

Apply migration `20261228_0155` before starting new workers. Existing work
has no inferred supervisor. A subsequent Project Bot start can subscribe
it. Roll back the application before downgrading. Downgrade removes the
inbox and outstanding check deadlines. The Task log remains intact.
