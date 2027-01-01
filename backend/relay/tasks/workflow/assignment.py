"""Resolve a saved or task-local Workflow under the same live admission rules."""
from typing import Any

from ...computer.workflows import validate_standalone_workflow
from ...core.workflow_selection import WORKFLOW_RETIRED
from ...core.workflows import project_workflow_definition
from ...projects.workflow import validate_project_workflow
from ..requests import TaskRequestError


def temporary_assignment(
    body: dict[str, Any], owner: str, title: str, project: dict[str, Any] | None, identity: str | None,
) -> dict[str, Any]:
    if any(body.get(key) for key in ("assignedAgentId", "assignedTeamId", "assignedWorkflowId", "collaborationStyle")):
        raise TaskRequestError(409, "workflow_assignment_conflict")
    steps = body["temporaryWorkflowSteps"]
    allowed = {"id", "name", "agentId", "instructions", "requiresApproval", "acceptanceCriteria", "executionMode"}
    if (not isinstance(steps, list) or not 1 <= len(steps) <= 64
            or any(not isinstance(step, dict) or step.keys() - allowed
                   or ("executionMode" in step and step["executionMode"] != "review") for step in steps)):
        raise TaskRequestError(400, "workflow_fields_invalid")
    try:
        definition = project_workflow_definition(owner, {
            "name": title[:200], "workflowSteps": steps,
            "projectId": project["id"] if project else None, "computerId": identity,
        })
    except ValueError as error:
        raise TaskRequestError(400, str(error)) from error
    definition["id"] = "temporary:" + definition["id"]
    return {**body, "assignedWorkflowId": definition["id"], "temporaryWorkflow": definition}


def validate_custom_assignment(
    ctx: Any, task: dict[str, Any], workflow_id: str, team: dict[str, Any] | None, *, new_selection: bool,
) -> dict[str, Any]:
    team_id = task.get("assignedTeamId")
    if workflow_id.startswith("temporary:"):
        definition = task.get("temporaryWorkflow")
        if not definition or definition["id"] != workflow_id:
            raise ValueError("workflow_not_found")
        if (team_id or task.get("isRoutine") or definition.get("computerId") != task.get("computerId")):
            raise ValueError("workflow_assignment_conflict")
    else:
        definition = ctx.workflow_store.get_workflow(workflow_id)
    if not definition:
        raise ValueError('workflow_not_found')
    if definition['ownerUserId'] != task.get('ownerUserId'):
        raise TaskRequestError(403, 'workflow_owner_required')
    if new_selection and definition.get('kind') == 'predefined':
        raise ValueError(WORKFLOW_RETIRED)
    if definition.get('computerId'):
        if task.get('projectId') or team_id or task.get('assignedAgentId'):
            raise ValueError('workflow_assignment_conflict')
        if task.get('computerId') and task['computerId'] != definition['computerId']:
            raise ValueError('workflow_computer_mismatch')
        binding = task.get('workspaceBinding') or {}
        if binding.get('computerId') and binding['computerId'] != definition['computerId']:
            raise ValueError('workflow_computer_mismatch')
        return validate_standalone_workflow(ctx, definition)
    if definition.get('projectId') != task.get('projectId'):
        # A Project Task or Automation may name only a Workflow owned by
        # its own Project, so a team-owned or foreign definition never
        # reaches the project runtime.
        raise ValueError('team_workflow_project_mismatch')
    if definition.get('ownerTeamId'):
        raise ValueError('project_workflow_owner_mismatch')
    if task.get('assignedAgentId'):
        raise ValueError('workflow_agent_conflict')
    return validate_project_workflow(ctx, definition, team, project_id=task.get('projectId'))
