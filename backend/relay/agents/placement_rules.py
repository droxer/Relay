"""Placement creation, changes of Computer and derived runtime status."""

from __future__ import annotations

from typing import Any

from ..core.ids import new_database_id, now_iso
from ..core.models import AGENT_NAMES
from ..core.runtime_status import executor_not_ready_message

PLACEMENT_DESIRED_STATES = frozenset({"active", "draining", "removed"})
PLACEMENT_PATCH_FIELDS = frozenset({"desiredState", "priority", "workspacePolicy", "agentVersion", "conditions"})


def new_placement(agent: dict[str, Any], daemon_node_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    daemon_node_id = required_daemon_node_id(daemon_node_id)
    desired_state = payload.get("desiredState") or "active"
    if desired_state not in PLACEMENT_DESIRED_STATES:
        raise ValueError("desiredState must be active, draining, or removed.")
    priority = payload.get("priority", 100)
    if not isinstance(priority, int):
        raise ValueError("priority must be an integer.")
    workspace_policy = payload.get("workspacePolicy") or {"kind": "node-affine"}
    if not isinstance(workspace_policy, dict):
        raise ValueError("workspacePolicy must be an object.")
    managed_node_id = optional_managed_node_id(payload.get("managedNodeId"))
    timestamp = now_iso()
    return {
        "id": new_database_id(),
        "agentId": agent["id"],
        "supervisorUserId": agent["supervisorUserId"],
        "daemonNodeId": daemon_node_id,
        "executorKind": agent["executorKind"],
        "desiredState": desired_state,
        "priority": priority,
        "agentVersion": agent["version"],
        "workspacePolicy": workspace_policy,
        **({"managedNodeId": managed_node_id} if managed_node_id else {}),
        **({"computerId": payload["computerId"]} if payload.get("computerId") else {}),
        "conditions": [],
        "createdAt": timestamp,
        "updatedAt": timestamp,
    }


def updated_placement(current: dict[str, Any], patch: dict[str, Any]) -> tuple[dict[str, Any], str]:
    unknown = set(patch) - PLACEMENT_PATCH_FIELDS
    if unknown:
        raise ValueError(f"Unsupported placement field(s): {', '.join(sorted(unknown))}.")
    if "desiredState" in patch and patch["desiredState"] not in PLACEMENT_DESIRED_STATES:
        raise ValueError("desiredState must be active, draining, or removed.")
    if "priority" in patch and not isinstance(patch["priority"], int):
        raise ValueError("priority must be an integer.")
    if "agentVersion" in patch and not isinstance(patch["agentVersion"], int):
        raise ValueError("agentVersion must be an integer.")
    if "workspacePolicy" in patch and not isinstance(patch["workspacePolicy"], dict):
        raise ValueError("workspacePolicy must be an object.")
    if "conditions" in patch and not isinstance(patch["conditions"], list):
        raise ValueError("conditions must be an array.")

    updated = {**current, **patch, "updatedAt": now_iso()}
    event_type = "placement.updated"
    if patch.get("desiredState") == "draining":
        event_type = "placement.draining"
    elif patch.get("desiredState") == "removed":
        event_type = "placement.removed"
    return updated, event_type


def required_daemon_node_id(value: str) -> str:
    daemon_node_id = value.strip()
    if not daemon_node_id:
        raise ValueError("daemonNodeId is required.")
    return daemon_node_id


def optional_managed_node_id(value: Any) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str) or not value.strip():
        raise ValueError("managedNodeId must be a non-empty string.")
    return value.strip()


def rebind_computer_id(managed_node_id: str | None, computer_id_value: Any) -> str | None:
    if computer_id_value is not None and (not isinstance(computer_id_value, str) or not computer_id_value.strip()):
        raise ValueError("computerId must be a non-empty string.")
    requested = computer_id_value.strip() if computer_id_value is not None else None
    if managed_node_id is None:
        return requested
    managed_identity = f"managed:{managed_node_id}"
    if requested is not None and requested != managed_identity:
        raise ValueError("computerId must match managedNodeId.")
    return managed_identity


def rebound_placement(
    current: dict[str, Any],
    daemon_node_id: str,
    managed_node_id: str | None,
    computer_id_value: str | None,
) -> dict[str, Any]:
    """Bind a placement to a node, adopting that node's Computer identity.

    ``managedNodeId`` records managed ownership while ``computerId`` carries
    the stable identity for both managed and user-device Computers. Both
    are always rewritten from the target. Leaving stale values behind lets a
    managed node's sync reclaim a placement that now lives on a user
    device, which rebinds the placement back and forth indefinitely.
    """
    updated = {
        **current,
        "daemonNodeId": daemon_node_id,
        "desiredState": "active",
        "updatedAt": now_iso(),
    }
    if managed_node_id is not None:
        updated["managedNodeId"] = managed_node_id
    else:
        updated.pop("managedNodeId", None)
    if computer_id_value is not None:
        updated["computerId"] = computer_id_value
    else:
        updated.pop("computerId", None)
    return updated


def normalized_placement_snapshot(placement: dict[str, Any], supervisor_user_id: str | None = None) -> dict[str, Any]:
    owner = placement.get("supervisorUserId") or placement.get("userId") or supervisor_user_id
    return {**placement, "supervisorUserId": owner} if owner else placement


def _placement_status_result(
    placement: dict[str, Any],
    status: str,
    reason: str | None = None,
    message: str | None = None,
) -> dict[str, Any]:
    conditions = [{"reason": reason, "message": message}] if reason is not None and message is not None else []
    return {**placement, "status": status, "conditions": conditions}


def placement_status(
    placement: dict[str, Any],
    agent: dict[str, Any] | None,
    daemon_node: dict[str, Any] | None,
) -> dict[str, Any]:
    if placement.get("desiredState") != "active":
        return _placement_status_result(
            placement, "offline", "placement_not_active", "Placement is not accepting new work."
        )
    if not agent or agent.get("deletedAt") or not agent.get("enabled", True):
        return _placement_status_result(
            placement, "incompatible", "agent_disabled", "Logical agent is disabled or deleted."
        )
    if not daemon_node:
        return _placement_status_result(placement, "offline", "node_not_found", "Runtime node is not registered.")
    if not daemon_node.get("online") or daemon_node.get("stale"):
        return _placement_status_result(placement, "offline", "node_offline", "Runtime node heartbeat is not live.")
    executor_kind = placement.get("executorKind")
    if executor_kind in set(daemon_node.get("disabledAgents") or []):
        return _placement_status_result(
            placement,
            "incompatible",
            "executor_not_ready",
            f"{executor_kind} is disabled on this runtime node.",
        )
    executor_status = (daemon_node.get("agents") or {}).get(executor_kind)
    if executor_kind not in AGENT_NAMES or executor_status != "ready":
        return _placement_status_result(
            placement,
            "incompatible",
            "executor_not_ready",
            executor_not_ready_message(str(executor_kind), executor_status),
        )
    is_busy = any(
        run.get("logicalAgentId") == placement["agentId"]
        or (run.get("placementId") and run["placementId"] == placement["id"])
        for run in daemon_node.get("activeRuns") or []
    )
    return _placement_status_result(placement, "busy" if is_busy else "ready")
