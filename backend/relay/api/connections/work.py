"""Validate work access while the task, assignment and grants can still roll back."""

from typing import Any

from ...automations.model import connection_grant
from ...core.computer_identity import computer_id
from ...core.connections import ConnectionError
from ...core.daemon_capabilities import connection_runtime_error
from ...persistence.connection.polls import configure_poll
from ..deps import AppContext


def validate_work(ctx: AppContext, task: dict[str, Any], owner: str, *, revoking: bool = False, configure: bool = True) -> None:
    routine = task.get("isRoutine")
    trigger = next((t for t in task.get("routineTriggers") or [] if t["kind"] == "connection"), None)
    if not ctx.connections:
        if trigger:
            raise ConnectionError("connections_not_configured", 503)
        return
    kind = "automation" if routine else "task"
    grants = ctx.connections.grants(owner, kind, task["id"])
    if configure and trigger and routine:
        grant = connection_grant(task, grants)
        if not grant:
            if revoking:
                configure_poll(ctx.connections.store.engine, owner, task["id"], None, None)
                if task.get("routineState") == "active":
                    ctx.task_store.update_task(task["id"], {"routineState": "paused_by_relay",
                        "routinePauseReason": "connection_unavailable", "routineNextRunAt": None})
                return
            raise ConnectionError("connection_trigger_grant_required")
        configure_poll(ctx.connections.store.engine, owner, task["id"], grant["id"], trigger)
    elif configure and routine and grants:
        configure_poll(ctx.connections.store.engine, owner, task["id"], None, None)
    if not grants or revoking:
        return
    project = ctx.project_store.get_project(task["projectId"]) if task.get("projectId") else None
    team = ctx.team_store.get_team(task["assignedTeamId"]) if task.get("assignedTeamId") else None
    workflow_id = task.get("assignedWorkflowId")
    workflow = task.get("temporaryWorkflow")
    if not workflow and workflow_id and not workflow_id.startswith("preset:"):
        workflow = ctx.workflow_store.get_workflow(workflow_id)
    identity = next((r.get("computerId") for r in (project, task, team, workflow) if r and r.get("computerId")), None)
    members = [task["assignedAgentId"]] if task.get("assignedAgentId") else (team or {}).get("memberAgentIds", [])
    if workflow:
        members = [s.get("agentId") for s in workflow.get("workflowSteps", []) if s.get("agentId")] or members
    agents = [a for member in members if (a := ctx.agent_store.get_agent(member))]
    if not identity and agents:
        identity = agents[0].get("computerId")
    if not identity:
        return
    nodes = [n for n in ctx.registry.monitor_nodes_for_user(owner) if computer_id(n) == identity and n.get("lastSeenAt")]
    if not nodes:
        return
    for runtime in [agent.get("executorKind") for agent in agents] or [task.get("assignedAgent")]:
        errors = [connection_runtime_error(node, runtime) for node in nodes]
        if all(errors):
            raise ConnectionError(errors[0] or "connection_client_update_required", 409)
