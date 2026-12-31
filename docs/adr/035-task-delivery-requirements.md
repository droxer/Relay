# ADR-035 — Reviewed Workflow assignments and required Task artifacts

## Status

Accepted. Extends [ADR-025](025-independent-project-workflows.md) and
[ADR-034](034-optional-completion-reports.md). Preserves the ordering and
deletion rules in [ADR-024](024-task-prerequisites-and-project-plans.md).

## Context

A Task can spend time in Backlog or wait for prerequisites after the owner
reviews a Project Bot proposal. Editing the chosen Workflow during that interval
could remove an approval before execution. Separately, a successful Agent
can finish without producing a file that another Task will need.

## Decision

An applied proposal records the Workflow version the owner actually reviewed
on the Task assignment. Manual and scheduled starts compare that version to
the validated snapshot they will compile. Any change, including a rename,
requires confirmation. This uses the same version identity as proposal review
and avoids guessing which edits are significant. A blocked Task needs an
explicit restart after confirmation. Reassignment clears the old review.
A running Workflow keeps its frozen definition.

Pickup is personal execution. It cannot edit an Automation definition or
replace a Team or Workflow. Resolve the candidate before the write scope,
then recheck the Task, prerequisites and candidate eligibility under the lock.
An owner decision that changes the assignment or ends the Task wins the race.

At creation the owner can specify exact workspace-relative Artifact paths on
an ordinary Task. These Tasks require human acceptance. Task Review credits
only workspace files indexed for successful current attempts in the reviewed
work. The owner must accept the displayed revision. Matching a path establishes
that Relay recorded a file. The owner evaluates its contents. Late indexing
can change the review and invalidate an earlier decision.

## Consequences

Historical assignments without a reviewed version keep following their
Workflow definition until start. Existing Tasks without required paths retain
their acceptance policy. No data migration or Daemon protocol change is needed.
Deploy all backend and scheduler readers before relying on these new fields.

A file requirement cannot guarantee continuing availability, snapshot storage,
file integrity, or a particular downstream input. Prerequisites continue to
order Tasks by status and deletion. Use an explicit check for a machine-tested
condition and an approval before an irreversible action.
