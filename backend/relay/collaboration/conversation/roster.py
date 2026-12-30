"""Distinguish a group chat, a single summary request and a structured discussion."""

from collections.abc import Callable
from typing import Any

from ...core.discussion import INDEPENDENT_LIMIT, OPEN_LIMIT, RUNTIMES
from ...core.human_waits import QUESTION_ID_PREFIX
from ...core.project_roles import project_bot_id, project_member_ids
from ..errors import CollaborationError
from ..intake import _PreparedRound


def task_reply_agents(
    project: dict[str, Any], intent: _PreparedRound, task: dict[str, Any],
    get_request: Callable[[str], dict[str, Any] | None],
) -> list[str] | None:
    """An owner decision resumes the supervised Agent. The Bot only advises."""
    watch = task.get("supervision") or {}
    worker = task.get("assignedAgentId")
    crew = project_member_ids(project)
    bot = project_bot_id(project)
    if (worker and intent.purpose == "accomplish" and watch.get("projectId") == project["id"]
            and watch.get("botAgentId") == bot and worker in crew and worker != bot):
        return [worker]

    # Return an outside Agent’s question to the original speakers. Other
    # Project rounds keep the room rule.
    prefix = f"{QUESTION_ID_PREFIX}_"
    if not intent.question_id or not intent.question_id.startswith(prefix):
        return None
    request = get_request(intent.question_id[len(prefix):])
    agent_ids = list(dict.fromkeys(
        item["agentId"] for item in (request or {}).get("assignments") or []
        if isinstance(item, dict) and isinstance(item.get("agentId"), str)
    ))
    return agent_ids if any(agent_id not in crew for agent_id in agent_ids) else None


def discussion_config(
    config: dict[str, Any] | None, intent: _PreparedRound, session: dict[str, Any] | None,
    resolved: list[dict[str, Any]], is_recovery: bool, task_id: str | None,
) -> dict[str, Any] | None:
    if not config:
        if (intent.purpose == "discuss" and not is_recovery and len(intent.address.get("agentIds", [])) > 1
                and not intent.attachment_ids and not intent.connection_grants and not task_id):
            return {"mode": "open", "conversational": True}
        return None
    source = config.get("summaryOfRoundId")
    if not source:
        return dict(config)

    rounds = (session or {}).get("collaborationRounds", [])
    original = next((plan for plan in rounds if plan["roundId"] == source), None)
    latest = rounds[-1] if rounds else {}
    if (not original or not (original.get("deliberation") or {}).get("conversational")
            or original["deliberation"].get("summaryOfRoundId")
            or (latest["roundId"] != source and (latest.get("deliberation") or {}).get("summaryOfRoundId") != source)
            or (session or {}).get("status") not in ("completed", "cancelled", "failed")):
        raise CollaborationError("discussion_changed")
    if (task_id or is_recovery or len(resolved) != 1
            or resolved[0]["agentId"] not in {a["agentId"] for a in original["assignments"]}):
        raise CollaborationError("invalid_discussion_roster", status=400)
    bot = original["deliberation"].get("coordinatorAgentId")
    if bot:
        if resolved[0]["agentId"] != bot or (session or {}).get("workOutcome") != "blocked":
            raise CollaborationError("discussion_changed")
        config = {**config, "retryCoordinatorId": bot}
    return {**config, "mode": "open", "conversational": True}


def valid_confirmation(confirmed: Any, ids: set[str]) -> bool:
    return (isinstance(confirmed, list) and len(confirmed) == len(ids)
            and all(isinstance(item, str) for item in confirmed) and set(confirmed) == ids)


def discussion_members(
    config: dict[str, Any], resolved: list[dict[str, Any]],
    project_snapshot: dict[str, Any] | None, task_id: str | None, confirmed: Any,
) -> tuple[dict[str, dict[str, Any]], dict[str, Any] | None]:
    # A Team's lead may appear only as its default synthesizer.
    # Give every distinct participant a voice before assigning the moderator.
    members: dict[str, dict[str, Any]] = {}
    for item in resolved:
        members.setdefault(item["agentId"], {k: v for k, v in item.items() if k != "synthesizer"})
    conversational = config.get("conversational", False)
    expected = config.pop("teamAgentIds", None)
    if expected is not None and (len(expected) != len(members) or set(expected) != members.keys()):
        raise CollaborationError("discussion_team_changed", status=409)
    arbiter = None if conversational else members.get(config["arbiterAgentId"])
    limit = OPEN_LIMIT if config.get("mode") == "open" else INDEPENDENT_LIMIT
    bot = project_bot_id(project_snapshot or {})
    if confirmed is not None and (
        not conversational or not project_snapshot or not bot or bot not in members
        or not members.keys() <= project_member_ids(project_snapshot)
        or not valid_confirmation(confirmed, set(members))
    ):
        raise CollaborationError("discussion_confirmation_required", "Confirm the current discussion participants.")
    if config.get("retryCoordinatorId") and config["retryCoordinatorId"] != bot:
        raise CollaborationError("discussion_changed")
    if conversational and project_snapshot and bot and bot in members and not config.get("summaryOfRoundId"):
        config["coordinatorAgentId"] = bot
        # Only the Project roster can exceed the ordinary chat limit.
        if len(members) > OPEN_LIMIT and members.keys() <= project_member_ids(project_snapshot):
            if confirmed is None:
                raise CollaborationError("discussion_confirmation_required", "Confirm the discussion participants before sending.")
            limit = len(members)
        members = {bot: members[bot], **members}
    minimum = 1 if config.get("summaryOfRoundId") else 2
    if (not conversational and not arbiter) or not minimum <= len(members) <= limit or task_id or any(
        item["executorKind"] not in RUNTIMES for item in members.values()
    ):
        raise CollaborationError("invalid_discussion_roster", status=400)
    return members, arbiter
