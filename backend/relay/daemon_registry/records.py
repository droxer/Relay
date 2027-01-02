"""Daemon-node and run-request record shapes: state keys, errors, and the pure
helpers that build or clean what the registry stores and sends.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any
from loguru import logger
from ..collaboration.models import (
    COLLABORATION_FINGERPRINT_STATE_KEY,
    COLLABORATION_MANIFEST_STATE_KEY,
)
from ..collaboration.approvals import (
    APPROVED_INDEX_STATE_KEY,
    PARKED_INDEX_STATE_KEY,
)
from ..collaboration.work import (
    WORK_STATE_KEYS,
)
from ..collaboration.policy import (
    PARTICIPANT_FAILURES_STATE_KEY,
    REPAIR_COUNT_STATE_KEY,
    REPAIR_NOTE_STATE_KEY,
    REPAIR_RESUME_INDEX_STATE_KEY,
    REPORT_REMINDED_STATE_KEY,
    REPORT_REMINDER_TARGET_STATE_KEY,
    ROUND_RESULT_REJECTED_STATE_KEY,
    ROUND_RESULT_STATE_KEY,
)
from ..core.model_policy import REASONING_EFFORTS, is_model_id
from ..core.daemon_records import node_without_subscription_usage
from ..core.runtime_status import AGENT_RUNTIME_STATUSES, RUNTIME_CHECK_FAILURES
from ..core.task_attachments import TASK_ATTACHMENTS_STATE_KEY
from ..core.timestamps import parse_iso
from ..core.models import (
    AGENT_NAMES,
)
from ..core.daemon_capabilities import (
    DAEMON_CAPABILITY_PROJECT_WORKSPACE_DELETE,
    has_capability,
)


ARTIFACT_SNAPSHOT_STATE_KEY = "_relay_artifact_snapshot"


def capacity_refused_start(event: dict[str, Any]) -> bool:
    return event.get("type") == "run.failed" and event.get("admissionRejected") in (
        "computer-capacity", "runtime-capacity",
    )


# Person-only round sources: an answer, a rerun/handoff, or an approval.
HUMAN_ROUND_SOURCES = frozenset({"message", "recovery", "approval"})


def is_human_started_round(manifest: dict[str, Any]) -> bool:
    """Whether a person started this round, including after a lead re-plan."""
    return manifest.get("source") in HUMAN_ROUND_SOURCES or manifest.get("humanStarted") is True


# Failures starting the next assignment (or closing the round) after a turn was
# finalized: `{index, attempts, retryAt, error}`. Past the cap the thread fails.
FOLLOW_UP_FAILURE_STATE_KEY = "_relay_follow_up_failure"


# What the round's speaking turn suggested its person ask next (bounded).
NEXT_STEPS_STATE_KEY = "_relay_next_steps"


# Run-request bookkeeping that has to survive being re-staged. Command state is
# filtered down to the agent-visible keys, so anything not listed here is lost
# the moment the next command is staged.
CARRIED_RUN_REQUEST_STATE_KEYS = frozenset(
    {
        "_relay_deliberation",
        "_relay_discussion_context",
        "_relay_goal_assignments",
        "_relay_workflow_admission",
        *WORK_STATE_KEYS,
        "input_attachments",
        TASK_ATTACHMENTS_STATE_KEY,
        "_relay_task_source_revision",
        "_relay_task_source_status",
        "_relay_task_execution_revision",
        REPAIR_COUNT_STATE_KEY,
        REPAIR_RESUME_INDEX_STATE_KEY,
        REPAIR_NOTE_STATE_KEY,
        REPORT_REMINDED_STATE_KEY,
        REPORT_REMINDER_TARGET_STATE_KEY,
        ROUND_RESULT_STATE_KEY,
        ROUND_RESULT_REJECTED_STATE_KEY,
        NEXT_STEPS_STATE_KEY,
        PARTICIPANT_FAILURES_STATE_KEY,
        FOLLOW_UP_FAILURE_STATE_KEY,
        COLLABORATION_MANIFEST_STATE_KEY,
        COLLABORATION_FINGERPRINT_STATE_KEY,
        APPROVED_INDEX_STATE_KEY,
        PARKED_INDEX_STATE_KEY,
    }
)


# Mirrors ROUND_RESULT_RELATIVE_PATH in relay-daemon: `.relay/` is excluded
# from the artifact scan, so the control file never becomes a deliverable.
ROUND_RESULT_RELATIVE_PATH = ".relay/round-result.json"


TERMINAL_EVENT_STATE_KEY = "_relay_terminal_event"


TERMINAL_CLAIM_ID_STATE_KEY = "_relay_terminal_claim_id"


TERMINAL_CLAIM_EXPIRES_STATE_KEY = "_relay_terminal_claim_expires_at"


PERSISTED_AGENT_STATE_KEYS = frozenset(
    {"task_goal", "agent_logs", "last_exit_code", "agent_failures", "token_usage"}
)


DAEMON_SANDBOX_MODES = frozenset({"none", "boxlite"})


# Status of a node an admin deleted. The row survives as a tombstone so a
# daemon that is still running cannot resurrect the node by re-registering.


WORKSPACE_DELETE_COMMAND = "workspace.delete"


def cleanup_node_rank(node: dict[str, Any]) -> tuple[bool, bool, str]:
    """Order a computer's nodes by how soon each could run project cleanup."""
    return (
        not has_capability(node, DAEMON_CAPABILITY_PROJECT_WORKSPACE_DELETE),
        not node.get("online"),
        node["id"],
    )


class UnknownDaemonNodeError(KeyError):
    """The requested node does not exist; the event cannot be accepted."""


class DeletedDaemonNodeError(Exception):
    """Raised when a daemon tries to register a node that was deleted."""


class CommandEventMismatchError(PermissionError):
    """An authenticated daemon's event names a command, lease, or run that
    is not the one it holds. The node's credential is fine, so the wire
    answers 409 (503 for recoverable late output), never the 401 a daemon
    reads as revocation."""


class LateOutputLeaseMismatchError(CommandEventMismatchError):
    """Retain late output for recovery without accepting an unverified lease."""


def public_sandbox_record(sandbox: dict[str, Any], *, include_subscription_usage: bool = False) -> dict[str, Any]:
    public = {
        k: v
        for k, v in sandbox.items()
        if k
        not in (
            "token",
            "tokenHash",
            "uiTokenHash",
            "nodeTokenHash",
            "nodeToken",
            "nodeTokenSecret",
            "enrollmentKey",
        )
        and v is not None
    }
    # Persisted node snapshots can predate the current runtime registry.
    for key in (
        "agents", "agentDetails", "agentInventory", "agentModels", "agentDefaultModels",
        "agentRoleDefaults", "agentRoleOverrides",
    ):
        if isinstance(values := public.get(key), dict):
            public[key] = {kind: values[kind] for kind in AGENT_NAMES if kind in values}
    if not include_subscription_usage:
        public = node_without_subscription_usage(public)
    for key in ("supportedAgents", "disabledAgents", "customModelEndpoints"):
        if isinstance(values := public.get(key), list):
            public[key] = [kind for kind in values if kind in AGENT_NAMES]
    if isinstance(capabilities := public.get("executorCapabilities"), list):
        public["executorCapabilities"] = [
            item for item in capabilities
            if isinstance(item, dict) and item.get("executorKind") in AGENT_NAMES
        ]
    return public


def provisioned_sandbox_record(sandbox: dict[str, Any]) -> dict[str, Any]:
    public = public_sandbox_record(sandbox)
    if sandbox.get("token"):
        public["token"] = sandbox["token"]
    return public


def _confined_workspace_path(root: str, subpath: str) -> str | None:
    """Join ``subpath`` under ``root``, or ``None`` if it would escape.

    Project subpaths are server-generated today, but this value ends up as the
    root that generated-file confinement is measured against, so an absolute or
    ``..``-bearing subpath would silently widen what a daemon can index.
    """
    candidate = Path(root) / subpath
    try:
        resolved = candidate.resolve()
        root_resolved = Path(root).resolve()
    except OSError:
        return None
    if resolved != root_resolved and root_resolved not in resolved.parents:
        logger.warning(
            "rejecting workspace subpath outside the node workspace",
            root=root,
            subpath=subpath,
        )
        return None
    return str(candidate)


def _string_metadata(value: Any, limit: int = 500) -> str | None:
    if not isinstance(value, str):
        return None
    text = value.strip()
    return text[:limit] if text else None


def _subscription_timestamp(value: Any) -> str | None:
    if isinstance(value, str) and value.endswith("Z") and "T" in value and len(value) <= 40 and parse_iso(value):
        return value
    return None


def _subscription_usage(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict) or not (checked_at := _subscription_timestamp(raw.get("checkedAt"))):
        return None
    windows = []
    entries = raw.get("windows")
    for entry in entries[:12] if isinstance(entries, list) else []:
        if not isinstance(entry, dict):
            continue
        minutes, percent = entry.get("minutes"), entry.get("usedPercent")
        if not isinstance(minutes, int) or isinstance(minutes, bool) or not 1 <= minutes <= 525_600:
            continue
        if not isinstance(percent, (int, float)) or isinstance(percent, bool) or not 0 <= percent <= 100:
            continue
        window: dict[str, Any] = {"minutes": minutes, "usedPercent": percent}
        if resets_at := _subscription_timestamp(entry.get("resetsAt")):
            window["resetsAt"] = resets_at
        if (group := _string_metadata(entry.get("group"), limit=80)) and group.isprintable():
            window["group"] = group
        windows.append(window)
    return {"checkedAt": checked_at, "windows": windows} if windows else None


def agent_registration_state(
    payload: dict[str, Any],
) -> tuple[dict[str, str], dict[str, dict[str, Any]]]:
    supported = set(payload.get("supportedAgents") or [])
    health_value = payload.get("agentHealth")
    raw_health = health_value if isinstance(health_value, dict) else {}
    capabilities_value = payload.get("executorCapabilities")
    raw_capabilities = (
        capabilities_value if isinstance(capabilities_value, list) else []
    )
    capability_by_kind = {
        item.get("executorKind"): item
        for item in raw_capabilities
        if isinstance(item, dict) and item.get("executorKind") in AGENT_NAMES
    }
    agents: dict[str, str] = {}
    details: dict[str, dict[str, Any]] = {}
    usage = payload.get("agentSubscriptionUsage")
    custom_endpoints = custom_model_endpoints_state(payload)
    for agent in AGENT_NAMES:
        capability = capability_by_kind.get(agent, {})
        reported_health = raw_health.get(agent)
        health = reported_health if isinstance(reported_health, dict) else {}
        status = capability.get("status", health.get("status"))
        agents[agent] = (
            status
            if isinstance(status, str) and status in AGENT_RUNTIME_STATUSES
            else "ready"
            if agent in supported
            else "unknown"
        )
        # Capabilities carry scheduling limits. The health report carries the
        # diagnostic for that same status, so keep both parts of the report.
        raw = {**health, **capability} if health.get("status") == status else capability
        if raw:
            detail: dict[str, Any] = {}
            for key in ("detail", "version", "adapter"):
                value = _string_metadata(raw.get(key))
                if value:
                    detail[key] = value
            reason = raw.get("failureReason")
            if status == "failed" and isinstance(reason, str) and reason in RUNTIME_CHECK_FAILURES:
                detail["failureReason"] = reason
            limit = raw.get("maxConcurrentRuns")
            if type(limit) is int and limit > 0:
                detail["maxConcurrentRuns"] = limit
            if agents[agent] == "ready" and payload.get("runtimeMetadataPending") is True:
                detail["metadataPending"] = True
            if detail:
                details[agent] = detail
        if agents[agent] == "ready" and agent not in custom_endpoints and isinstance(usage, dict):
            if subscription_usage := _subscription_usage(usage.get(agent)):
                details.setdefault(agent, {})["subscriptionUsage"] = subscription_usage
    catalogs = payload.get("agentReasoningEfforts")
    available = agent_models_state(payload)
    defaults = agent_default_models_state(payload)
    for kind, allowed in REASONING_EFFORTS.items():
        raw_efforts = catalogs.get(kind) if isinstance(catalogs, dict) else None
        if kind == "codex":
            if kind in custom_endpoints:
                continue
            raw_efforts = raw_efforts or payload.get("codexReasoningEfforts")
        if agents.get(kind) != "ready" or not isinstance(raw_efforts, dict):
            continue
        models = available.get(kind, [])
        efforts = {
            model: [level for level in allowed if level in levels]
            for model in models if isinstance(levels := raw_efforts.get(model), list)
        }
        if efforts:
            default = defaults.get(kind)
            # Variant-based CLIs need a concrete model to select a level.
            if default or kind in ("antigravity", "opencode"):
                efforts[""] = efforts.get(default or "", [])
            else:
                efforts[""] = [level for level in allowed if all(level in efforts.get(m, []) for m in models)]
            details.setdefault(kind, {})["reasoningEfforts"] = efforts
    return agents, details


_MCP_TRANSPORTS = ("stdio", "sse", "http")


def agent_inventory_state(
    payload: dict[str, Any],
) -> dict[str, dict[str, list[dict[str, str]]]]:
    """Sanitize the daemon-reported per-agent skill/MCP inventory.

    Untrusted daemon payload: keep only known agents and well-typed fields, and
    drop agents that report nothing so the record stays compact.
    """
    raw = payload.get("agentInventory")
    if not isinstance(raw, dict):
        return {}
    inventory: dict[str, dict[str, list[dict[str, str]]]] = {}
    for agent in AGENT_NAMES:
        entry = raw.get(agent)
        if not isinstance(entry, dict):
            continue
        skills = _clean_skills(entry.get("skills"))
        mcp_servers = _clean_mcp_servers(entry.get("mcpServers"))
        if skills or mcp_servers:
            inventory[agent] = {"skills": skills, "mcpServers": mcp_servers}
    return inventory


def agent_default_models_state(payload: dict[str, Any]) -> dict[str, str]:
    """Configured runtime defaults, bounded by the same rules as pinned models."""
    raw = payload.get("agentDefaultModels")
    if not isinstance(raw, dict):
        return {}
    return {agent: raw[agent] for agent in AGENT_NAMES if is_model_id(raw.get(agent))}


def agent_models_state(payload: dict[str, Any]) -> dict[str, list[str]]:
    """The model ids each runtime itself reports, known agents only.

    Untrusted daemon payload: keep only ids the model policy would accept, in
    the runtime's order, and drop duplicates and runtimes that report none.
    """
    raw = payload.get("agentModels")
    if not isinstance(raw, dict):
        return {}
    models: dict[str, list[str]] = {}
    for agent in AGENT_NAMES:
        entries = raw.get(agent)
        if not isinstance(entries, list):
            continue
        valid = list(dict.fromkeys(entry for entry in entries if is_model_id(entry)))
        if valid:
            models[agent] = valid
    return models


DAEMON_HOST_OSES = ("macos", "linux", "windows")


def host_os_state(payload: dict[str, Any]) -> str | None:
    """The operating system the daemon says it runs on, known values only."""
    raw = payload.get("hostOs")
    return raw if raw in DAEMON_HOST_OSES else None


def custom_model_endpoints_state(payload: dict[str, Any]) -> list[str]:
    """Runtimes the daemon says call a custom model endpoint, known agents only."""
    raw = payload.get("customModelEndpoints")
    if not isinstance(raw, list):
        return []
    return [agent for agent in AGENT_NAMES if agent in raw]


def daemon_command_payload(record: dict[str, Any]) -> dict[str, Any]:
    return {
        **{
            key: value
            for key, value in record["command"].items()
            if not key.startswith("_")
        },
        **({"leaseId": record["leaseId"]} if record.get("leaseId") else {}),
        **(
            {"leaseExpiresAt": record["leaseExpiresAt"]}
            if record.get("leaseExpiresAt")
            else {}
        ),
        **({"attempt": record["attempt"]} if record.get("attempt") is not None else {}),
    }


def _clean_skills(value: Any) -> list[dict[str, str]]:
    if not isinstance(value, list):
        return []
    skills: list[dict[str, str]] = []
    for item in value:
        if not isinstance(item, dict):
            continue
        name = _string_metadata(item.get("name"), limit=200)
        if not name:
            continue
        skill = {"name": name}
        namespace = _string_metadata(item.get("namespace"), limit=200)
        if namespace:
            skill["namespace"] = namespace
        description = _string_metadata(item.get("description"), limit=500)
        if description:
            skill["description"] = description
        skills.append(skill)
    return skills


def _clean_mcp_servers(value: Any) -> list[dict[str, str]]:
    if not isinstance(value, list):
        return []
    servers: list[dict[str, str]] = []
    for item in value:
        if not isinstance(item, dict):
            continue
        name = _string_metadata(item.get("name"), limit=200)
        if not name:
            continue
        transport = item.get("transport")
        server = {
            "name": name,
            "transport": transport if transport in _MCP_TRANSPORTS else "stdio",
        }
        command = _string_metadata(item.get("command"), limit=500)
        if command:
            server["command"] = command
        servers.append(server)
    return servers


def resumable_runtime_session(
    session: dict[str, Any], assignment: dict[str, Any]
) -> str | None:
    """The runtime conversation this agent's latest run in the thread used.

    Only the same logical agent (or, for legacy runs, the same executor) may
    resume it; a different agent never inherits another's conversation.
    """
    run = continuable_run(session, assignment)
    return run.get("runtimeSessionId") if run else None


_SETTLED_RUN_STATUSES = frozenset({"completed", "failed", "cancelled"})


def _latest_run_of_agent(
    session: dict[str, Any], assignment: dict[str, Any]
) -> dict[str, Any] | None:
    """This agent's newest run in the thread, if it ran on the same runtime.

    A conversation belongs to one runtime: an agent since switched from Codex
    to Claude cannot pick up its Codex thread, so it starts afresh.
    """
    agent_id = assignment.get("agentId")
    executor = assignment.get("executorKind")
    for run in reversed(session.get("agentRuns") or []):
        same_agent = run.get("logicalAgentId") == agent_id if agent_id else run.get("agent") == executor
        if not same_agent:
            continue
        if executor and run.get("agent") != executor:
            return None
        return run
    return None


def continuable_run(
    session: dict[str, Any], assignment: dict[str, Any]
) -> dict[str, Any] | None:
    """The finished run whose runtime conversation this agent's next turn continues.

    Only the agent's newest run counts: an older conversation would miss what
    the newest one did. It must have settled (a run still going cannot be
    resumed beside itself), reported its conversation, and — where both say —
    ran in the same placement, since a conversation lives on the computer
    that held it.
    """
    run = _latest_run_of_agent(session, assignment)
    if not run or run.get("status") not in _SETTLED_RUN_STATUSES:
        return None
    if not run.get("runtimeSessionId"):
        return None
    placement = assignment.get("placementId")
    if placement and run.get("placementId") and run["placementId"] != placement:
        return None
    return run


def runtime_context_run(
    session: dict[str, Any], run: dict[str, Any]
) -> dict[str, Any] | None:
    """Find the last turn known to have advanced this runtime conversation."""
    if not run.get("runtimeInputUnconfirmed"):
        return run
    for previous in reversed(session.get("agentRuns") or []):
        if (
            previous.get("runtimeSessionId") == run["runtimeSessionId"]
            and previous.get("logicalAgentId") == run.get("logicalAgentId")
            and previous.get("agent") == run.get("agent")
            and previous.get("status") in _SETTLED_RUN_STATUSES
            and not previous.get("runtimeInputUnconfirmed")
        ):
            placement = run.get("placementId")
            if not placement or not previous.get("placementId") or previous["placementId"] == placement:
                return previous
    return None


def daemon_active_run(run: dict[str, Any]) -> dict[str, Any]:
    return {
        key: run[key]
        for key in (
            "commandId",
            "sessionId",
            "runId",
            "agent",
            "taskGoal",
            "workspacePath",
            "startedAt",
            "logicalAgentId",
            "placementId",
        )
        if key in run
    }
