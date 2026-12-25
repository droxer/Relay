"""Resolve the owner's explicit request to consult the Project roster."""

from typing import Any

from fastapi import HTTPException

from ...agents.routing import AgentRoutingError, resolve_agent_assignments
from ...collaboration.conversation.roster import valid_confirmation
from ...core.daemon_capabilities import has_capability
from ...core.discussion import EXTENDED_RUNTIMES, OPEN_LIMIT, RUNTIMES
from ...core.project_roles import project_bot_id

EVERYONE = "@project-everyone"


def everyone_address(
    ctx: Any, session: dict[str, Any], user_id: str, confirmed: Any,
) -> tuple[str, ...]:
    project = ctx.project_store.get_project(session["projectId"]) if session.get("projectId") else None
    if not project or project["ownerUserId"] != user_id or session.get("ownerUserId") != user_id:
        raise HTTPException(403, "Only the Project owner can invite everyone.")
    bot = project_bot_id(project)
    if not bot or project.get("archivedAt") or not project.get("enabled", True):
        raise HTTPException(409, "Project Bot unavailable.")
    nodes = [
        node for node in ctx.registry.monitor_nodes_for_computers({project["computerId"]})
        if has_capability(node, "automation-report")
    ]
    members = [m["agentId"] for m in project["members"] if m.get("enabled", True) and m["agentId"] != bot]
    participants = {}
    unavailable = []
    for key in [bot, *members]:
        try:
            [agent] = resolve_agent_assignments(
                [{"agentId": key, "mode": "ask"}], user_id=user_id, is_admin=False,
                agent_store=ctx.agent_store, placement_store=ctx.agent_placement_store,
                daemon_nodes=nodes, project=project,
            )
        except AgentRoutingError as error:
            unavailable.append({"agentId": key, "reason": error.code, "message": str(error)})
            continue
        node = next(n for n in nodes if n["id"] == agent["daemonNodeId"])
        runtime = agent["executorKind"]
        if runtime not in RUNTIMES or (runtime in EXTENDED_RUNTIMES and not has_capability(node, "extended-discussion")):
            unavailable.append({"agentId": key, "name": agent["agentDisplayName"], "reason": "unsupported_runtime"})
            continue
        participants[key] = agent["agentDisplayName"]

    peers = [key for key in participants if key != bot]
    size = OPEN_LIMIT - 1
    if bot not in participants or not peers:
        raise HTTPException(409, {"code": "discussion_unavailable", "unavailable": unavailable})
    if (len(peers) > size or unavailable or confirmed is not None) and not valid_confirmation(confirmed, set(participants)):
        raise HTTPException(409, {
            "code": "discussion_confirmation_required", "botAgentId": bot, "participants": participants,
            "groups": [peers[i:i + size] for i in range(0, len(peers), size)], "unavailable": unavailable,
        })
    return tuple(participants)
