"""Resolve eligible delegates within a thread's Computer and Project."""

from collections import defaultdict
from typing import Any

from ..core.agent_delegation import delegation_agent_ids
from ..core.daemon_capabilities import DAEMON_CAPABILITY_DIRECT_DELEGATION, has_capability
from ..core.role_charters import role_charter
from ..core.project_roles import private_bot, project_member_ids
from .routing import resolve_agent_assignments


def validate_delegation_targets(ctx: Any, agent: dict[str, Any], value: Any) -> list[str] | None:
    ids = delegation_agent_ids(value)
    if ids is None:
        return None
    targets = {target["id"]: target for target in ctx.agent_store.get_agents_by_ids(ids)}
    for agent_id in ids:
        _check_target(agent, targets.get(agent_id))
    return ids


def _check_target(agent: dict[str, Any], target: dict[str, Any] | None) -> None:
    if not target or target["id"] == agent["id"] or target.get("deletedAt") or (
        target.get("supervisorUserId") != agent.get("supervisorUserId")
    ):
        raise ValueError("Delegation targets must be other agents you own.")
    if not agent.get("computerId") or target.get("computerId") != agent["computerId"]:
        raise ValueError("Delegation targets must be on the same Computer.")


class _DelegateRoster:
    """Read-only routing inputs for one candidate scan. Delivery rechecks live grants."""

    def __init__(self, targets: list[dict[str, Any]], placement_store: Any) -> None:
        self.agents = {target["id"]: target for target in targets}
        self.placements: dict[str, list[dict[str, Any]]] = defaultdict(list)
        if self.agents:
            for placement in placement_store.list_placements(agent_ids=set(self.agents)):
                self.placements[placement["agentId"]].append(placement)

    def get_agent(self, agent_id: str) -> dict[str, Any]:
        return self.agents[agent_id]

    def list_placements(self, *, agent_id: str) -> list[dict[str, Any]]:
        return self.placements[agent_id]


def delegation_candidates(
    ctx: Any, assignment: dict[str, Any], *, project: dict[str, Any] | None = None,
    require_delegation_capability: bool = True,
) -> list[dict[str, Any]]:
    requester_id = assignment.get("agentId")
    agent = private_bot(project, requester_id) or ctx.agent_store.get_agent(requester_id) or {}
    if not agent.get("supervisorUserId"):
        return []
    members = project_member_ids(project) if project else set()
    if project and agent.get("id") not in members:
        return []
    nodes = ctx.registry.monitor_nodes()
    node = next((node for node in nodes if node["id"] == assignment["daemonNodeId"]), None)
    if require_delegation_capability and not has_capability(node, DAEMON_CAPABILITY_DIRECT_DELEGATION):
        return []
    candidates = []
    target_ids = agent.get("delegationAgentIds")
    targets = (
        ctx.agent_store.list_agents(supervisor_user_id=agent["supervisorUserId"])
        if target_ids is None else ctx.agent_store.get_agents_by_ids(target_ids)
    )
    profiles = {member["agentId"]: member for member in (project or {}).get("members", [])}
    eligible = []
    for target in targets:
        if project and (target["id"] == project.get("botAgentId") or target["id"] not in members):
            continue
        try:
            _check_target(agent, target)
        except ValueError:
            continue
        eligible.append(target)
    roster = _DelegateRoster(eligible, ctx.agent_placement_store)
    for agent_id in roster.agents:
        try:
            [target] = resolve_agent_assignments(
                [{"agentId": agent_id, "mode": "action", "phase": "execution"}],
                user_id=agent["supervisorUserId"], is_admin=False,
                agent_store=roster, placement_store=roster,
                daemon_nodes=nodes,
                required_node_id=assignment["daemonNodeId"],
            )
        except ValueError:
            continue  # An unavailable delegate must not prevent A's own work.
        # Retain the Project identity so delivery can recheck live membership.
        if project:
            target = {**target, "projectSnapshot": assignment.get("projectSnapshot") or {"projectId": project["id"]}}
        brief = role_charter(target.get("role"), target.get("roleLevel"))
        if instructions := profiles.get(agent_id, {}).get("instructions"):
            brief += f" Project instructions: {instructions}"
        candidates.append({**target, "brief": brief})
    return candidates
