"""State transitions for isolated Workflow stages and independent reviews."""
from __future__ import annotations

from typing import Any

from ...core.team_workflows import REVIEW_FEEDBACK, REVIEW_VERDICT
from .attempts import retry_workflow_assignment


def parallel_workflow_run(assignments: list[dict[str, Any]]) -> bool:
    return any(item.get("workflowReadOnly") for item in assignments)


def workflow_review_attempt(run: dict[str, Any], index: int) -> bool:
    assignment = run["assignments"][index]
    if assignment.get("workflowReview"):
        return True
    # Frozen four-step Workflows encoded their review by position.
    return bool(assignment.get("workflowReadOnly") and not assignment.get("workflowStageId")
                and index == 3 and len(run["assignments"]) == 4)


def project_parallel_workflow(run: dict[str, Any]) -> None:
    states = run["parallelSteps"]
    assignments = run["assignments"]
    by_work = {item["workItemId"]: item["workflowStepId"] for item in assignments}
    for item in assignments:
        step = item["workflowStepId"]
        if states[step] == "pending" and all(
            states[by_work[key]] == "succeeded" for key in item["dependsOnWorkItemIds"]
        ):
            states[step] = "awaiting_approval" if item["awaitApproval"] else "ready"
    for status in ("blocked", "awaiting_input", "awaiting_approval", "ready"):
        for index, item in enumerate(assignments):
            if states[item["workflowStepId"]] == status:
                run["currentIndex"] = index
                run["status"] = status
                return
    run["status"] = "completed"
    run["currentIndex"] = len(assignments) - 1


def parallel_workflow_inputs(run: dict[str, Any], attempt: dict[str, Any]) -> list[dict[str, Any]]:
    by_work = {item["workItemId"]: item for item in run["assignments"]}
    predecessors: set[str] = set()
    pending = list(attempt["dependsOnWorkItemIds"])
    while pending:
        item = by_work[pending.pop()]
        if item["assignmentId"] not in predecessors:
            predecessors.add(item["assignmentId"])
            pending.extend(item["dependsOnWorkItemIds"])
    return [item for item in run.get("attemptResults", [])
            if item["assignmentId"] in predecessors and item["status"] == "succeeded"]


def parallel_output_manifest(run: dict[str, Any], attempt: dict[str, Any]) -> dict[str, Any]:
    """Group current predecessor reports without collapsing colliding names.

    Assignment and execution identities are recorded source versions, not a
    claim that an Agent's evidence or artifact reference has been verified.
    """
    outputs: dict[str, list[dict[str, Any]]] = {}
    for result in parallel_workflow_inputs(run, attempt):
        source = {key: result[key] for key in (
            "workflowStepId", "workflowAttempt", "assignmentId", "runId", "commandId",
        )}
        for name, content in result["outputs"].items():
            outputs.setdefault(name, []).append({
                "source": source, "content": content, "evidence": list(result.get("evidence", [])),
            })
    return {"outputs": outputs, "conflicts": [name for name, sources in outputs.items() if len(sources) > 1]}


def parallel_attempt_index(run: dict[str, Any], event: dict[str, Any]) -> int:
    for index, item in enumerate(run["assignments"]):
        if all(event.get(key) == item[key] for key in ("workflowStepId", "workflowAttempt", "assignmentId")):
            return index
    raise ValueError("workflow_attempt_mismatch")


def parallel_result(run: dict[str, Any], index: int, result: dict[str, Any]) -> dict[str, Any]:
    if not workflow_review_attempt(run, index) or result["status"] != "succeeded":
        return result
    if result["outputs"].get(REVIEW_VERDICT) == "pass":
        return result
    if result["outputs"].get(REVIEW_VERDICT) == "revise" and result["outputs"].get(REVIEW_FEEDBACK):
        return {**result, "status": "blocked", "reason": "workflow_review_changes_requested"}
    return {**result, "status": "blocked", "reason": "workflow_review_verdict_required"}


def retry_parallel_step(run: dict[str, Any], index: int, *, answered: bool = False) -> None:
    assignments = run["assignments"]
    affected = {assignments[index]["workItemId"]}
    for item_index, item in enumerate(assignments):
        if item["workItemId"] in affected or affected.intersection(item["dependsOnWorkItemIds"]):
            affected.add(item["workItemId"])
            run["parallelSteps"][item["workflowStepId"]] = "pending"
            run.get("parallelAdmissionErrors", {}).pop(item["workflowStepId"], None)
            assignments[item_index] = retry_workflow_assignment(item)
    if answered:
        run["parallelSteps"][assignments[index]["workflowStepId"]] = "ready"
    project_parallel_workflow(run)


def recover_parallel_step(
    current: dict[str, Any], updated: dict[str, Any], event: dict[str, Any],
) -> None:
    index = parallel_attempt_index(current, event)
    step = current["assignments"][index]
    status = current["parallelSteps"][step["workflowStepId"]]
    kind = event["kind"]
    if kind == "retry" and status == "blocked":
        retry_parallel_step(updated, index)
    elif kind == "answer" and status == "awaiting_input":
        retry_parallel_step(updated, index, answered=True)
    elif kind == "rework" and workflow_review_attempt(current, index) and status == "blocked":
        result: dict[str, Any] = next((item for item in reversed(current.get("attemptResults", []))
                       if item["assignmentId"] == step["assignmentId"]), {})
        if result.get("reason") != "workflow_review_changes_requested":
            raise ValueError("workflow_rework_requires_review")
        target = next((i for i, item in enumerate(current["assignments"][:index])
                       if item["workflowStepId"] == event.get("redoStepId")), None)
        if target is None:
            raise ValueError("workflow_rework_step_invalid")
        retry_parallel_step(updated, target)
    else:
        raise ValueError("workflow_parallel_decision_invalid")


def apply_parallel_delivery(
    current: dict[str, Any], event: dict[str, Any],
) -> dict[str, Any]:
    states = current.get("parallelSteps")
    if not states or states.get(event["workflowStepId"]) != "ready":
        raise ValueError("workflow_step_not_ready")
    delivery = event.get("delivery")
    history = current.get("parallelDelivery", {})
    prior = history.get(event["assignmentId"])
    if (prior, delivery) not in ((None, "queued"), ("queued", "running")):
        raise ValueError("workflow_step_delivery_invalid")
    return {**current, "parallelDelivery": {**history, event["assignmentId"]: delivery}}
