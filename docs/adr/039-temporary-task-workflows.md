# ADR-039: Temporary Workflows belong to one Task

## Status

Accepted. Extends ADR-025 and ADR-027 without changing the ownership of saved Workflows.

## Decision

Quick Task resolves Auto before submission. A single recommended Agent uses
ordinary assignment. An edited plan or a sequence sends explicit steps. The
backend validates them with the owner's Project or standalone Computer and
records the definition on the Task assignment event. A server-generated
`temporary:` identity participates in existing assignment fences. It can
resolve only against that Task's current assignment, never through the catalog.

Queued starts, retries and later runs of that Task keep the selected process.
Reassignment drops the temporary definition from current state. The event
history and frozen runs remain readable. Every dispatch rechecks the live
roster and Placement. Approval and cancellation use the existing run ledger.

Saving a completed process creates a new Workflow from the frozen steps in
the original scope. The new identity is independent of the Task and its
history. No catalog entry, cleanup job or daemon change is needed for a
temporary assignment.
