# ADR-038 Guidance follow-up

## Status

Accepted. Extends [independent execution review](037-independent-execution-review.md).

## Context

An Agent can report that it resolved a concern while continuing the same
work. A review of the entire output tail can also mistake old work for a
new problem. Delivery receipts alone establish neither outcome.

## Decision

Record the Thread event count, Thread ID and Task goal digest with each
new guidance request. A follow-up requires an answer to that request,
the same supervision subscription, execution revision, Bot, Agent, Thread
and goal. Explicit unresolved or declined answers retain their existing
handling. Older requests lack a safe boundary and are ineligible.

Use the existing independent execution review job and its capacity, lease,
input, permission and deadline checks. Include only output recorded from
that boundary onward in the active run. The Agent's answer summary stays
out of the prompt. Live owner messages still exclude the entire run.
Defer eligible checks until both cooldowns expire. All reviews share the
same three-job budget. A new Milestone supersedes a pending checkpoint.

A separate verdict vocabulary keeps a general scope assessment from
triggering a follow-up action. A conclusive answer must cite one sampled
statement. Record the review and its guidance ID in Task activity.
Uncertain findings can be reviewed again with changed evidence.
A first persistent finding can issue a linked second suggestion within
the existing limits. If the problem persists again or the Agent reports
the second suggestion unresolved or declined, notify the owner once and
stop proactive guidance for that execution. Normal status checks continue.

## Consequences

No migration or backfill. A review measures reported work, with no proof
of causation or correctness. Late-arriving output can reflect earlier work.
An unanswered request, missing evidence, insufficient capacity or exhausted
budget can leave the outcome unknown. Human labels are needed to measure
classification errors. Token totals cover only recorded reviews with usage.
