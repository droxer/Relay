# ADR-037 Independent execution review

## Status

Accepted. Extends [Task guidance](036-project-bot-task-guidance.md).

## Context

An Agent can describe work that has moved outside the Task goal without
setting a scope flag. A progress check alone cannot distinguish an
unrelated change from useful work toward the goal.

## Decision

At a due Milestone or a live progress check, allow the private Project Bot
to assess the active Agent's work. Explicit guidance signals take priority.
Keep Notify only, Automations, Teams, Workflows, verification checks and
human waits outside this path. Require the same live command, assignment,
Project membership, grant and execution owner as Task guidance.

Use the current Task goal and up to three entries extracted from the last
16,384 characters of that run's standard output, reading at most 64 events.
Accept structured assistant text and completed change basenames. Exclude
reasoning, command output, patches, stderr, links and obvious credentials.
Skip review if the goal would be truncated or if only file names remain.
A live message from the owner excludes that run because it may change the goal.
The input is an untrusted sample. An on-track assessment cannot prove
correctness or replace verification.

Reserve the supervision checkpoint with a six-minute deadline and enqueue
a leased job in the existing report outbox. Store the evidence digest,
command, revision, Project version and checkpoint. Deduplicate unchanged
input and allow at most three jobs per execution, five minutes apart.
Use a separate private Project Conversation and the tool-free report
runtime on a Computer with spare capacity. Use the job ID for admission
idempotency. Wait up to five minutes for a reply. No Channel publication
or private Task update setting is required.

Recheck the lease and execution before consuming a reply. Discard stale
results. Accept only a known verdict with a valid evidence index or an
explicit uncertain verdict. Record a fixed summary in Task activity.
Clear drift uses the existing guidance policy. Uncertain or invalid
answers at a stall retain the ordinary progress check. An assessment
cannot supply instructions, run commands, retry work, change assignment,
answer a human wait or accept a result.

## Rollout

No migration or backfill. Deploy the report worker with the backend.
Existing clients already advertise tool-free report capability. Computers
without capacity or suitable runtime evidence keep normal supervision.
Switching the Project to Notify only prevents further reviews and application
of pending results. A Bot turn already admitted may finish.
