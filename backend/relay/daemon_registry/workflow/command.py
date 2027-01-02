"""Build the Workflow-specific portion of a daemon run.start command."""
from __future__ import annotations

import json
from typing import Any
from uuid import NAMESPACE_URL, uuid5

from ...collaboration.workflow.brief import workflow_step_brief
from ...collaboration.workflow.events import is_ai_acceptance_run
from ...collaboration.workflow.parallel import workflow_review_attempt
from ...core.team_workflows import REVIEW_VERDICT
from ...core.next_steps import NEXT_STEPS_RELATIVE_PATH
from ...core.permission_requests import effective_permission_mode
from ...sessions.agent_state import initial_agent_state
from .requests import is_final_workflow_step, workflow_request_id


def isolated_retry_command(session: dict[str, Any], command: dict[str, Any]) -> bool:
    """Reject elevated commands and live Thread overrides, including after a capacity wait."""
    return bool(command.get("workflowIsolation") and not command.get("connections")
                and command.get("_permissionMode") != "yolo" and effective_permission_mode(session, command) == "ask"
                and not session.get("permissionRequests") and not session.get("permissionDecisions"))


def populate_workflow_command(
    command: dict[str, Any], run: dict[str, Any], *, session: dict[str, Any], index: int, task_goal: str,
) -> None:
    step = run["assignments"][index]
    # Workflow requests bypass the generic intake that supplies AgentState defaults.
    state = command["state"] = {
        **initial_agent_state(task_goal),
        **command["state"],
        "round_result_file": ".relay/round-result.json",
        "assignment_brief": workflow_step_brief(run, index),
        "optional_completion_report": not step.get("requiresStepDecision"),
        "task_decision_only": False,
        "workflow_expected_outputs": step["expectedOutputs"],
    }
    if step.get("maxRetries") or step.get("maxContinuations"):
        command["reportExecutionStarted"] = True
    if is_final_workflow_step(run, step["workflowStepId"]):
        state["next_steps_file"] = NEXT_STEPS_RELATIVE_PATH
    else:
        # Generic preparation sees each parallel child as a one-step request.
        state.pop("next_steps_file", None)
    if check := step.get("verificationCheck"):
        command["verificationCheck"] = check
        state["assignment_brief"] += ("\n\nThis step checks the committed Git candidate from the preceding work. "
                                      "Review it without changing HEAD or modifying the delivery.")
    if "parallelSteps" not in run:
        if (loop := run.get("loop")) and index == loop["reviewIndex"]:
            if is_ai_acceptance_run(run):
                # A reviewer starts fresh even when both Agents use the same runtime.
                for key in ("prior_conversation", "resume_prior_conversation", "resume_session_id", "resume_mode"):
                    state.pop(key, None)
                if manager := state.pop("project_manager", None):
                    state["project_reader"] = manager
            state["workflow_expected_outputs"] = list(dict.fromkeys([*step["expectedOutputs"], REVIEW_VERDICT]))
        return
    command["reportExecutionStarted"] = True
    for key in ("prior_conversation", "resume_prior_conversation", "resume_session_id", "resume_mode"):
        state.pop(key, None)
    if step.get("workflowReadOnly"):
        # Private snapshots exclude .relay. Only the integrating step can
        # persist shared notes, using each branch's required named outputs.
        state.pop("progress_file", None)
        command["workflowIsolation"] = _snapshot_isolation(run, step, index)
        manager = state.pop("project_manager", None)
        if manager:
            state["project_reader"] = manager
    # Admission may be delayed. Recheck the actual command after grants resolve.
    if not isolated_retry_command(session, command) and any(
        item.get("actorBotId") and item["workflowStepId"] == step["workflowStepId"]
        and item["workflowAttempt"] + 1 == step["workflowAttempt"]
        for item in run.get("recoveryDecisions", [])
    ):
        raise ValueError("workflow_bot_retry_permissions_changed")


def _snapshot_isolation(run: dict[str, Any], step: dict[str, Any], index: int) -> dict[str, Any]:
    review = workflow_review_attempt(run, index)
    group = step.get("workflowStageId")
    revision = None
    if group or step.get("workflowReview"):
        predecessors = set(step["dependsOnWorkItemIds"])
        inputs = [item["assignmentId"] for item in run["assignments"] if item["workItemId"] in predecessors]
        # A group shares one capture. Fresh predecessor attempts invalidate it during rework.
        revision = str(uuid5(NAMESPACE_URL, json.dumps([group or step["workflowStepId"], inputs])))
    elif review:
        revision = run["assignments"][index - 1]["assignmentId"]
    return {
        "workflowRunId": step["workflowRunId"],
        "parentRequestId": workflow_request_id(run),
        "snapshot": "review" if review else "investigation",
        **({"revision": revision} if revision else {}),
    }
