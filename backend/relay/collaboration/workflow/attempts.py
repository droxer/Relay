"""Stable work and attempt identities for a frozen Workflow Run."""
from __future__ import annotations

import json
from copy import deepcopy
from typing import Any
from uuid import NAMESPACE_URL, uuid5


def _identity(run_id: str, step_id: str, attempt: int | None) -> str:
    # Structured encoding keeps run IDs that contain separators distinct.
    value = json.dumps(["relay.project-workflow.v1", run_id, step_id, attempt])
    return str(uuid5(NAMESPACE_URL, value))


def workflow_work_item_id(run_id: str, step_id: str) -> str:
    return _identity(run_id, step_id, None)


def workflow_assignment_id(run_id: str, step_id: str, attempt: int) -> str:
    return _identity(run_id, step_id, attempt)


def validate_workflow_run_id(value: Any) -> str:
    if not isinstance(value, str) or not value.strip() or len(value) > 200:
        raise ValueError("workflow_run_id_invalid")
    return value


def validate_workflow_attempt(assignment: dict[str, Any]) -> tuple[str, str, int]:
    run_id = validate_workflow_run_id(assignment.get("workflowRunId"))
    step_id = assignment.get("workflowStepId")
    attempt = assignment.get("workflowAttempt")
    if (
        not isinstance(step_id, str) or not step_id
        or not isinstance(attempt, int) or isinstance(attempt, bool) or attempt < 1
        or assignment.get("assignmentId") != workflow_assignment_id(run_id, step_id, attempt)
        or assignment.get("workItemId") != workflow_work_item_id(run_id, step_id)
    ):
        raise ValueError("workflow_attempt_invalid")
    return run_id, step_id, attempt


def retry_workflow_assignment(assignment: dict[str, Any]) -> dict[str, Any]:
    """Give a ledger-authorized retry or repeat its own assignment identity."""
    run_id, step_id, attempt = validate_workflow_attempt(assignment)
    return {
        **deepcopy(assignment),
        "workflowAttempt": attempt + 1,
        "assignmentId": workflow_assignment_id(run_id, step_id, attempt + 1),
    }


def renew_workflow_step(run: dict[str, Any], index: int) -> None:
    """No successor consumed this attempt. Preserve sibling and pending identities."""
    step = run["assignments"][index]
    run["assignments"][index] = retry_workflow_assignment(step)
    status = "awaiting_approval" if step["awaitApproval"] else "ready"
    if "parallelSteps" in run:
        run["parallelSteps"][step["workflowStepId"]] = status
    else:
        run["status"] = status
