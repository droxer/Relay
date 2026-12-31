"""Recheck fixed Task advice at daemon delivery, including resumed turns."""
import time
from typing import Any

from ...core.project_roles import private_bot, project_member_ids
from ...persistence.engine import store_transaction
from ...persistence.reporting.supervision import current

GUIDANCE = {
    "stalled": "Check progress against the Task goal. Report evidence and blockers before repeating work.",
    "repeated_error": "The same error was reported three times. Check the cause and try a different safe approach.",
    "scope_drift": "Recheck the original Task goal. Set unrelated work aside and verify the smallest in-scope change.",
    "unresolved": "Review the blocker with the Project Bot if available. Ask the owner for any required decision.",
}


def question_for(reason: str, *, retry: bool = False) -> str:
    if retry:
        return GUIDANCE[reason] + " Which concrete step will you change, and how will you verify it?"

    return GUIDANCE[reason] + " What changed and what remains blocked?"


def eligible(task: dict[str, Any], project: dict[str, Any], bot: str, worker: str) -> bool:
    return bool(private_bot(project, bot) and project.get("taskRecoveryMode", "assisted") in ("assisted", "autonomous")
                and worker and worker == task.get("assignedAgentId") and worker in project_member_ids(project)
                and not any(task.get(field) for field in (
                    "assignedTeamId", "assignedWorkflowId", "verificationCheck", "isRoutine",
                    "sourceRoutineId", "waitingRequest", "deletedAt",
                )))


def allowed(registry: Any, task: dict[str, Any], project: dict[str, Any], bot: str, worker: str) -> bool:
    validator = registry.delegation_publication_validator
    if not validator or not eligible(task, project, bot, worker):
        return False
    try:
        validator(worker, bot, project["botAgent"])
    except (KeyError, ValueError):
        return False
    return True


def pending_advice(registry: Any, command: dict[str, Any], task_id: str) -> str | None:
    """No owner text or milestone text can enter a live instruction."""
    if not registry.task_store or not registry.project_store:
        return None
    try:
        with store_transaction(registry.task_store.engine) as conn:
            task = registry.task_store.get_task_record(task_id)
            owner = task.get("executionOwner") or {}
            if not task.get("supervision") or task["status"] != "running" or not owner:
                return None
            project = registry.project_store.get_project(task["projectId"])
            watch = current(conn, task, project) if project else None
            if not watch or not watch["question"] or watch["phase"] != "awaiting_progress":
                return None
            if command["type"] == "run.steer":
                if (watch["subscription"] != command["_guidanceSubscription"]
                        or watch["sequence"] != command["_guidanceSequence"]
                        or time.time() >= command["_guidanceExpires"]):
                    return None
                target = command["commandId"]
            else:
                target = command["id"]
            run = registry.daemon_store.get_run_request_delivery(owner["requestId"])
            if not run or run["status"] != "running" or run.get("currentCommandId") != target:
                return None
            session = registry.store.get_session_header(command["sessionId"])
            if (session.get("permissionRequests") or session.get("archived") or session.get("deletionRequestedAt")
                    or session.get("ownerUserId") != task["ownerUserId"] or session.get("projectId") != project["id"]
                    or not allowed(registry, task, project, watch["bot"], command.get("logicalAgentId") or "")):
                return None
            return next((GUIDANCE[key] for key in GUIDANCE
                         if watch["question"] in (question_for(key), question_for(key, retry=True))), None)
    except KeyError:
        return None
