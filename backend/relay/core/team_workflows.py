"""Strict persisted contract for ordered Custom Workflow steps."""
from __future__ import annotations

import re
from typing import Any

from .task_verification import CHECK_FIELD, check_definition

WORKFLOW_FIELDS = frozenset({"projectId", "workflowSteps"})
MAX_WORKFLOW_RETRIES = 3
STEP_LIMITS = {"maxRetries": (0, MAX_WORKFLOW_RETRIES), "maxContinuations": (0, 10),
               "continuationMinutes": (0, 10080), "continuationTokens": (0, 100_000_000)}
STEP_FIELDS = frozenset({
    "id", "name", "agentId", "instructions", "expectedOutputs",
    "acceptanceCriteria", "kind", "requiresApproval", "repeatOnChanges", "parallelWithPrevious", "executionMode",
    CHECK_FIELD, *STEP_LIMITS,
})
MAX_WORKFLOW_ITERATIONS = 10
MAX_WORKFLOW_OUTPUTS = 32
AI_ACCEPTANCE_PREFIX = "ai-acceptance:"
REVIEW_VERDICT = "reviewVerdict"
REVIEW_FEEDBACK = "reviewFeedback"


def is_workflow_team(team: dict[str, Any]) -> bool:
    # Presence, not truthiness: a damaged contract must never run as a legacy Team.
    return bool(WORKFLOW_FIELDS & team.keys())


def workflow_fields(payload: dict[str, Any], *, current: dict[str, Any] | None = None) -> dict[str, Any]:
    merged = {**(current or {}), **payload}
    if not is_workflow_team(merged):
        return {}
    project = _text(merged.get("projectId"), "projectId", 128)
    if current and is_workflow_team(current) and project != current.get("projectId"):
        raise ValueError("team_workflow_project_immutable")
    if merged.get("collaborationStyle") is not None or merged.get("humanApproval") not in (None, False):
        raise ValueError("team_workflow_legacy_policy_conflict")
    return {"projectId": project, "workflowSteps": normalize_workflow_steps(
        merged.get("workflowSteps"), merged.get("memberAgentIds") or [],
    )}


def normalize_workflow_steps(steps: Any, members: list[str]) -> list[dict[str, Any]]:
    if not isinstance(steps, list) or not 1 <= len(steps) <= 64:
        raise ValueError("workflowSteps must contain 1 to 64 steps.")
    normalized = []
    earlier: set[str] = set()
    has_loop = False
    for raw in steps:
        step = _step(raw, members)
        if step["id"] in earlier:
            raise ValueError("team_workflow_duplicate_step_id")
        if "repeatOnChanges" in raw:
            repeat = raw["repeatOnChanges"]
            if (has_loop or not isinstance(repeat, dict) or repeat.keys() != {"fromStepId", "maxIterations"}
                    or not isinstance(repeat["fromStepId"], str) or repeat["fromStepId"] not in earlier
                    or type(repeat["maxIterations"]) is not int
                    or not 2 <= repeat["maxIterations"] <= MAX_WORKFLOW_ITERATIONS
                    or len(set(step.get("expectedOutputs", [])) | {REVIEW_VERDICT, REVIEW_FEEDBACK}) > MAX_WORKFLOW_OUTPUTS):
                raise ValueError("workflow_repeat_invalid")
            step["repeatOnChanges"] = dict(repeat)
            has_loop = True
        normalized.append(step)
        earlier.add(step["id"])
    parallel = [index for index, step in enumerate(normalized) if step.get("parallelWithPrevious")]
    for index, step in enumerate(normalized):
        if step.get(CHECK_FIELD) and (index != len(normalized) - 1 or parallel or step.get("executionMode")
                                      or step.get("repeatOnChanges") or step.get("kind") == "deployment"):
            raise ValueError("workflow_verification_requires_final_step")
    has_modes = any("executionMode" in step for step in normalized)
    if parallel and (
        parallel != [1] or len(normalized) != 4 or has_loop or has_modes
        or normalized[0]["agentId"] == normalized[1]["agentId"]
        or normalized[2]["agentId"] == normalized[3]["agentId"]
        or any(not step.get("expectedOutputs") for step in normalized[:3])
        or any(step.get("kind") == "deployment" for step in normalized[:2] + normalized[3:])
        or len(set(normalized[-1].get("expectedOutputs", [])) | {REVIEW_VERDICT, REVIEW_FEEDBACK}) > MAX_WORKFLOW_OUTPUTS
    ):
        raise ValueError("workflow_parallel_steps_invalid")
    if has_modes:
        if has_loop or normalized[0].get("executionMode"):
            raise ValueError("workflow_parallel_steps_invalid")
        previous: list[dict[str, Any]] = []
        for stage in workflow_step_stages(normalized):
            first = stage[0]
            if len(stage) > 1 and (
                first.get("executionMode") == "review"
                or any(step.get("kind") == "deployment" for step in stage)
            ):
                raise ValueError("workflow_parallel_steps_invalid")
            if first.get("executionMode") == "review" and (
                first.get("kind") == "deployment"
                or any(step["agentId"] == first["agentId"] for step in previous)
                or len(set(first.get("expectedOutputs", [])) | {REVIEW_VERDICT, REVIEW_FEEDBACK}) > MAX_WORKFLOW_OUTPUTS
            ):
                raise ValueError("workflow_parallel_steps_invalid")
            previous = stage
    return normalized


def workflow_step_stages(steps: list[dict[str, Any]]) -> list[list[dict[str, Any]]]:
    """Consecutive steps marked parallel join the stage that precedes them."""
    stages: list[list[dict[str, Any]]] = []
    for step in steps:
        if stages and step.get("executionMode") == "parallel":
            stages[-1].append(step)
        else:
            stages.append([step])
    return stages


def _step(value: Any, members: list[str]) -> dict[str, Any]:
    if not isinstance(value, dict) or set(value) - STEP_FIELDS:
        raise ValueError("Invalid workflow step fields.")
    step_id = _text(value.get("id"), "id", 64)
    if not re.fullmatch(r"[A-Za-z0-9_-]+", step_id):
        raise ValueError("Invalid workflow step id.")
    agent_id = _text(value.get("agentId"), "agentId", 128)
    if agent_id not in members:
        raise ValueError("team_workflow_assignee_not_member")
    # Read legacy classifications without adding types to new steps. Keep the
    # field when supplied so frozen workflow snapshots remain comparable.
    if "kind" in value and value["kind"] not in ("work", "deployment"):
        raise ValueError("Workflow kind must be work or deployment.")
    approval = value.get("requiresApproval", False)
    if not isinstance(approval, bool):
        raise ValueError("requiresApproval must be a boolean.")
    for key, (low, high) in STEP_LIMITS.items():
        if key in value and (type(value[key]) is not int or not low <= value[key] <= high):
            raise ValueError(f"{key} must be an integer from {low} to {high}.")
    parallel = value.get("parallelWithPrevious", False)
    if not isinstance(parallel, bool):
        raise ValueError("workflow_parallel_steps_invalid")
    if "executionMode" in value and value["executionMode"] not in ("parallel", "review"):
        raise ValueError("workflow_parallel_steps_invalid")
    check = check_definition(value.get(CHECK_FIELD))
    if CHECK_FIELD in value and check is None:
        raise ValueError("workflow_verification_invalid")
    return {
        "id": step_id, "name": _text(value.get("name"), "name", 200),
        "agentId": agent_id, "instructions": _text(value.get("instructions"), "instructions", 8000),
        # Preserve explicit expected outputs when provided.
        **({"expectedOutputs": _texts(value["expectedOutputs"], "expectedOutputs")}
           if "expectedOutputs" in value else {}),
        "acceptanceCriteria": _texts(value.get("acceptanceCriteria"), "acceptanceCriteria", optional=True),
        **({"kind": value["kind"]} if "kind" in value else {}),
        **({"parallelWithPrevious": True} if parallel else {}),
        **({"executionMode": value["executionMode"]} if "executionMode" in value else {}),
        "requiresApproval": approval,
        **{k: value[k] for k in STEP_LIMITS if k in value},
        **({CHECK_FIELD: check} if check else {}),
    }


def _text(value: Any, field: str, limit: int) -> str:
    if not isinstance(value, str) or not value.strip() or len(value.strip()) > limit:
        raise ValueError(f"{field} must be nonempty text of at most {limit} characters.")
    return value.strip()


def _texts(value: Any, field: str, *, optional: bool = False) -> list[str]:
    if optional and value is None:
        return []
    if not isinstance(value, list) or len(value) > 32 or (not optional and not value):
        limit = "at most 32" if optional else "1 to 32"
        raise ValueError(f"{field} must contain {limit} items.")
    return [_text(item, field, 2000) for item in value]
