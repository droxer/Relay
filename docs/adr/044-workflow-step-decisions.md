# ADR-044 Explicit decisions for Workflow steps

## Status

Accepted. Revises [ADR-034](034-optional-completion-reports.md) for Workflow
steps and [ADR-043](043-workflow-continuation.md) for new Workflow Runs.

## Context

A step without named outputs could advance on process exit while the Agent
still had work. An older definition with no continuation setting could also
stop on the first valid request for another attempt. The review loop cannot
resolve either case because it starts reviewing only after the step succeeds.

## Decision

Freeze `requiresStepDecision` on each assignment of new Workflow Runs.
Require a run-bound decision even when evidence is optional. Missing decisions
follow the failure retry policy. Keep the more specific missing-output reason
when a named output was required. A direct Task retains its own report rules.

For these runs an omitted continuation limit gives the assignment five
automatic continuations per review iteration. Honor explicit zero and keep
verification checks ineligible. Do not infer a decision from prose. Treat
a bare outer `done` with only `work.status: blocked` as contradictory empty
progress. Allow the Agent to resolve the conflict under normal continuation
limits. Two consecutive empty reports pause the step. An outer block, a
question or a described blocker still stops independent work.

## Consequences

Existing definitions need no rewrite. Owners of non-repeatable actions should
set both limits to zero before starting another run. Existing runs without
the marker retain their original settings and event semantics. Deploy updated
readers together before creating new runs. Older readers cannot validate the
new default or replay the new decisions reliably. Drain new runs and retain
compatible readers for their history before rolling back. No schema change
or new Daemon capability is required.
