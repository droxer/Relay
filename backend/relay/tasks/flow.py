"""Task flow policy. Execution rounds never reset the work item's age."""

from __future__ import annotations

import os
from typing import Any

from ..core.task_capacity import WIP_EXEMPT_STATUSES, WIP_STARTED_STATUSES
from ..core.task_verification import CHECK_FIELD

UNKNOWN_REASON = "Execution needs attention."
WIP_WAIT_MESSAGE = "Work-in-progress capacity is full. This task will start automatically when a slot opens."
FLOW_STAGES = ("backlog", "assigned", "queued", "running", "review", "done", "cancelled")
# Used for new Tasks and for replaying records without a saved policy.
LEGACY_ACCEPTANCE_POLICY = "automatic"


def wip_limit() -> int:
    value = int(os.environ.get("RELAY_TASK_WIP_LIMIT", "5"))
    if value < 1:
        raise ValueError("RELAY_TASK_WIP_LIMIT must be a positive integer.")
    return value


def flow_scope(task: dict[str, Any]) -> str:
    return task.get("assigneeUserId") or task.get("ownerUserId") or "unowned"


def is_wip(task: dict[str, Any]) -> bool:
    if (
        task.get("isRoutine")
        or task.get("deletedAt")
        or task.get("status") in WIP_EXEMPT_STATUSES
        # A hold on review preserves the review stage until rework starts.
        or task.get("workflowStage") == "review"
    ):
        return False
    return bool(task.get("startedAt")) or task.get("status") in WIP_STARTED_STATUSES


def needs_wip_admission(current: dict[str, Any], updated: dict[str, Any]) -> bool:
    """Continuations retain a slot; reopening or changing user acquires one."""
    return is_wip(updated) and (
        not is_wip(current) or flow_scope(current) != flow_scope(updated)
    )


def apply_flow_status(task: dict[str, Any], event: dict[str, Any]) -> None:
    status = event["status"]
    previous = task["status"]
    stage = task.get("workflowStage", "backlog")
    if status in ("blocked", "waiting_for_human"):
        if previous != status:
            task[
                "blockedFromStatus" if status == "blocked" else "waitingFromStatus"
            ] = previous
        if status == "blocked":
            task.setdefault("blockedAt", event["timestamp"])
            task["blockerReason"] = event.get("reason") or UNKNOWN_REASON
            task["attention"] = blocked_attention(event)
            task["blockerOwnerUserId"] = event.get("actorUserId") or flow_scope(
                task
            )
        else:
            # What the agent asked for, so a surface can quote the question
            # instead of only saying that input is needed.
            task["waitingReason"] = event.get("reason") or UNKNOWN_REASON
            # The thread the answer belongs in. A wait without one (a parked
            # continuation, an unblock) may be answered from the task's room.
            if event.get("sessionId"):
                task["waitingSessionId"] = event["sessionId"]
            else:
                task.pop("waitingSessionId", None)
            # The agent's structured question: `inputQuestion`, the
            # `inputOptions` it offered, and `inputNotes` it stood in front of.
            if isinstance(event.get("request"), dict) and event["request"]:
                task["waitingRequest"] = dict(event["request"])
            else:
                task.pop("waitingRequest", None)
        # A wait after execution is still in progress; an impediment in review stays there.
        if stage not in ("backlog", "assigned", "queued", "running", "review") or (
            status == "waiting_for_human" and stage == "backlog"
        ):
            stage = "running"
    else:
        # `assigned` means the execution is queued. Admission may already have
        # reserved WIP and set startedAt, but the board must not report an
        # agent as running until the daemon emits the running status.
        stage = status
    if status != "blocked":
        for field in (
            "blockedAt",
            "blockerReason",
            "blockerOwnerUserId",
            "blockedFromStatus",
            "attention",
        ):
            task.pop(field, None)
    if status != "waiting_for_human":
        task.pop("waitingFromStatus", None)
        task.pop("waitingReason", None)
        task.pop("waitingSessionId", None)
        task.pop("waitingRequest", None)
    if status in ("running", "review", "waiting_for_human") and not task.get(
        "isRoutine"
    ):
        task.setdefault("startedAt", event["timestamp"])
    if status == "done":
        task.setdefault("finishedAt", event["timestamp"])
    else:
        task.pop("finishedAt", None)
    if status == "cancelled":
        task.setdefault("cancelledAt", event["timestamp"])
    else:
        task.pop("cancelledAt", None)
    task["workflowStage"] = stage


def task_acceptance_policy(task: dict[str, Any]) -> str:
    if task.get(CHECK_FIELD) or task.get("requiredArtifactPaths"):
        return "human"
    return task.get("acceptancePolicy", LEGACY_ACCEPTANCE_POLICY)


def acceptance_status(
    task: dict[str, Any], status: str, *, accepted_by_human: bool = False, accepted_by_ai: bool = False
) -> str:
    """The status a finished round actually lands on.

    A successful execution alone cannot count as an independent review.
    """
    if status != "done" or accepted_by_human:
        return status
    policy = task_acceptance_policy(task)
    if policy == "automatic" or (policy == "ai" and accepted_by_ai):
        return "done"
    return "review"


def validate_manual_transition(
    task: dict[str, Any], target: str, *, active: bool = False, unblock: bool = False
) -> None:
    current = task["status"]
    if target == current:
        return
    if active:
        raise ValueError("task_execution_active")
    if target == "done" and not task.get("isRoutine"):
        return
    if current == "cancelled" and target not in ("assigned", "backlog"):
        raise ValueError("task_reopen_required")
    if target == "cancelled" and (current == "done" or task.get("isRoutine")):
        raise ValueError("task_cancellation_not_allowed")
    if unblock:
        return  # Restores a recorded state; does not dispatch an agent.
    if target in ("running", "waiting_for_human", "queued"):
        raise ValueError("task_transition_requires_execution")
    if target == "review" and not task.get("startedAt"):
        raise ValueError("task_review_requires_work")
    if target == "done" and current != "review":
        raise ValueError("task_acceptance_requires_review")
    if target == "blocked" and current == "done":
        raise ValueError("task_reopen_required")
    if target == "backlog" and task.get("startedAt"):
        raise ValueError("task_started_cannot_return_to_backlog")


def blocked_attention(event: dict[str, Any]) -> dict[str, Any]:
    """A deterministic explanation derived solely from the blocked event."""
    metadata = event.get("attention")
    metadata = metadata if isinstance(metadata, dict) else {}
    reason = event.get("reason")
    reason = reason.strip()[:2000] if isinstance(reason, str) else ""
    known_reason = bool(reason and reason != UNKNOWN_REASON)
    code = metadata.get("code")
    code = code if isinstance(code, str) and code and len(code) <= 100 else "unknown"
    source = metadata.get("source")
    if source not in ("dispatch", "execution", "operator", "legacy"):
        source = "legacy"
    result = {
        "schemaVersion": 1,
        "code": code,
        "source": source,
        "summary": reason if known_reason else "The blocking event did not record a cause.",
        "evidence": "recorded" if known_reason else "unknown",
        "observedAt": event["timestamp"],
    }
    for key in ("sessionId", "runRequestId", "runId", "workflowAssignmentId"):
        value = metadata.get(key)
        if isinstance(value, str) and value and len(value) <= 200:
            result[key] = value
    return result
