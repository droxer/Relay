"""Round-local Project Bot mail. Bodies stay in the transcript, never in routing metadata."""

from typing import Any

from ...core.daemon_records import TERMINAL_DAEMON_STATUSES
from ..models import COLLABORATION_MANIFEST_STATE_KEY


def inbox(messages: list[dict[str, Any]], agent_id: str) -> list[dict[str, Any]]:
    return [dict(m) for m in messages if m["recipientId"] == agent_id]


def outbox(messages: list[dict[str, Any]], agent_id: str) -> list[dict[str, Any]]:
    return [dict(m) for m in messages if m["senderId"] == agent_id]


def pending(messages: list[dict[str, Any]], agent_id: str) -> list[dict[str, Any]]:
    return [m for m in inbox(messages, agent_id) if m["status"] == "pending"]


def _settle(
    messages: list[dict[str, Any]], status: str, *, recipient: str | None = None, run_id: str | None = None,
) -> list[dict[str, Any]]:
    return [
        {**m, "status": status, **({"recipientRunId": run_id} if run_id else {})}
        if m["status"] == "pending" and (recipient is None or m["recipientId"] == recipient)
        else dict(m) for m in messages
    ]


def record_turn(
    request: dict[str, Any], history: dict[str, Any], next_index: int, *, replied: bool,
) -> dict[str, Any]:
    """Commit the incoming receipts and outgoing references with the same cursor advance.

    The conductor has already validated the next speaker. A mention in the body
    cannot independently address anyone. Old in-flight rounds finish as before.
    """
    manifest = request["state"][COLLABORATION_MANIFEST_STATE_KEY]
    bot = manifest["deliberation"]["coordinatorAgentId"]
    assignments = request["assignments"]
    speaker = assignments[request.get("currentIndex", 0)]["agentId"]
    messages = history.get("agentMessages", [])
    position = len(history.get("positions", [])) - 1
    opening = replied and position == 0 and speaker == bot
    if not opening and not messages:
        return history
    run_id = request.get("currentRunId")
    received = pending(messages, speaker) if speaker != bot else []
    if speaker != bot and len(received) != 1:
        # A mixed-version recovery may lack a receipt. Never guess a parent.
        return history
    updated = _settle(messages, "acknowledged" if replied else "failed", recipient=speaker, run_id=run_id)
    if not replied:
        return {**history, "agentMessages": updated}
    if opening:
        targets = assignments[1:]
    elif speaker == bot:
        targets = assignments[next_index:next_index + 1]
    else:
        targets = assignments[:1]
    for target in targets:
        recipient = target["agentId"]
        # The ordinal distinguishes successive questions to the same Agent.
        # A command retry never allocates a new logical message.
        message_id = f"{manifest['roundId']}:{position}:{recipient}"
        updated.append({
            "id": message_id, "senderId": speaker, "recipientId": recipient,
            "kind": "question" if speaker == bot else "response",
            "position": position, "status": "pending",
            **({"sourceRunId": run_id} if run_id else {}),
            **({"inReplyTo": received[0]["id"]} if speaker != bot else {}),
        })
    return {**history, "agentMessages": updated}


def closed_messages(history: dict[str, Any], reason: str) -> list[dict[str, Any]]:
    status = "cancelled" if reason in ("queued_message", "stopped") else "failed"
    return _settle(history.get("agentMessages", []), status)


def round_messages(request: dict[str, Any], command: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    """Read a single admitted round. Only a matching daemon lease proves delivery."""
    history = request["state"].get("_relay_deliberation", {})
    if ending := history.get("discussionEnd"):
        return closed_messages(history, ending["reason"])
    if request.get("status") in TERMINAL_DAEMON_STATUSES:
        return closed_messages(history, "stopped" if request["status"] == "cancelled" else "failed")
    messages = history.get("agentMessages", [])
    if not (messages and command and command.get("dispatchedAt")
            and command["id"] == request.get("currentCommandId")):
        return [dict(m) for m in messages]
    speaker = request["assignments"][request["currentIndex"]]["agentId"]
    return _settle(messages, "delivered", recipient=speaker, run_id=request["currentRunId"])


def discussion_event_fields(ending: dict[str, Any] | None) -> dict[str, Any]:
    """Keep the delivery archive on the event, outside the Thread header."""
    if not ending:
        return {}
    public_end = dict(ending)
    messages = public_end.pop("agentMessages", None)
    return {"discussionEnd": public_end, **({"agentMessages": messages} if messages else {})}
