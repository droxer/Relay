# ADR-031 Project Bot Task recovery

## Status

Accepted. This narrows the automatic retry restriction in
[ADR-030](030-project-bot-task-supervision.md). Supervision alone continues
to grant no execution authority.

[ADR-032](032-project-bot-execution.md) extends supervision and owner notifications.

## Context

An owner can start a Task directly, outside a supervision subscription.
A rejected start may leave no work to reconcile. A failed investigation
may have produced partial results alongside successful parallel work.
Restarting the whole Task risks repeating effects or losing those results.

## Decision

Store the recovery mode on the private Project Bot’s Project. Default to
assisted guidance. Notify only keeps existing reporting behavior. Require
an explicit owner choice for autonomous recovery. Keep private Task updates
independent. Exclude Automations, manual blocks and historical failures.

Write recovery work to the existing transactional report outbox. Check the
lease, Project, owner, bot, Task log and current execution before acting.
A changed Project version prevents automatic action. Record guidance or the
retry in Task history and checkpoint delivery in the same transaction.
The Task log limits automatic retries to one across steps, owner retries,
bot replacements and worker restarts. Guidance derives from structured
state. Agent text cannot authorize a retry.

Allow the scheduler to reconsider a rejected start only for an offline Agent
or pending configuration before execution. For Workflows, reuse admission
and retry only a first read-only isolated attempt with observed exit,
a supported failure and no other blocker, pending decision or privileged
command. Recheck grants on admission. Preserve the execution owner, sibling
results and normal capacity, prerequisite and verification rules. Record
the bot as the actor. Reassignment, approval and acceptance stay with
the owner.

## Rollout

No schema migration or backfill is required. Older Project snapshots
default to assisted recovery. Older step results without exit evidence
cannot authorize retries. Deploy readers that understand bot-authored
Workflow decisions before enabling autonomous recovery. To disable future
interventions select Notify only. Already admitted work follows the usual
Task and Workflow controls.
