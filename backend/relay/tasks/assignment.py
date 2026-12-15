"""Who a task may be assigned to, judged for the person asking.

Every refusal is a ``TaskRequestError`` carrying the status and detail the
task routes have always answered with.
"""
from __future__ import annotations

from typing import Any

from ..automations.model import EVENT_KINDS
from ..core.team_workflows import is_workflow_team
from ..projects.workflow import validate_project_workflow
from ..computer.workflows import validate_standalone_workflow
from ..core.workflow_selection import WORKFLOW_RETIRED, predefined_style, require_selectable_workflow, selected_workflow_id
from ..core.computer_identity import computer_id
from ..projects.runtime import (
    project_task_assignment_error, project_computer_assignment_error, project_workflow_members,
)
from ..projects.access import ProjectAccessError, project_for_owner
from ..security.actor import Actor
from .requests import TaskRequestError

FILTER_SCOPE_KEYS = ("projectId", "assignedAgentId", "assignedTeamId")


def validate_task_owner_assignment(owner_user_id: str | None, assignee_user_id: str | None) -> None:
    """Private work cannot create an execution Thread for another User."""
    if not owner_user_id or (assignee_user_id and assignee_user_id != owner_user_id):
        raise TaskRequestError(403, "task_assignment_owner_required")


def logical_agent_for_assignment(
    ctx: Any,
    actor: Actor,
    agent_id: str | None,
    *,
    expected_user_id: str | None = None,
) -> dict[str, Any] | None:
    if not agent_id:
        return None
    agent = ctx.agent_store.get_agent(agent_id)
    if not agent or agent.get("deletedAt"):
        raise TaskRequestError(404, "Logical agent not found.")
    if not agent.get("enabled", True):
        raise TaskRequestError(409, "agent_disabled")
    allowed_user_id = expected_user_id or actor["userId"]
    if agent.get("supervisorUserId") != allowed_user_id:
        raise TaskRequestError(403, "Logical agent is not available to the task assignee.")
    if not actor["isAdmin"] and agent.get("supervisorUserId") != actor["userId"]:
        raise TaskRequestError(403, "Logical agent access denied.")
    return agent


def team_for_assignment(
    ctx: Any,
    actor: Actor,
    team_id: str | None,
    *,
    expected_user_id: str,
    require_actor_access: bool = True,
    project_id: str | None = None,
) -> dict[str, Any] | None:
    if not team_id:
        return None
    team = ctx.team_store.get_team(team_id)
    if not team or team.get("deletedAt"):
        raise TaskRequestError(404, "Team not found.")
    if not team.get("enabled", True):
        # Mirrors `team_agents`: an emptied team needs restaffing, not enabling.
        raise TaskRequestError(
            409, "team_disabled" if team.get("memberAgentIds") else "team_invalid"
        )
    if team.get("ownerUserId") != expected_user_id:
        raise TaskRequestError(403, "Team is not available to the task assignee.")
    if (
        require_actor_access
        and not actor["isAdmin"]
        and team.get("ownerUserId") != actor["userId"]
    ):
        raise TaskRequestError(403, "Team access denied.")
    if is_workflow_team(team) and team.get("projectId") != project_id:
        raise TaskRequestError(409, "team_workflow_project_mismatch")
    return team


def validate_standalone_assignment(
    ctx: Any,
    *,
    assigned_agent_id: str | None,
    assigned_team_id: str | None,
) -> None:
    """Ordinary Agents and Teams remain eligible regardless of Project membership.

    Legacy Project Workflow Teams are not ordinary Teams and must be replaced
    with an Agent or Team for standalone Tasks and Automations.
    """
    if not assigned_team_id:
        return
    team_store = getattr(ctx, "team_store", None)
    team = team_store.get_team(assigned_team_id) if team_store else None
    if team and is_workflow_team(team):
        raise TaskRequestError(409, "standalone_team_workflow")


def validate_project_task_assignment(
    ctx: Any,
    task: dict[str, Any],
    *,
    assigned_agent_id: str | None,
    assigned_team_id: str | None,
) -> None:
    project_id = task.get("projectId")
    if not project_id:
        validate_standalone_assignment(
            ctx, assigned_agent_id=assigned_agent_id, assigned_team_id=assigned_team_id,
        )
        if identity := task.get("computerId"):
            validate_computer_assignment(ctx, identity, assigned_agent_id, assigned_team_id)
        return
    project = ctx.project_store.get_project(project_id)
    if not project:
        raise TaskRequestError(404, "Project not found.")
    validate_project_assignment(
        ctx,
        project,
        assigned_agent_id=assigned_agent_id,
        assigned_team_id=assigned_team_id,
        workflow_id=(
            task.get("assignedWorkflowId")
            if not assigned_agent_id and assigned_team_id == task.get("assignedTeamId")
            else None
        ),
    )


def validate_project_assignment(
    ctx: Any,
    project: dict[str, Any],
    *,
    assigned_agent_id: str | None,
    assigned_team_id: str | None,
    workflow_id: str | None = None,
    allow_team: bool = False,
) -> None:
    """A project task runs an enabled roster Agent or a Project-owned Workflow.

    A Team is never a Task/Automation assignment: Team conversations, direct
    Workflow Runs, and Team-owned Workflows are separate contracts. ``allow_team``
    is true only for the event-trigger observation filter, whose Team
    observation is not Task/Automation assignment.
    """
    team = ctx.team_store.get_team(assigned_team_id) if assigned_team_id else None
    if assigned_team_id and (not team or team.get("deletedAt")):
        raise TaskRequestError(404, "Team not found.")
    if assigned_team_id and not allow_team:
        raise TaskRequestError(400, "project_team_assignment_forbidden")
    if workflow_id or (team and predefined_style(selected_workflow_id(team, {'projectId': project['id']})) is None):
        team = validate_task_workflow(ctx, {"assignedTeamId": assigned_team_id,
                                           "assignedAgentId": assigned_agent_id,
                                           "assignedWorkflowId": workflow_id,
                                           "projectId": project["id"], "ownerUserId": project["ownerUserId"]})
    if code := project_computer_assignment_error(
        project, agent_id=assigned_agent_id, team=team,
        placement_store=ctx.agent_placement_store,
    ):
        raise TaskRequestError(400, code)
    if code := project_task_assignment_error(
        project, agent_id=assigned_agent_id, team=team, observation=allow_team,
    ):
        raise TaskRequestError(400, code)


def owned_project(
    ctx: Any, project_id: str | None, owner_user_id: str
) -> dict[str, Any] | None:
    """An enabled project of `owner_user_id`, refused like the project routes refuse it."""
    try:
        return project_for_owner(ctx.project_store, project_id, owner_user_id, require_enabled=True)
    except ProjectAccessError as error:
        raise TaskRequestError(error.status, error.detail) from error


def validate_trigger_scope(
    ctx: Any, triggers: list[dict[str, Any]] | None, *, owner: str | None,
) -> None:
    """Filters may observe only work their owner is allowed to assign."""
    for index, trigger in enumerate(triggers or []):
        if trigger.get("kind") in EVENT_KINDS:
            _validate_filter_scope(
                ctx, trigger.get("filters") or {}, f"routineTriggers[{index}]", owner=owner
            )


def _validate_filter_scope(
    ctx: Any, filters: dict[str, Any], at: str, *, owner: str | None,
) -> None:
    if not any(key in filters for key in FILTER_SCOPE_KEYS):
        return
    if not owner:
        # No owner means no assignment scope to check the filter against.
        raise TaskRequestError(
            400, "Only an automation with an owner can filter by project, agent, or team."
        )
    _ensure_filter_targets_exist(ctx, filters, at)
    owner_actor: Actor = {"userId": owner, "isAdmin": False}
    logical_agent_for_assignment(
        ctx, owner_actor, filters.get("assignedAgentId"), expected_user_id=owner
    )
    team_for_assignment(ctx, owner_actor, filters.get("assignedTeamId"), expected_user_id=owner,
                        project_id=filters.get("projectId"))
    project = owned_project(ctx, filters.get("projectId"), owner)
    if project:
        validate_project_assignment(
            ctx,
            project,
            assigned_agent_id=filters.get("assignedAgentId"),
            assigned_team_id=filters.get("assignedTeamId"),
            allow_team=True,
        )


def _ensure_filter_targets_exist(ctx: Any, filters: dict[str, Any], at: str) -> None:
    lookups = (
        ("projectId", ctx.project_store.get_project),
        ("assignedAgentId", ctx.agent_store.get_agent),
        ("assignedTeamId", ctx.team_store.get_team),
    )
    for key, lookup in lookups:
        if key not in filters:
            continue
        try:
            found = lookup(filters[key])
        except KeyError:
            found = None
        if not found:
            raise TaskRequestError(400, f"{at} filters.{key} does not exist.")


def validate_task_computer(ctx: Any, identity: str, owner: str) -> None:
    """A work scope may name only a Computer assigned to this owner."""
    if not any(
        computer_id(node) == identity and node.get("userId") == owner
        and not node.get("retiredAt")
        for node in ctx.registry.monitor_nodes()
    ):
        raise TaskRequestError(403, "task_computer_forbidden")


def validate_computer_assignment(
    ctx: Any, identity: str, agent_id: str | None, team_id: str | None,
) -> None:
    team = ctx.team_store.get_team(team_id) if team_id else None
    members = [agent_id] if agent_id else (team or {}).get("memberAgentIds", [])
    for member in members:
        if not any(
            placement.get("desiredState") != "removed"
            and placement.get("computerId") == identity
            for placement in ctx.agent_placement_store.list_placements(agent_id=member)
        ):
            raise TaskRequestError(400, "task_assignment_off_computer")


def validate_task_workflow(
    ctx: Any, task: dict[str, Any], *, new_selection: bool = False,
) -> dict[str, Any] | None:
    team_id = task.get('assignedTeamId')
    if not team_id and task.get('assignedWorkflowId') is None:
        return None
    team = ctx.team_store.get_team(team_id) if team_id else None
    if team_id and (not team or team.get('deletedAt') or not team.get('enabled', True)):
        raise TaskRequestError(409, 'workflow_team_required')
    if team and team.get('ownerUserId') != task.get('ownerUserId'):
        raise TaskRequestError(403, 'workflow_owner_required')
    try:
        workflow_id = selected_workflow_id(team, task)
        if new_selection:
            require_selectable_workflow(workflow_id)
        style = predefined_style(workflow_id)
        if style is not None:
            if new_selection and (task.get('assignedWorkflowId') or task.get('collaborationStyle')):
                raise ValueError(WORKFLOW_RETIRED)
            if team:
                if task.get('projectId'):
                    raise TaskRequestError(400, 'project_team_assignment_forbidden')
                return team
            project_id = task.get('projectId')
            if not project_id:
                raise ValueError('workflow_team_required')
            if task.get('assignedAgentId'):
                raise ValueError('workflow_agent_conflict')
            project = owned_project(ctx, project_id, task.get('ownerUserId') or '')
            assert project is not None
            project_workflow_members(
                project, style=style, agent_store=ctx.agent_store,
                placement_store=ctx.agent_placement_store,
                daemon_nodes=ctx.registry.monitor_nodes(),
            )
            return None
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
    except ValueError as error:
        raise TaskRequestError(409, str(error)) from error
