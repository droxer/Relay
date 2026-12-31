"""Owner confirmation of an edited Workflow on an already reviewed Task."""
from typing import Any

from ..assignment import validate_task_workflow
from ..claims import dispatch_claim_active
from ..requests import TaskRequestError, update_task_unless_dispatching

REVIEWABLE_STATUSES = ("backlog", "assigned", "queued", "blocked")


def task_workflow_review(ctx: Any, task: dict[str, Any]) -> dict[str, Any]:
    """Compare only the version recorded on this Task with its live assignment."""
    version = task.get("reviewedWorkflowVersion")
    identity = task.get("assignedWorkflowId")
    if not (identity and version and task.get("projectId")) or task.get("assignedTeamId"):
        raise TaskRequestError(409, "task_workflow_review_unavailable")
    current = validate_task_workflow(ctx, task)
    if not current or current.get("id") != identity:
        raise TaskRequestError(409, "task_workflow_review_unavailable")
    reviewed = ctx.workflow_store.get_workflow_version(identity, version)
    if (not reviewed or reviewed.get("id") != identity or reviewed.get("deletedAt")
            or reviewed.get("projectId") != task["projectId"] or reviewed.get("ownerUserId") != task["ownerUserId"]
            or reviewed.get("ownerTeamId") or reviewed.get("computerId")):
        raise TaskRequestError(409, "task_workflow_review_unavailable")
    fields = ("id", "name", "version", "workflowSteps")
    return {
        "taskId": task["id"],
        "reviewed": {key: reviewed[key] for key in fields},
        "current": {key: current[key] for key in fields},
        "canConfirm": (
            version != current["version"] and task.get("status") in REVIEWABLE_STATUSES
            and not dispatch_claim_active(task) and not ctx.registry.daemon_store.active_run_request_for_task(task["id"])
        ),
    }


def review_workflow_version(
    ctx: Any, task_id: str, owner: str, body: dict[str, Any],
) -> dict[str, Any]:
    version = body["reviewedWorkflowVersion"]
    identity = body.get("assignedWorkflowId")
    if (set(body) != {"assignedWorkflowId", "reviewedWorkflowVersion"}
            or type(version) is not int or version < 1 or not isinstance(identity, str) or not identity):
        raise TaskRequestError(400, "task_workflow_review_invalid")
    with ctx.registry.dispatch_lock, ctx.task_store.task_write_scope(task_id) as task:
        if task.get("ownerUserId") != owner:
            raise TaskRequestError(403, "task_workflow_owner_required")
        if (not task.get("reviewedWorkflowVersion") or task.get("assignedWorkflowId") != identity
                or task.get("deletedAt") or task.get("status") not in REVIEWABLE_STATUSES):
            raise TaskRequestError(409, "task_workflow_review_unavailable")
        snapshot = validate_task_workflow(ctx, task)
        if not snapshot or snapshot.get("version") != version:
            raise TaskRequestError(409, "task_workflow_review_required")
        if task["reviewedWorkflowVersion"] == version:
            return task
        return update_task_unless_dispatching(ctx, task_id, {**body, "actorUserId": owner})
