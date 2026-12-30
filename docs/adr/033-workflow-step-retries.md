# ADR-033 Bounded Workflow step retries

## Status

Accepted.

## Context

A failed Agent process or a missing report can interrupt a review loop.
Starting the Workflow over could repeat completed work. Treating the failure as
a request for changes would consume a review iteration without a verdict.

## Decision

Freeze the step's optional `maxRetries` in the Workflow Run. Omitted values
keep existing behavior. The editor offers zero through three additional
attempts and starts new steps at one. Set zero for steps that cannot safely
repeat. An Agent can leave effects behind even when it fails.

Only retry after the Daemon Node reported execution of this command and
confirmed its exit. Use an allowlist of process and report failures. Preserve
questions, explicit blocks, cancellation and ambiguous exits for the owner.
If a required verification check may have run, require owner review.

Apply the retry in the same `workflow.step_finished` transition as the failure.
Record its ordinal on the failed attempt, allocate a fresh assignment for the
same step, and run admission and any gate again. Event replay reconstructs the
same identities and count. Leave successful siblings and review progress in
place. A valid review verdict follows the existing review policy. Each new
iteration or owner retry gets a fresh allowance. Exhaustion blocks the step.
This does not change the Project Bot's separate Task recovery authority under
[ADR-031](031-project-bot-task-recovery.md).

Use the current run's goal and frozen Project context across attempts. Keep
private input snapshots through retries and owner waits. A BoxLite Daemon Node
submits at most 50 local parent request IDs per heartbeat. It removes only
submitted directories whose parent the backend confirms has settled on that
node. An upgraded daemon adopts a matching old capture when a run resumes.
Unmatched captures lack a safe link to a parent and stay on disk.

## Consequences

The event log and frozen definition suffice for recovery without a retry
worker or schema migration. The maximum automatic attempts per step in a
ten-iteration review loop is forty, excluding owner interventions. A missing
execution signal defers recovery to the owner. Cleanup can wait until a later
heartbeat or a daemon restart.
