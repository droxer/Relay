# ADR-041 Project Bot Direct Delegation

## Status

Supersedes only the prohibition on Direct Delegation in [ADR-030](030-project-bot-task-supervision.md).

## Decision

Allow a Project Bot to request a bounded contribution in an individual
Project Conversation action started by a user message. A short investigation
or edit can finish in the same Thread without creating a Task. Keep existing
Task work, approvals and long-running delivery in Tasks. A consultation
remains tool-free. Explicit shortcuts that skip the Bot's first turn,
mixed execution plans and automatic failure handoff remain unavailable.

The conductor pins eligibility on the round. Carry it across consultation
and delegation returns. Reuse the existing sequential delegate and resume
assignments, result reports and Thread history. Removing the Bot guard alone
would also allow background turns and stale plans to dispatch work.
Require a matching delegation receipt and live Bot identity at publication,
including staged command recovery. Recheck membership and delegation grants.
The worker runs with its own Agent identity and never receives Bot authority.

## Recovery and evidence

An invalid request gets the existing single correction turn. Failed work
returns evidence to the Bot. Existing rounds without the eligibility marker
stay restricted. Rollback restores the previous refusal path for pending
delegation. No new daemon capability or database migration is required.
Exercise private and linked Bots, worker permissions, return evidence,
bounded retries, and role changes before publication in the routing tests.
