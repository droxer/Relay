"""Resolve eligible delegates within a thread's Computer and Project."""

from typing import Any

from ..core.agent_delegation import delegation_agent_ids
from ..core.daemon_capabilities import DAEMON_CAPABILITY_DIRECT_DELEGATION, has_capability
from ..core.project_roles import project_member_ids
from .routing import resolve_agent_assignments


def validate_delegation_targets(ctx: Any, agent: dict[str, Any], value: Any) -> list[str] | None:
    ids = delegation_agent_ids(value)
    if ids is None:
        return None
    for agent_id in ids:
        target = ctx.agent_store.get_agent(agent_id)
        if agent_id == agent["id"] or not target or target.get("deletedAt") or (
            target.get("supervisorUserId") != agent.get("supervisorUserId")
        ):
            raise ValueError("Delegation targets must be other agents you own.")
        if not agent.get("computerId") or target.get("computerId") != agent["computerId"]:
            raise ValueError("Delegation targets must be on the same Computer.")
    return ids


def delegation_candidates(
    ctx: Any, assignment: dict[str, Any], *, project: dict[str, Any] | None = None,
    require_delegation_capability: bool = True,
) -> list[dict[str, Any]]:
    agent = ctx.agent_store.get_agent(assignment.get("agentId")) or {}
    if not agent.get("supervisorUserId"):
        return []
    if project and agent.get("id") not in project_member_ids(project):
        return []
    nodes = ctx.registry.monitor_nodes()
    node = next((node for node in nodes if node["id"] == assignment["daemonNodeId"]), None)
    if require_delegation_capability and not has_capability(node, DAEMON_CAPABILITY_DIRECT_DELEGATION):
        return []
    candidates = []
    target_ids = agent.get("delegationAgentIds")
    if target_ids is None:
        target_ids = [
            target["id"] for target in ctx.agent_store.list_agents(supervisor_user_id=agent["supervisorUserId"])
            if target["id"] != agent["id"] and target.get("computerId") == agent.get("computerId")
        ]
    for agent_id in target_ids:
        if project and (agent_id == project.get("botAgentId") or agent_id not in project_member_ids(project)):
            continue
        try:
            validate_delegation_targets(ctx, agent, [agent_id])
            [target] = resolve_agent_assignments(
                [{"agentId": agent_id, "mode": "action", "phase": "execution"}],
                user_id=agent["supervisorUserId"], is_admin=False,
                agent_store=ctx.agent_store, placement_store=ctx.agent_placement_store,
                daemon_nodes=nodes,
                required_node_id=assignment["daemonNodeId"],
            )
        except ValueError:
            continue  # An unavailable delegate must not prevent A's own work.
        # Retain the Project identity so delivery can recheck live membership.
        if project:
            target = {**target, "projectSnapshot": assignment.get("projectSnapshot") or {"projectId": project["id"]}}
        candidates.append(target)
    return candidates
