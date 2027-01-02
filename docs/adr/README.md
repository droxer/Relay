# Relay Architecture Decision Records

This directory records durable architecture decisions for Relay.

Keep ADR numbers stable so code, issues, and historical references remain
useful. Each record states its own acceptance or proposal status. Current
operational contracts are indexed in the [documentation guide](../README.md).

| ADR | Decision |
| :- | :- |
| [ADR-007](007-governed-enterprise-authority.md) | Governed enterprise authority instead of opaque agent autonomy |
| [ADR-008](008-boxlite-lightweight-execution.md) | BoxLite-first lightweight execution boundary |
| [ADR-009](009-control-plane-outside-sandbox.md) | Durable control plane remains outside sandbox |
| [ADR-010](010-leased-agent-node-delivery.md) | Explicit leased, at-least-once agent-node delivery |
| [ADR-011](011-node-scoped-agent-collaboration.md) | Node-scoped agent collaboration and immutable thread runtime |
| [ADR-012](012-canonical-web-and-api-urls.md) | Clean browser paths and versioned API namespaces |
| [ADR-013](013-thread-scoped-workspaces.md) | Thread-scoped workspaces for local and cloud computers |
| [ADR-014](014-agent-team-round-contracts.md) | Explicit, auditable agent-team round contracts |
| [ADR-015](015-adaptive-agent-execution.md) | Adaptive agent execution by default |
| [ADR-016](016-collaboration-conductor.md) | Event-sourced collaboration conductor as workflow authority |
| [ADR-017](017-computer-bound-project-workspaces.md) | Computer-bound project workspaces |
| [ADR-018](018-durable-task-workspace-bindings.md) | Durable task workspace bindings, visible waits, and retained artifact versions |
| [ADR-019](019-team-work-acceptance.md) | Team responsibilities, bounded delegation, and evidence-based work acceptance |
| [ADR-020](020-work-outcomes.md) | Unified single-agent work reports and explicit outcomes independent of execution completion |
| [ADR-021](021-team-collaboration-styles.md) | Role-based collaboration styles, frozen round semantics, and team/task/message overrides |
| [ADR-022](022-agent-drafted-project-setup.md) | Agent-drafted project setup and a project brief every run reads |
| [ADR-023](023-style-templates-and-human-steps.md) | Collaboration styles as compiled templates, and human approve steps (proposed) |
| [ADR-024](024-task-prerequisites-and-project-plans.md) | Task prerequisites, and project plans that agents propose and owners apply |
| [ADR-025](025-independent-project-workflows.md) | Independent Project Workflows and optional Team assignment |
| [ADR-026](026-team-and-project-workflow-ownership.md) | Team and Project ownership scopes for reusable Workflows |
| [ADR-027](027-standalone-task-workflows.md) | User-owned, Computer-bound Workflows for standalone Tasks |
| [ADR-028](028-runtime-and-collaboration-boundaries.md) | Agent Runtime, collaboration, and execution recovery boundaries |
| [ADR-029](029-project-bot-discussion-messages.md) | Project Bot discussion inboxes, outboxes and reply correlation |
| [ADR-030](030-project-bot-task-supervision.md) | Project Bot supervision across Task execution attempts |
| [ADR-031](031-project-bot-task-recovery.md) | Project Bot Task recovery and one bounded retry |
| [ADR-032](032-project-bot-execution.md) | Project Bot participation during Task execution |
| [ADR-033](033-workflow-step-retries.md) | Bounded Workflow step retries and private snapshot lifetime |
| [ADR-034](034-optional-completion-reports.md) | Optional completion reports and explicit work requirements |
| [ADR-035](035-task-delivery-requirements.md) | Reviewed Workflow assignments and required Task artifacts |
| [ADR-036](036-project-bot-task-guidance.md) | Proactive Project Bot guidance during Task execution |
| [ADR-037](037-independent-execution-review.md) | Independent execution review using bounded runtime evidence |
| [ADR-038](038-guidance-follow-up.md) | Follow up on Task guidance using subsequent execution evidence |
| [ADR-039](039-temporary-task-workflows.md) | Auto assignment and Task-local temporary Workflows |
| [ADR-040](040-markdown-handoff.md) | One Markdown record for Agent handoff |
| [ADR-041](041-project-bot-direct-delegation.md) | Project Bot Direct Delegation in individual conversations |
| [ADR-042](042-ai-task-acceptance.md) | AI acceptance and bounded rework for single-Agent Tasks |
| [ADR-043](043-workflow-continuation.md) | Bounded automatic continuation of unfinished Workflow steps |
| [ADR-044](044-workflow-step-decisions.md) | Explicit decisions for Workflow steps |
| [ADR-045](045-thread-goal-mode.md) | One continuation owner for explicit Goal mode in Standalone Threads |
