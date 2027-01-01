# ADR-040 — One Markdown record for Agent handoff

## Status

Accepted. Preserves the execution rules in ADR-016, ADR-033 and ADR-034.

## Decision

Agents maintain one `HANDOFF.md` for substantial work. Requiring a second
structured copy let two accounts of the same work diverge. Agents check
the workspace before relying on the notes. They can answer self-contained
questions without creating a record.

Each Thread keeps its own notes. Automation occurrences share notes by
Automation ID. Sequential Workflow steps use these notes and the required
step outputs. Isolated parallel attempts return named outputs from private
snapshots. The integrating step updates the shared notes.

Relay preserves the user's requirements and directed instructions, verifies
the receiving assignment and checks recorded file hashes. An explicit
handoff without recorded notes from the source run can include its latest
report. This covers interruptions and discussions that produced no files.
Historical JSON checkpoints remain readable. New handoffs do not extract
claims from them. The daemon imports scoped legacy Markdown into a missing
record without replacing either file. Old prepared commands keep their frozen
evidence. Version 4 keeps the requirements and file evidence directly in the
handoff context. Conversation history and resumed turns share one rule for
including current-turn reports. Parallel integration receives each source once,
including its checks and any conflicting output names.

## Consequences

The notes can be missing, stale or incomplete. Relay never parses Markdown
to authorize a transition. Session and Task events determine execution
state. Questions, approval gates, required outputs, review verdicts and
verification checks retain their existing contracts. No migration is needed.
