"""Live Project admission for an independent Workflow and optional Team."""
from typing import Any

from ..agents.location import agent_placed_on_computer
from ..core.computer_identity import computer_id
from ..core.workflows import project_workflow_snapshot, workflow_preview
from ..teams.snapshots import TeamValidationError


def validate_project_workflow(ctx: Any, definition: dict[str, Any], team: dict[str, Any] | None = None,
                              *, require_enabled: bool = True, project_id: str | None = None) -> dict[str, Any]:
    if definition.get('computerId') and not definition.get('projectId') and not definition.get('ownerTeamId'):
        raise TeamValidationError('workflow_project_scope_required')
    if definition.get('ownerTeamId') and (not team or team['id'] != definition['ownerTeamId']):
        raise TeamValidationError('workflow_team_required')
    project = ctx.project_store.get_project(definition.get('projectId') or project_id) if definition.get('projectId') or project_id else None
    if not project or project.get('archivedAt') or not project.get('enabled', True):
        raise TeamValidationError('team_workflow_project_disabled')
    if project.get('ownerUserId') != definition['ownerUserId']:
        raise TeamValidationError('workflow_project_owner_required')
    if team and (team.get('ownerUserId') != definition['ownerUserId'] or team.get('computerId') != project['computerId']):
        raise TeamValidationError('workflow_team_unavailable')
    enabled = {member['agentId'] for member in project.get('members', []) if member.get('enabled', True)}
    node_ids = {node['id'] for node in ctx.registry.monitor_nodes() if computer_id(node) == project['computerId']}
    for step in definition['workflowSteps']:
        if step['agentId'] == project.get('botAgentId'):
            raise TeamValidationError('project_bot_cannot_take_tasks')
        agent = ctx.agent_store.get_agent(step['agentId'])
        if step['agentId'] not in enabled:
            raise TeamValidationError('team_workflow_project_not_member')
        if not agent or agent.get('deletedAt') or not agent.get('enabled', True) or agent.get('supervisorUserId') != definition['ownerUserId']:
            raise TeamValidationError('team_workflow_agent_disabled')
        if not agent_placed_on_computer(step['agentId'], project['computerId'], node_ids=node_ids, placement_store=ctx.agent_placement_store):
            raise TeamValidationError('team_workflow_agent_unplaced')
    snapshot = project_workflow_snapshot(definition if require_enabled else {**definition, 'enabled': True}, project, team)
    return snapshot


def eligible_proposal_workflow(ctx: Any, project: dict[str, Any], definition: dict[str, Any]) -> bool:
    if (not definition or definition.get("projectId") != project["id"]
            or definition.get("ownerUserId") != project["ownerUserId"]
            or definition.get("ownerTeamId") or definition.get("kind") == "predefined"
            or not definition.get("enabled", True)):
        return False
    try:
        validate_project_workflow(ctx, definition)
    except ValueError:
        return False
    return True


def proposal_workflows(ctx: Any, project: dict[str, Any], available: set[str], *, brief: bool = False) -> dict[str, Any]:
    """Reuse the placed roster for previews. Staging and Apply run full admission checks."""
    definitions = ctx.workflow_store.list_workflows(project["ownerUserId"], project_id=project["id"])
    candidates: list[dict[str, Any]] = []
    # Bound the MCP overview below its response limit even for long, multilingual step text.
    remaining = 120
    for definition in definitions:
        if definition.get("ownerTeamId") or definition.get("kind") == "predefined":
            continue
        steps = definition["workflowSteps"]
        if brief and len(steps) > remaining:
            return {"workflows": candidates, "workflowsTruncated": True}
        remaining -= len(steps)
        preview = workflow_preview(definition)
        preview["available"] = bool(definition.get("enabled", True) and project.get("enabled", True)
                                    and not project.get("archivedAt") and all(s["agentId"] in available for s in steps))
        if brief:
            for step, source in zip(preview["workflowSteps"], steps, strict=True):
                step["instructions"] = source["instructions"][:240]
                step["acceptanceCriteria"] = [value[:160] for value in source.get("acceptanceCriteria", [])[:3]]
        candidates.append(preview)
    return {"workflows": candidates, "workflowsTruncated": False}
