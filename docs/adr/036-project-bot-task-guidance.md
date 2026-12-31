# ADR-036 Project Bot Task guidance

## Status

Accepted. Extends [ADR-030](030-project-bot-task-supervision.md) and
[ADR-032](032-project-bot-execution.md) with proactive, fixed advice.

## Decision

Use the supervision checkpoint and the Task event log. An eligible
individual Agent can receive one pending suggestion at a time. A confirmed
live execution due for a progress check, three consecutive equal error
codes, or an Agent-reported scope concern can trigger advice. A new
milestone supersedes a pending assessment. Never turn report text into
instructions. The existing tool-free consultation remains available for
questions that need reasoning.

Record the suggestion and its activity together. Recheck the subscription,
execution, role, grant, recovery mode and human waits before delivery.
Send a separate live command only to non-interrupting steer adapters.
Keep the owner queue, user transcript, approval gates and execution
ownership untouched. Failed or uncertain delivery cannot trigger a stop.
Allow the original Agent to read the question through Relay MCP or receive
it on a resumed turn of the same execution.

Distinguish a transport receipt from an Agent's reported outcome and from
independent verification. A suggestion cannot approve work, accept a result
or consume a recovery retry. Limit suggestions to three per execution with
five minutes between them. Escalate two unsuccessful responses to the owner
through the existing decision notice. Notify only disables guidance.
