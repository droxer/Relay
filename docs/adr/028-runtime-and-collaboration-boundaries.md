# ADR-028: Runtime and collaboration boundaries

## Status

Accepted design. The [architecture overview](../system-architecture.md)
describes the implementation baseline and records the remaining work.

## Context

The previous target architecture used Agent Runtime to mean orchestration and
proposed Temporal and LangGraph as core dependencies. Relay now runs two forms
of collaboration on one durable command path. The main design problem is
agreeing on the boundaries between work progression, process execution, and
recovery when the Computer or native conversation is unavailable.

## Decision

- **Relay owns work progression.** The FastAPI control plane and PostgreSQL
  hold the durable Thread history, assignments, approvals, and work
  outcomes. A Daemon supervises Agent Runtime processes on the selected
  Computer. Add another orchestration engine only when a concrete requirement
  justifies the extra state and deployment dependency.
- **A Thread stays on its Computer.** Placement binds a Logical Agent to a
  compatible Agent Runtime on a stable Computer. Routing can follow a new
  Daemon Node for that Computer. If the Computer is permanently lost, Relay
  retains the recorded Thread history and binding. Work started on another
  Computer belongs to a new Thread. Workspace files and native session data
  need their own recovery sources.
- **The execution lifecycle is shared.** Collaboration rounds and Workflow
  steps use the same admission, leased command delivery, capacity, cancellation,
  exit evidence, and reservation rules. A delivered start remains reserved
  until there is exit evidence, established non-execution, or an attributed
  human reconciliation. Saved terminal evidence is finalized on retry.
  Task reservations, progression revisions, and command leases have their
  own identities.
- **Custom Workflow and Direct Delegation retain distinct policies.** A
  Custom Workflow freezes explicit steps and participants and applies its
  own result checks and approval binding. Direct Delegation allows an eligible
  Logical Agent to contribute while the requesting Agent remains responsible
  for the result. Custom steps cannot start Relay Direct Delegation. Existing
  Predefined Workflows keep their saved behavior. Team can own a reusable
  Workflow or constrain participants when selected for Project work.
- **Native sessions support continuity.** Native continuation requires that
  the Logical Agent's latest run has settled, with the same Agent Runtime
  and a compatible Placement. Handoff supplies Relay context to the receiving
  Agent. Automatic fallback from missing native state requires evidence that
  the failed invocation did not accept input. A runtime's native subagents
  operate within the assigned step or turn.
- **Workspace isolation determines parallel Workflow eligibility.** Project
  Tasks retain concurrency within existing capacity limits. A Workflow
  parallel group gives each step an isolated copy of the same captured
  workspace and passes named outputs forward. A production Computer must
  provide equivalent isolation before offering the capability.

## Consequences

The control plane and lease boundaries in [ADR-009](009-control-plane-outside-sandbox.md)
and [ADR-010](010-leased-agent-node-delivery.md) continue to apply. The
[Collaboration Conductor](016-collaboration-conductor.md) and
[Custom Workflow](025-independent-project-workflows.md) policies both build
on them. The architecture overview records which execution rules are in use
and the requirements for the remaining execution lifecycle and production
parallel execution work.
