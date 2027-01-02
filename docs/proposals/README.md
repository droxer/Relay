# Unfinished designs

These documents contain proposed behavior or a mixture of implemented foundations
and unfinished rollout work. Their status sections describe that boundary;
use the [API reference](../api.md), [current guides](../README.md), and code
for implemented contracts.

| Design | Remaining scope |
| --- | --- |
| [Daemon reliability and runtime scaling](daemon-runtime-scaling.md) | Remaining lifecycle extraction, persistence offloading, production telemetry, and scale-validation gates |
| [Agent runtime](agent-runtime.md) | Placement reconciliation, artifact transfer, and compatibility retirement |
| [Goal mode (中文)](goal-mode.zh-CN.md) | Additional native runtimes, independent verification, pause and extension, Task and Workflow integration |
| [Managed computer provisioning](managed-computer-provisioning.md) | Remaining provisioning workflow and provider design; the local-process and Fly Machines providers already exist |
| [Connections](connections.md) | Native event subscriptions and management extensions |
| [Project Bot coordination in discussions](project-bot-discussions.md) | Composer shortcut and confirmation for large groups |
| [Task answer handoff (中文)](task-answer-handoff.zh-CN.md) | Decide how to pass an owner’s answer to the next Agent |
| [Agent collaboration roadmap (中文)](agent-collaboration-roadmap.zh-CN.md) | Evaluate model recommendations, owner review effort and end-to-end parallel Workflow costs |
| [Project-owned tasks](project-task-ownership.md) | Backend-wide required ownership, legacy migration, and deferred computer setup |

Update or remove a proposal when its work ships. Keep lasting rationale in an
[ADR](../adr/README.md); implementation checklists and test transcripts belong
in Git history.
