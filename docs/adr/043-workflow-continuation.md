# ADR-043 Bounded automatic continuation of a Workflow step

## Status

Accepted. Extends ADR-033 and ADR-034 for enabled Workflow steps.

## Decision

A confirmed successful process can report that it has more work. An explicit
run-bound `continue` can authorize a fresh attempt of that step. Do not infer
intent from the transcript. Questions and explicit blockers retain their
existing handling. A configured verification check requires manual recovery.

Use the same event, frozen definition, owner, admission checks, workspace rules
and gate as an automatic retry. Each continuation has its own assignment ID.
Keep the allowance independent of failure retries. Count automatic continuations
per step in each review iteration, including across retries and owner decisions.
An owner can grant a single further attempt after exhaustion. Each increase in
the review iteration starts a new allowance.

The editor enables five continuations for new steps. Omission preserves existing
definitions, including frozen runs, and requires no data migration. Always set
both retry and continuation limits to zero for non-repeatable actions.

## Consequences

A step with both limits enabled can run up to
`(1 + maxContinuations) * (1 + maxRetries)` times in one iteration without
owner intervention. This revises the maximum in ADR-033. Time and token
budgets govern the next continuation at the attempt boundary. They cannot
interrupt or cap the cost of an in-flight command. Two consecutive missing
or repeated progress reports pause the step. This heuristic uses reported
notes and evidence and cannot verify that the workspace changed.

Upgrade backend replicas before enabling the new fields in clients. Earlier
servers reject the new fields and decisions. A rollback to an older reducer
requires draining enabled runs and keeping a compatible event reader for
their history. Existing daemons already support execution signals and
run-bound reports. An absent execution signal leaves the decision to the owner.
