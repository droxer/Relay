"""Correlate a guidance answer with later evidence in the same execution."""
from datetime import datetime
from typing import Any

from . import policy
from .evidence import goal_digest


def latest(task: dict[str, Any], watch: dict[str, Any], session_id: str) -> dict[str, Any] | None:
    request = next((e for e in reversed(task["events"]) if e["type"] == "task.progress_requested"
                    and e.get("guidance") and e["revision"] == watch["revision"]), None)
    if (not request or request.get("reviewSession") != session_id
            or request["subscriptionId"] != watch["subscription"] or request["botAgentId"] != watch["bot"]
            or request["agentId"] != task["assignedAgentId"] or request.get("goalDigest") != goal_digest(task)):
        return None
    return request


def pending(task: dict[str, Any], request: dict[str, Any] | None) -> bool:
    if not request:
        return False
    for item in reversed(task["activity"]):
        if item.get("guidanceId") != request["id"]:
            continue
        if item.get("reviewVerdict") in ("corrected", "persisting") or item.get("guidanceState") == "escalated":
            return False
        if item.get("guidanceState") in ("resolved", "answered"):
            return True
    return False


def ready_at(request: dict[str, Any]) -> float:
    return datetime.fromisoformat(request["timestamp"]).timestamp() + policy.COOLDOWN
