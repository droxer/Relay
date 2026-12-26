"""Delivery holds and explicit sends for a Thread's follow-up queue."""

from datetime import UTC, datetime
from typing import Any


def order_for_delivery(state: dict[str, Any]) -> None:
    # Keep held messages behind ready work, including after enqueue and undo.
    messages = state["messages"]
    if messages and all(m.get("deliveryUnknown") for m in messages):
        state.update(paused=True, error="live_delivery_unknown")
        state.pop("sendRequested", None)
    elif state.get("error") == "live_delivery_unknown" and not any(m.get("deliveryUnknown") for m in messages):
        state.pop("error", None)
    messages.sort(key=lambda m: bool(m.get("deliveryUnknown")))


def steering(state: dict[str, Any]) -> bool:
    return state.get("steeringUntil", "") > datetime.now(UTC).isoformat()


def live_pending(state: dict[str, Any]) -> bool:
    """A message was handed to the live run and its computer has not answered yet."""
    return (state.get("live") or {}).get("until", "") > datetime.now(UTC).isoformat()


def pause_unknown_live_message(state: dict[str, Any]) -> None:
    claim = state.pop("live")
    for message in state["messages"]:
        if message["id"] == claim["id"]:
            message["deliveryUnknown"] = True
    state.pop("steeringUntil", None)
    state.pop("sendRequested", None)
    state.update(paused=True, error="live_delivery_unknown")


def promote(state: dict[str, Any], message_id: str) -> None:
    if state.get("sending") or steering(state):
        raise ValueError("This message is being sent. Wait for it to finish.")
    if state.get("live"):
        # A second send can arrive before the dispatcher processes a timeout.
        pause_unknown_live_message(state)
    messages = state["messages"]
    index = next((i for i, message in enumerate(messages) if message["id"] == message_id), None)
    if index is None:
        raise ValueError("This message was already changed on another device.")
    messages.insert(0, messages.pop(index))
    # Only an explicit send of this particular message releases its hold.
    messages[0].pop("deliveryUnknown", None)
    state.update(paused=False, sendRequested=True)
    state.pop("live", None)
    state.pop("error", None)
    state.pop("steeringUntil", None)
