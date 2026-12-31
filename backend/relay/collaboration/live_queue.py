"""Handing a queued follow-up to the thread's live run instead of stopping it.

"Send now" on a running thread first tries the run itself: when the run's
computer can carry a live message (`live-messages`) and the message is for the
agent that is working, the message is marked as handed over (`live`) and a
`run.steer` command goes to the computer. Its `run.steered` answer settles the
mark: a delivered message leaves the queue and enters the transcript as
`user.live_message`; one the run could not take falls back to stop-and-send.
An uncertain or missing answer pauses the queue for review.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any

from loguru import logger

from ..core.daemon_capabilities import DAEMON_CAPABILITY_LIVE_MESSAGES, has_capability
from ..skills.rules import skill_commands
from ..core.ids import new_database_id
from ..persistence.events import relay_event
from .queue import _save_queue, queue_state
from .thread_queue.delivery import live_pending, pause_unknown_live_message, promote

# How long a handed-over message waits for its computer's answer.
LIVE_ANSWER_SECONDS = 120


def _closed(session: dict[str, Any]) -> bool:
    return bool(session.get("deletionRequestedAt") or session.get("archived"))


def live_target(ctx: Any, session: dict[str, Any], message: dict[str, Any]) -> dict[str, Any] | None:
    """Changing recipients or requiring a new skill bundle needs a fresh round."""
    if message.get("addressTeamId"):
        return None
    runs = ctx.registry.daemon_store.list_active_runs(session_ids={session["id"]})
    if len(runs) != 1:
        return None
    run = runs[0]
    addressed = message.get("addressAgentIds") or []
    if addressed and (len(addressed) != 1 or addressed[0] != run.get("logicalAgentId")):
        return None
    text = message.get("text", "")
    agent = ctx.agent_store.get_agent(addressed[0]) if addressed and text.lstrip().startswith("@") else None
    if skill_commands(text, [agent["displayName"]] if agent else []):
        return None
    if not has_capability(ctx.registry.get(run["nodeId"]), DAEMON_CAPABILITY_LIVE_MESSAGES):
        return None
    return run


def send_live_message(ctx: Any, session: dict[str, Any], message_id: str) -> dict[str, Any] | None:
    """Hand a queued message to the live run; None when stop-and-send applies.

    Raises ValueError, like the queue's own changes, when the message is
    already being sent or changed elsewhere.
    """
    store = ctx.session_store
    thread_id = session["id"]
    message = next((m for m in queue_state(session)["messages"] if m["id"] == message_id), None)
    if not message:
        raise ValueError("This message was already changed on another device.")
    run = live_target(ctx, session, message)
    if not run:
        return None
    command_id = new_database_id()
    state = _claim(store, thread_id, message_id, command_id)
    try:
        ctx.registry.enqueue(run["nodeId"], {
            "id": command_id,
            "type": "run.steer",
            "commandId": run["commandId"],
            "sessionId": thread_id,
            "runId": run["runId"],
            "agent": run["agent"],
            "messageId": message_id,
            "text": state["messages"][0]["text"],
            "reportUnknownDelivery": True,
            **({"logicalAgentId": run["logicalAgentId"]} if run.get("logicalAgentId") else {}),
        })
    except Exception:
        release_live_message(store, thread_id, command_id)
        raise
    logger.info("Live message handed to run", thread_id=thread_id, run_id=run["runId"], message_id=message_id)
    return state


def _claim(store: Any, thread_id: str, message_id: str, command_id: str) -> dict[str, Any]:
    with store.mutation_scope(thread_id):
        session = store.get_session_header(thread_id)
        if _closed(session):
            raise ValueError("This thread is archived or being deleted.")
        state = queue_state(session)
        promote(state, message_id)
        until = (datetime.now(UTC) + timedelta(seconds=LIVE_ANSWER_SECONDS)).isoformat()
        # `steeringUntil` holds edits and removal while the computer answers.
        state.update(live={"id": message_id, "commandId": command_id, "until": until}, steeringUntil=until)
        _save_queue(store, thread_id, state)
        return state


def release_live_message(store: Any, thread_id: str, command_id: str) -> tuple[bool, str | None]:
    """Release the matching claim and return whether to follow it and who requested an immediate stop."""
    with store.mutation_scope(thread_id):
        session = store.get_session_header(thread_id)
        state = queue_state(session)
        claim = state.get("live") or {}
        if claim.get("commandId") != command_id:
            return False, None
        in_time = live_pending(state)
        state.pop("live", None)
        state.pop("steeringUntil", None)
        _save_queue(store, thread_id, state)
        follow = (
            not _closed(session) and not state["paused"] and bool(state.get("sendRequested"))
            and any(message["id"] == claim.get("id") for message in state["messages"])
        )
        return follow, session.get("ownerUserId") if follow and in_time else None


def record_unknown_delivery(store: Any, thread_id: str, command_id: str) -> None:
    with store.mutation_scope(thread_id):
        state = queue_state(store.get_session_header(thread_id))
        if (state.get("live") or {}).get("commandId") == command_id:
            pause_unknown_live_message(state)
            _save_queue(store, thread_id, state)


def record_delivered(store: Any, thread_id: str, command: dict[str, Any], delivery: str) -> bool:
    """The run took the message: it leaves the queue and joins the transcript.

    False when there is nothing to record, because the mark was already
    settled or the message was since sent after the run.
    """
    message_id = command["messageId"]
    with store.mutation_scope(thread_id):
        session = store.get_session_header(thread_id)
        state = queue_state(session)
        if (state.get("live") or {}).get("commandId") != command["id"]:
            return False
        message = next((m for m in state["messages"] if m["id"] == message_id), None)
        state.pop("live", None)
        state.pop("steeringUntil", None)
        if message is None:
            _save_queue(store, thread_id, state)
            return False
        state["messages"] = [m for m in state["messages"] if m["id"] != message_id]
        state.pop("sendRequested", None)
        _save_queue(store, thread_id, state)
        event = relay_event("user.live_message", thread_id, {
            "text": message["text"],
            "runId": command["runId"],
            "agent": command["agent"],
            "delivery": delivery,
            **({"logicalAgentId": command["logicalAgentId"]} if command.get("logicalAgentId") else {}),
            **({"actorUserId": session["ownerUserId"]} if session.get("ownerUserId") else {}),
        })
        event["id"] = f"live_{message_id}"
        store.append_event(thread_id, event, hydrate_events=False)
    logger.info("Live message delivered", thread_id=thread_id, message_id=message_id, delivery=delivery)
    return True
