"""The capability vocabulary daemons advertise at registration.

A capability names a wire behaviour a daemon supports, so the backend can gate a
feature per computer instead of per release. This module is the one list of
them; ``packages/relay-core/src/daemon-node-protocol.ts`` is its TypeScript
mirror and ``tests/unit/test_client_version_parity.py`` pins the two together.

Whether a computer needs a client update is also decided here. Release identity
is reported separately as ``clientVersion``; required wire behaviours remain
capability-based so legacy daemons and mixed releases stay compatible.
A current daemon advertises every capability in
``DAEMON_NODE_CAPABILITIES``, so a registered computer missing any of them is
running an older client. A capability a daemon advertises only in some modes
must never join that set, or every such computer would read as outdated.
``DAEMON_RECOGNIZED_CAPABILITIES`` also accepts optimizations with a legacy fallback.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from .models import AGENT_NAMES

DAEMON_CAPABILITY_IMAGE_ATTACHMENTS = "image-attachments"
DAEMON_CAPABILITY_WORK_RESULTS = "work-results"
DAEMON_CAPABILITY_DIRECT_DELEGATION = "direct-delegation"
DAEMON_CAPABILITY_PROJECT_MANAGER = "project-manager"
DAEMON_CAPABILITY_PROJECT_MANAGER_MCP = "project-manager-mcp"
# Project roster members other than the manager get read-only Relay MCP tools.
DAEMON_CAPABILITY_PROJECT_READER_MCP = "project-reader-mcp"
# Every managed run has tokenless Relay MCP transport, even outside a Project.
DAEMON_CAPABILITY_RELAY_WORK_MCP = "relay-work-mcp"
DAEMON_CAPABILITY_AGENT_SKILLS = "agent-skills"
DAEMON_CAPABILITY_RUNTIME_REFRESH = "runtime-refresh"
DAEMON_CAPABILITY_PROJECT_WORKSPACE_DELETE = "project-workspace-delete"
DAEMON_CAPABILITY_GENERATED_FILES = "generated-files"
DAEMON_CAPABILITY_WORKSPACE_READ_SHARED = "workspace-read-shared"
DAEMON_CAPABILITY_WORKSPACE_LIST_THREAD_RECORDS = "workspace-list-thread-records"
DAEMON_CAPABILITY_STRUCTURED_AGENT_EVENTS = "structured-agent-events"
DAEMON_CAPABILITY_THREAD_WORKSPACES = "thread-workspaces"
DAEMON_CAPABILITY_PROJECT_WORKSPACES = "project-workspaces"
DAEMON_CAPABILITY_TASK_WORKSPACES = "task-workspaces"
DAEMON_CAPABILITY_ROUND_RESULT = "round-result"
DAEMON_CAPABILITY_WORKFLOW_RESULTS = "workflow-results"
DAEMON_CAPABILITY_PRODUCED_FILES = "produced-files"
# The daemon passes an agent's pinned model to its runtime CLI.
DAEMON_CAPABILITY_AGENT_MODEL = "agent-model"
DAEMON_CAPABILITY_REASONING_EFFORT = "reasoning-effort"
# A runtime behind a custom endpoint reports only the models that endpoint lists.
DAEMON_CAPABILITY_ENDPOINT_MODELS = "endpoint-models"
DAEMON_CAPABILITY_HANDOFF_VALIDATION = "handoff-validation"
DAEMON_CAPABILITY_EXECUTION_JOURNAL_REPORT = "execution-journal-report"
DAEMON_CAPABILITY_AGENT_RESUME = "agent-resume"
# The daemon reports a setup round's proposal file on run.completed.
DAEMON_CAPABILITY_PROJECT_SETUP = "project-setup"
# The daemon links existing directories as project workspaces (`links/<id>`).
DAEMON_CAPABILITY_PROJECT_LINKS = "project-links"
# The daemon honours the backend's `artifactsDir` on run.start: an automation's
# occurrences share one directory with per-run artifacts, and a project
# workspace is its own deliverable location with no `artifacts/` directory.
DAEMON_CAPABILITY_ARTIFACT_LAYOUT = "artifact-layout"
# Hidden thread records, migration-aware handoff validation, and snapshots.
DAEMON_CAPABILITY_DOT_THREAD_RECORDS = "dot-thread-records"
# Thread records under `.relay/threads/`, moved there from `.threads/` and `threads/`.
DAEMON_CAPABILITY_RELAY_THREAD_RECORDS = "relay-thread-records"

DAEMON_CAPABILITY_NATIVE_RUNTIME_STARTUP = "native-runtime-startup"
DAEMON_CAPABILITY_DURABLE_REPORTS = "durable-reports"
DAEMON_CAPABILITY_REPORT_CLEANUP = "report-cleanup"
# Wait for backend output receipts before completion, with a 60s default drain
# budget; keep unacknowledged output in the durable outbox for late replay.
DAEMON_CAPABILITY_DURABLE_OUTPUT_ACK = "durable-output-ack"

DAEMON_CAPABILITY_CONNECTION_ADAPTERS = "connection-adapters"
DAEMON_CAPABILITY_SERVICE_CONNECTIONS = "service-connections"

DAEMON_CAPABILITY_WORKSPACE_SCOPE = "workspace-scope"
# Project scope pins the recorded directory, including independently named links.
DAEMON_CAPABILITY_PROJECT_WORKSPACE_SCOPE = "project-workspace-scope"

DAEMON_NODE_CAPABILITIES = frozenset(
    {
        DAEMON_CAPABILITY_WORKSPACE_SCOPE,
        DAEMON_CAPABILITY_PROJECT_WORKSPACE_SCOPE,
        DAEMON_CAPABILITY_DURABLE_REPORTS,
        DAEMON_CAPABILITY_DURABLE_OUTPUT_ACK,
        DAEMON_CAPABILITY_WORK_RESULTS,
        DAEMON_CAPABILITY_SERVICE_CONNECTIONS,
        DAEMON_CAPABILITY_DIRECT_DELEGATION,
        DAEMON_CAPABILITY_PROJECT_MANAGER,
        DAEMON_CAPABILITY_PROJECT_MANAGER_MCP,
        DAEMON_CAPABILITY_PROJECT_READER_MCP,
        DAEMON_CAPABILITY_RELAY_WORK_MCP,
        DAEMON_CAPABILITY_IMAGE_ATTACHMENTS,
        DAEMON_CAPABILITY_AGENT_SKILLS,
        DAEMON_CAPABILITY_RUNTIME_REFRESH,
        DAEMON_CAPABILITY_PROJECT_WORKSPACE_DELETE,
        DAEMON_CAPABILITY_GENERATED_FILES,
        DAEMON_CAPABILITY_WORKSPACE_READ_SHARED,
        DAEMON_CAPABILITY_STRUCTURED_AGENT_EVENTS,
        DAEMON_CAPABILITY_THREAD_WORKSPACES,
        DAEMON_CAPABILITY_PROJECT_WORKSPACES,
        DAEMON_CAPABILITY_TASK_WORKSPACES,
        DAEMON_CAPABILITY_ROUND_RESULT,
        DAEMON_CAPABILITY_WORKFLOW_RESULTS,
        DAEMON_CAPABILITY_PRODUCED_FILES,
        DAEMON_CAPABILITY_HANDOFF_VALIDATION,
        DAEMON_CAPABILITY_AGENT_MODEL,
        DAEMON_CAPABILITY_ENDPOINT_MODELS,
        DAEMON_CAPABILITY_EXECUTION_JOURNAL_REPORT,
        DAEMON_CAPABILITY_AGENT_RESUME,
        DAEMON_CAPABILITY_PROJECT_SETUP,
        DAEMON_CAPABILITY_PROJECT_LINKS,
        DAEMON_CAPABILITY_ARTIFACT_LAYOUT,
        DAEMON_CAPABILITY_DOT_THREAD_RECORDS,
        DAEMON_CAPABILITY_RELAY_THREAD_RECORDS,
    }
)

# The daemon answers `run.steer` by handing a message to a live run through its
# runtime adapter. Optional: without it, the backend stops the run and sends the
# message next, so a computer lacking it is not outdated.
DAEMON_CAPABILITY_LIVE_MESSAGES = "live-messages"

# The daemon honours `resume_mode: "continue"`: an agent's next turn in a thread
# resumes its own runtime conversation and reads only what happened since.
# Optional: without it the full transcript is replayed into a fresh one.
DAEMON_CAPABILITY_AGENT_CONTINUE = "agent-continue"
DAEMON_CAPABILITY_TASK_VERIFICATION = "task-verification"
DAEMON_CAPABILITY_TASK_ATTACHMENTS = "task-attachments"
DAEMON_CAPABILITY_PARALLEL_WORKFLOW = "parallel-workflow"

# The backend can still serve the combined listing through ordinary commands,
# stop-and-send stands in for live messages, and a transcript replay stands in
# for a continued conversation.
DAEMON_RECOGNIZED_CAPABILITIES = DAEMON_NODE_CAPABILITIES | {
    DAEMON_CAPABILITY_CONNECTION_ADAPTERS,
    DAEMON_CAPABILITY_REASONING_EFFORT,
    DAEMON_CAPABILITY_WORKSPACE_LIST_THREAD_RECORDS,
    DAEMON_CAPABILITY_NATIVE_RUNTIME_STARTUP,
    DAEMON_CAPABILITY_LIVE_MESSAGES,
    DAEMON_CAPABILITY_AGENT_CONTINUE,
    DAEMON_CAPABILITY_REPORT_CLEANUP,
    DAEMON_CAPABILITY_TASK_VERIFICATION,
    DAEMON_CAPABILITY_TASK_ATTACHMENTS,
    "automation-report",
    "extended-discussion",
    "goal-mode-v1", "codex-goal-v1", "claude-goal-v1", "antigravity-goal-v1", "opencode-goal-v1", "grok-goal-v1",
    DAEMON_CAPABILITY_PARALLEL_WORKFLOW,
}


def has_capability(node: Mapping[str, Any] | None, capability: str) -> bool:
    """Whether a node record advertises ``capability``."""
    if not node:
        return False
    return capability in (node.get("capabilities") or [])


def missing_capabilities(
    node: Mapping[str, Any], known: frozenset[str] = DAEMON_NODE_CAPABILITIES,
) -> list[str]:
    """Capabilities this backend knows that the computer did not advertise.

    Empty for a computer that never registered: a provisioned placeholder has
    reported nothing yet, which is not the same as reporting an old client.
    """
    if not node.get("lastSeenAt"):
        return []
    advertised = set(node.get("capabilities") or [])
    return sorted(known - advertised)


def client_outdated(node: Mapping[str, Any]) -> bool:
    return bool(missing_capabilities(node))


def connection_runtime_error(node: Mapping[str, Any] | None, runtime: str | None) -> str | None:
    if runtime and runtime not in AGENT_NAMES:
        return "connection_runtime_unsupported"
    if not has_capability(node, DAEMON_CAPABILITY_SERVICE_CONNECTIONS) or (
        runtime and runtime not in ("codex", "claude") and not has_capability(node, DAEMON_CAPABILITY_CONNECTION_ADAPTERS)
    ):
        return "connection_client_update_required"
    return None
