"""Distinguish a group chat, a single summary request and a structured discussion."""

from typing import Any

from ..errors import CollaborationError
from ..intake import _PreparedRound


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
    return {**config, "mode": "open", "conversational": True}
