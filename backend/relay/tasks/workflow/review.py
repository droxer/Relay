"""Owner confirmation of an edited Workflow on an already reviewed Task."""
from typing import Any

from ..assignment import validate_task_workflow
from ..requests import TaskRequestError, update_task_unless_dispatching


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
                or task.get("deletedAt") or task.get("status") not in ("backlog", "assigned", "queued", "blocked")):
            raise TaskRequestError(409, "task_workflow_review_unavailable")
        snapshot = validate_task_workflow(ctx, task)
        if not snapshot or snapshot.get("version") != version:
            raise TaskRequestError(409, "task_workflow_review_required")
        if task["reviewedWorkflowVersion"] == version:
            return task
        return update_task_unless_dispatching(ctx, task_id, {**body, "actorUserId": owner})
