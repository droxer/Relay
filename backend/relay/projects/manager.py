"""Project Bot assignment and ordinary Project conversations.

Private bots belong to one Project. The manager endpoint also supports
legacy links to account Agents.
"""
from __future__ import annotations

from typing import Any
from ..core.computer_identity import computer_id
from ..core.node_readiness import is_live_node, ready_runtimes
from ..core.project_roles import manager_roster, project_member_ids
from ..persistence.events import relay_event
from ..agents.routing import AgentRoutingError, resolve_agent_assignments
from ..agents.location import agent_placed_on_computer
from .runtime import project_work_error
from .workflow import proposal_workflows

PROJECT_MEMBER_MAX_COUNT = 32


def referenced_task_ids(operation: str, result: dict[str, Any], arguments: dict[str, Any]) -> list[str]:
    """Only explicit Task operations count. Overview includes unrelated recent Tasks."""
    if operation == "tasks":
        return [task["id"] for task in result["tasks"]]
    if operation in {"task", "create_task", "update_task", "start_task", "stop_task"}:
        return [result["task"]["id"]]
    if operation in {"review", "request_progress"}:
        return [arguments["taskId"]]
    return []


def record_task_references(ctx: Any, command: dict[str, Any], task_ids: list[str]) -> None:
    thread_id = command["sessionId"]
    ctx.session_store.append_event(thread_id, relay_event("agent.tasks_referenced", thread_id, {
        "runId": command["runId"], "agent": command["agent"], "taskIds": task_ids,
    }), hydrate_events=False)


class ManagerError(ValueError):
    def __init__(self, code: str, status: int = 409):
        self.code, self.status = code, status
        super().__init__(code)


def manager_candidates(ctx: Any, project: dict[str, Any]) -> list[dict[str, Any]]:
    disabled = {m["agentId"] for m in project.get("members", []) if not m.get("enabled", True)}
    node_ids = {n["id"] for n in ctx.registry.monitor_nodes() if computer_id(n) == project["computerId"]}
    return sorted([
        agent for agent in ctx.agent_store.list_agents(supervisor_user_id=project["ownerUserId"])
        if not agent.get("deletedAt") and agent.get("enabled", True)
        and agent["id"] not in disabled
        and agent_placed_on_computer(agent["id"], project["computerId"], node_ids=node_ids, placement_store=ctx.agent_placement_store)
    ], key=lambda agent: (agent.get("createdAt", ""), agent["id"]))


def manager_role_patch(ctx: Any, project: dict[str, Any], agent_id: str | None) -> dict[str, Any]:
    """The roster update that hands the role to ``agent_id``; roles stay put."""
    defaults = {a["id"]: a.get("defaultRole") or "planner" for a in ctx.agent_store.list_agents(supervisor_user_id=project["ownerUserId"])}
    members = manager_roster(project.get("members", []), agent_id, defaults)
    if len(members) > PROJECT_MEMBER_MAX_COUNT:
        raise ManagerError("project_members_too_many", 400)
    return {"members": members, "botAgentId": agent_id}


def initial_manager_id(ctx: Any, project: dict[str, Any], requested: Any = None) -> str | None:
    """Only the owner's explicit choice can grant management access."""
    if requested is not None:
        ids = [agent["id"] for agent in manager_candidates(ctx, project)]
        if not isinstance(requested, str) or requested not in ids:
            raise ManagerError("manager_agent_ineligible", 400)
        return requested
    return None


def _manager_reason(
    ctx: Any,
    project: dict[str, Any],
    agent: dict[str, Any] | None,
    nodes: list[dict[str, Any]],
    tools: bool,
) -> str | None:
    if reason := project_work_error(project):
        return reason
    if not project.get("managerAgentId"):
        return "manager_unconfigured"
    if not agent:
        return "manager_agent_unavailable"
    if not nodes:
        return "project_computer_offline"
    if not tools:
        return "project_manager_update_required"
    try:
        resolve_agent_assignments(
            [{"agentId": project["managerAgentId"], "mode": "action"}],
            user_id=project["ownerUserId"],
            is_admin=False,
            agent_store=ctx.agent_store,
            placement_store=ctx.agent_placement_store,
            daemon_nodes=ctx.registry.monitor_nodes(),
            session_store=ctx.session_store, project=project,
        )
    except AgentRoutingError as error:
        return "manager_computer_busy" if error.code == "capacity_exhausted" else "manager_runtime_unavailable"
    return None


def visible_manager_proposals(ctx: Any, project_id: str, *, thread_id: str | None = None) -> list[dict[str, Any]]:
    return [
        {key: value for key, value in proposal.items() if key not in ("result", "applicationInput")}
        for proposal in ctx.project_store.manager_proposals(project_id, thread_id=thread_id)
    ]


def with_bot_availability(project: dict[str, Any], nodes: list[dict[str, Any]]) -> dict[str, Any]:
    """Project the current runtime status without persisting it on the private Agent."""
    bot = project.get("botAgent")
    if not bot:
        return project
    live = [n for n in nodes if is_live_node(n) and computer_id(n) == project["computerId"]]
    ready = bot["executorKind"] in ready_runtimes(live)
    return {**project, "botAgent": {**bot, "placements": [], "availability": "ready" if ready else "offline"}}


def manager_view(ctx: Any, project: dict[str, Any]) -> dict[str, Any]:
    """What the owner sees about the role. Reads only; never writes."""
    historical_ids: set[str] = set()
    thread_id = project.get("managerThreadId")
    if thread_id:
        try:
            header = ctx.session_store.get_session_header(thread_id)
            historical_ids = {run["logicalAgentId"] for run in header.get("agentRuns", []) if run.get("logicalAgentId")}
        except KeyError:
            thread_id = None
    placed = manager_candidates(ctx, project)
    candidates = [project["botAgent"]] if project.get("botAgent") else placed
    workers = project_member_ids(project) - {project.get("botAgentId")}
    available = {agent["id"] for agent in placed} & workers
    names = {a["id"]: a["displayName"] for a in candidates}
    for agent_id in historical_ids - names.keys():
        previous = ctx.agent_store.get_agent(agent_id)
        if previous and previous.get("supervisorUserId") == project["ownerUserId"]:
            names[agent_id] = previous["displayName"]
    agent = next((a for a in candidates if a["id"] == project.get("managerAgentId")), None)
    nodes = [n for n in ctx.registry.monitor_nodes() if n.get("online") and computer_id(n) == project["computerId"]]
    tools = any("project-manager-mcp" in (n.get("capabilities") or []) for n in nodes)
    return {"project": {**with_bot_availability(project, nodes), "managerThreadId": thread_id}, "manager": {
        "agentId": project.get("managerAgentId"), "threadId": thread_id,
        "agentName": (agent or {}).get("displayName"), "agentNames": names, "toolsAvailable": tools,
        "reason": _manager_reason(ctx, project, agent, nodes, tools),
        "candidates": [{"id": a["id"], "displayName": a["displayName"]} for a in candidates],
    }, "proposals": visible_manager_proposals(ctx, project["id"]),
        **proposal_workflows(ctx, project, available),
        "proposalAgents": [{"id": agent["id"], "displayName": agent["displayName"]}
                           for agent in placed if agent["id"] in available],
        "teams": [{"id": team["id"], "displayName": team.get("name") or team.get("displayName") or team["id"]}
                  for team in ctx.team_store.list_teams(project["ownerUserId"])
                  if team.get("projectId", project["id"]) == project["id"] and team.get("computerId") == project["computerId"] and team.get("enabled", True)]}


def create_manager_conversation(ctx: Any, project_id: str, *, channel: str | None = None) -> dict[str, str]:
    """Start a Project Conversation addressed to the bot by default."""
    with ctx.project_store.manager_transaction(project_id) as project:
        if code := project_work_error(project):
            raise ManagerError(code)
        agent_id = project.get("managerAgentId")
        if not agent_id:
            raise ManagerError("manager_unconfigured")
        session = ctx.session_store.create_session({
            "workspacePath": "", "workspaceLayout": "project", "workspaceSubpath": project["workspaceSubpath"],
            "ownerUserId": project["ownerUserId"], "computerId": project["computerId"], "projectId": project["id"],
            "projectLeadDiscussion": True,
            **({"chatProvider": channel} if channel else {}),
            "privateBotDiscussion": bool(project.get("botAgent")),
            "title": f"{project['name']} · {project.get('botName') or 'Project Bot'}", "taskGoal": "", "participants": ["human"],
        })
        ctx.session_store.append_event(session["id"], relay_event("thread.participants_joined", session["id"], {
            "agentIds": [agent_id], "actorUserId": project["ownerUserId"],
        }))
        return {"threadId": session["id"], "agentId": agent_id}
