"""Compile and validate frozen assignments for a Custom Workflow Run."""
from __future__ import annotations

from copy import deepcopy
from typing import Any

from ...core.team_workflows import REVIEW_VERDICT, STEP_LIMITS, normalize_workflow_steps, workflow_fields, workflow_step_stages
from .attempts import (
    validate_workflow_attempt, validate_workflow_run_id, workflow_assignment_id, workflow_work_item_id,
)

# Copy only routing/Agent data. A legacy roster may contain lead planning,
# synthesis, optional participation or repair authority; none applies here.
_ROUTING_FIELDS = (
    "agentId", "agent", "executorKind", "agentDisplayName", "agentVersion",
    "agentInstructions", "agentModel", "agentReasoningEffort", "placementId", "daemonNodeId", "role",
)


def _step_dependencies(
    steps: list[dict[str, Any]], work_item_ids: dict[str, str], *, legacy_parallel: bool,
) -> list[tuple[str | None, list[str]]]:
    """Return each step's parallel stage ID and predecessor work item IDs in saved order."""
    if legacy_parallel:
        # Frozen runs used two independent steps, then synthesis, then review.
        first, second, synthesis, _ = work_item_ids.values()
        return [(None, []), (None, []), (None, [first, second]), (None, [synthesis])]

    if not any(step.get("executionMode") for step in steps):
        ordered_ids = list(work_item_ids.values())
        return [(None, ordered_ids[:index]) for index in range(len(steps))]

    dependencies: list[tuple[str | None, list[str]]] = []
    previous_stage_work_ids: list[str] = []
    for stage in workflow_step_stages(steps):
        stage_id = stage[0]["id"] if len(stage) > 1 else None
        dependencies.extend((stage_id, previous_stage_work_ids) for _ in stage)
        previous_stage_work_ids = [work_item_ids[step["id"]] for step in stage]
    return dependencies


def compile_workflow(
    team: dict[str, Any], roster: list[dict[str, Any]], *, run_id: str, new_run: bool = False,
) -> list[dict[str, Any]]:
    """Compile saved order verbatim, without a lead plan or extra final turn.

    ``roster`` contains one resolved record per Logical Agent, not one per
    occurrence in the workflow. Missing or ambiguous records fail closed.
    The detached snapshot is suitable for persistence, but this function does
    not persist it or authorize execution.
    """
    run_id = validate_workflow_run_id(run_id)
    fields: dict[str, Any]
    if team.get("workflowRecordVersion") == 1 and not team.get("projectId") and team.get("computerId"):
        fields = {"projectId": None, "workflowSteps": normalize_workflow_steps(
            team.get("workflowSteps"), team.get("memberAgentIds") or [],
        )}
    else:
        fields = workflow_fields(team)
    if not fields:
        raise ValueError("workflow_definition_required")
    members: dict[str, dict[str, Any]] = {}
    for member in roster:
        agent_id = member.get("agentId")
        if not isinstance(agent_id, str) or not agent_id or agent_id in members:
            raise ValueError("workflow_roster_ambiguous")
        members[agent_id] = member
    snapshot = deepcopy({**team, **fields})
    steps: list[dict[str, Any]] = fields["workflowSteps"]
    legacy_parallel = len(steps) == 4 and steps[1].get("parallelWithPrevious") is True
    work_item_ids = {step["id"]: workflow_work_item_id(run_id, step["id"]) for step in steps}
    dependencies = _step_dependencies(steps, work_item_ids, legacy_parallel=legacy_parallel)

    compiled: list[dict[str, Any]] = []
    for index, (step, (stage_id, predecessor_ids)) in enumerate(zip(steps, dependencies, strict=True)):
        step_id = step["id"]
        resolved_member = members.get(step["agentId"])
        if resolved_member is None:
            raise ValueError("workflow_roster_assignee_missing")
        role = resolved_member.get("agentDefaultRole") or resolved_member.get("role")
        level = resolved_member.get("roleLevel")
        review = step.get("executionMode") == "review"
        legacy_review = legacy_parallel and index == 3
        read_only = stage_id is not None or review or (legacy_parallel and index != 2)
        expected_outputs = list(step.get("expectedOutputs", []))
        if (review or legacy_review) and REVIEW_VERDICT not in expected_outputs:
            expected_outputs.append(REVIEW_VERDICT)
        limits = {key: step[key] for key in STEP_LIMITS if key in step}
        if new_run and not step.get("verificationCheck"):
            limits.setdefault("maxContinuations", 5)
        compiled.append({
            **deepcopy({key: resolved_member[key] for key in _ROUTING_FIELDS if key in resolved_member}),
            **({"role": role} if snapshot.get("projectId") and role else {}),
            **({"roleLevel": level} if snapshot.get("projectId") and level else {}),
            "workflowRunId": run_id,
            "workflowStepId": step_id,
            "workflowAttempt": 1,
            "assignmentId": workflow_assignment_id(run_id, step_id, 1),
            "workItemId": work_item_ids[step_id],
            "workOwnerAgentId": step["agentId"],
            "workKind": "workflow_step",
            "workObjective": step["instructions"],
            "brief": step["instructions"],
            "mode": "action",
            "required": True,
            "coordinator": False,
            "synthesizer": False,
            "delegationAuthority": "conductor",
            "awaitApproval": step["requiresApproval"],
            **({"requiresStepDecision": True} if new_run else {}),
            **limits,
            "acceptanceCriteria": list(step["acceptanceCriteria"]),
            "expectedOutputs": expected_outputs,
            **({"verificationCheck": deepcopy(step["verificationCheck"])} if step.get("verificationCheck") else {}),
            "dependsOnWorkItemIds": list(predecessor_ids),
            **({"workflowReadOnly": True} if read_only else {}),
            **({"workflowStageId": stage_id} if stage_id else {}),
            **({"workflowReview": True} if review else {}),
            "teamSnapshot": deepcopy(snapshot),
            **({"workflowSnapshot": deepcopy(snapshot)} if snapshot.get("workflowRecordVersion") == 1 else {}),
        })
    return compiled


def workflow_work_graph(
    assignments: list[dict[str, Any]], *, team_snapshot: dict[str, Any],
) -> list[dict[str, Any]]:
    """Validate the full frozen sequence at the manifest compilation boundary.

    Legacy graph compilation derives work identities and objectives from roles.
    Workflow assignments already carry those contracts, including retry attempt
    identities. Reconstruct from the snapshot to reject mixed runs, reordered
    steps or changed gates rather than silently accepting or rewriting them.
    Routing fields still require live dispatch admission; this is pure validation.
    """
    if not assignments:
        raise ValueError("workflow_assignments_required")
    run_id = validate_workflow_run_id(assignments[0].get("workflowRunId"))
    roster = {item.get("agentId"): item for item in assignments}
    # The decision contract belongs to the frozen assignments, not the saved Team.
    expected = compile_workflow(
        team_snapshot, list(roster.values()), run_id=run_id,
        new_run=assignments[0].get("requiresStepDecision") is True,
    )
    if len(expected) != len(assignments):
        raise ValueError("workflow_assignments_invalid")
    for actual, contract in zip(assignments, expected, strict=True):
        # Validate attempt identity, without interpreting it as authorization to
        # retry. The ledger records the decision that authorizes the attempt.
        validate_workflow_attempt(actual)
        if (actual.keys() - contract.keys()).intersection({
            "workflowStageId", "workflowReview", "workflowReadOnly", "requiresStepDecision", *STEP_LIMITS,
        }):
            raise ValueError("workflow_assignment_contract_mismatch")
        for key, value in contract.items():
            if key in ("assignmentId", "workflowAttempt"):
                continue
            if type(actual.get(key)) is not type(value) or actual.get(key) != value:
                raise ValueError("workflow_assignment_contract_mismatch")
    return deepcopy(assignments)
