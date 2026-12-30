# ADR-032 Project Bot participation during Task execution

## Status

Accepted. Extends the enrollment rule in [ADR-030](030-project-bot-task-supervision.md)
and the notice policy in [ADR-031](031-project-bot-task-recovery.md).

## Context

A Task started directly by the owner could finish without reaching the Bot’s
supervision inbox. An Agent that needed advice had no way to ask the private
Bot during execution. Owners who turned off private updates could miss a
failure that required a decision.

## Decision

Subscribe ordinary Project Tasks to the current private Bot at execution
admission. Also capture dispatch failures, review and completion for work
without a subscription. Keep existing creation, proposal and Bot-start
provenance. Never infer a creator, reassign the Task or start idle work.
Keep Automations on their existing reporting path.

Use the bounded consultation path for eligible individual action turns.
Pin a separate answer-only target. An explicit question or an unaddressed
blocker in a continuing turn can yield to the Bot. Validate the live Project,
role, recovery mode and grants again before publication. The daemon runs
the tool-free answer and returns control to the original Agent. An owner
decision uses the Task’s existing human wait. Keep the retry budget, approval
gates and execution ownership unchanged.

Use the existing supervision checkpoint and recovery outbox to deduplicate
owner decisions. Suppress the extra notice when a prompt covers the wait.
The in-app notice is independent of optional private updates in every mode.

## Consequences

Consultation costs extra turns on compatible Computers. Notify only disables
consultation and recovery actions. No migration or historical replay is needed.
Existing work joins on its next eligible transition.
