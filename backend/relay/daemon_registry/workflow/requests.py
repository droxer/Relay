"""Stable request and attempt bindings shared across the Workflow lifecycle."""
from __future__ import annotations

from typing import Any
from uuid import NAMESPACE_URL, uuid5

from ...collaboration.workflow.attempts import workflow_assignment_id
from ...core.task_attachments import TASK_ATTACHMENTS_STATE_KEY


def workflow_gate_lock_key(session_id: str) -> str:
    return f"workflow-gate:{session_id}"


def workflow_execution_key(command_id: str) -> str:
    """Scope exit evidence to the command even when a late start races a retry."""
    return f"_relay_workflow_executing_{command_id}"


def workflow_request_id(run: dict[str, Any]) -> str:
    """Derive the parent request ID from the first attempt, including after retry."""
    first = run["assignments"][0]
    original = workflow_assignment_id(first["workflowRunId"], first["workflowStepId"], 1)
    return str(uuid5(NAMESPACE_URL, "relay.workflow-request.v1:" + original))


def workflow_step_request_id(assignment_id: str) -> str:
    return str(uuid5(NAMESPACE_URL, "relay.workflow-step.v1:" + assignment_id))


def is_final_workflow_step(run: dict[str, Any], step_id: str) -> bool:
    """The frozen last stage can contain several parallel steps."""
    last = run["assignments"][-1]
    if last["workflowStepId"] == step_id:
        return True
    stage = last.get("workflowStageId")
    return bool(stage) and any(
        item["workflowStepId"] == step_id and item.get("workflowStageId") == stage
        for item in run["assignments"]
    )


def workflow_binding(run: dict[str, Any], index: int | None = None) -> dict[str, Any]:
    attempt = run["assignments"][run["currentIndex"] if index is None else index]
    return {**{key: attempt[key] for key in (
        "workflowRunId", "workflowStepId", "workflowAttempt", "assignmentId",
    )}, "revision": run["revision"]}


def workflow_node_ids(session: dict[str, Any]) -> list[str]:
    """Lock every frozen participant before opening a write transaction."""
    return sorted({assignment["daemonNodeId"]
                   for run in session.get("workflowRuns", [])
                   for assignment in run["assignments"] if assignment.get("daemonNodeId")})


def workflow_request_state(run: dict[str, Any], request: dict[str, Any]) -> dict[str, Any]:
    """Keep the Task generation across steps/retries, discard terminal leases."""
    return {"_relay_workflow_admission": workflow_binding(run), **{
        key: value for key, value in request.get("state", {}).items()
        if key in (
            "_relay_task_source_revision", "_relay_task_source_status", "_relay_task_execution_revision",
            TASK_ATTACHMENTS_STATE_KEY, "_relay_parallel_workflow",
        )
    }}
