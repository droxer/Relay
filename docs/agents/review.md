# Pull request review

Before review, provide a compact packet that lets another agent reconstruct the
change without rediscovering the repository:

```markdown
## Intent
- User-visible problem and expected behavior.

## Ownership / surfaces
- Primary modules changed.
- API, database, daemon, and frontend consumers affected.

## Invariants checked
- Control plane did not execute agents.
- Event logs remain authoritative.
- Authorization and user scoping are unchanged or explicitly tested.
- Summary/list optimization preserves completeness and detail access.

## Data and migration
- Schema/index changes and Alembic revision.
- Backfill, locking, downgrade, and deployment-order notes.

## Cache and concurrency
- Query keys invalidated or updated.
- SSE/poll/mutation race behavior.
- Idempotency, lease, or retry behavior where applicable.

## Verification
- Focused tests with exact commands and results.
- Full Python and TypeScript results.
- Build/typecheck and `git diff --check` result.

## Residual risk
- Untested environment dependencies, scale assumptions, or rollout metrics.
```

Keep the packet evidence-based. Do not claim a latency, throughput, or memory
improvement without a measurement or a concrete reduction in bounded work,
transferred data, or round trips.
