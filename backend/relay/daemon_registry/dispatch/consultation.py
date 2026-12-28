"""Fan out one bounded group of tool-free Project Bot questions and join by assignment."""

from datetime import UTC, datetime
from typing import Any

from ...collaboration.conversation.turns import advance
from ...collaboration.deliberation import HISTORY
from ...collaboration.models import COLLABORATION_MANIFEST_STATE_KEY as MANIFEST
from ...core.daemon_records import ComputerRunCapacityError, TERMINAL_DAEMON_STATUSES
from ...core.discussion import OPEN_LIMIT
from ...core.thread_queue import queue_can_continue
from ...persistence.engine import store_transaction
from ..runs.run_cursor import advanced_run_cursor
from ..scheduling import normalize_run_capacity
from ..state import RegistryState

WAVE = "_relay_parallel_discussion"
PEER_TIMEOUT_SECONDS = 300


def is_peer(request: dict[str, Any]) -> bool:
    plan = request.get("state", {}).get(MANIFEST) or {}
    return bool(request.get("parentRequestId") and (plan.get("deliberation") or {}).get("coordinatorAgentId"))


def start_group(registry: RegistryState, request: dict[str, Any]) -> bool:
    """Reserve the parent before any peer becomes claimable. Recovery repeats the join."""
    index = request["currentIndex"]
    history = request["state"][HISTORY]
    if (not index or request.get("parentRequestId") or history.get("followUps")
            or not history.get("agentMessages") or len(request["assignments"]) - index < 2):
        return False
    slots = normalize_run_capacity(registry.sandboxes.get(request["nodeId"]) or {})
    if slots < 2:
        return False
    size = OPEN_LIMIT - 1
    group_end = 1 + ((index - 1) // size + 1) * size
    end = min(len(request["assignments"]), index + slots, group_end)
    if end - index < 2:
        return False
    if any(a.get("daemonNodeId") != request["nodeId"] for a in request["assignments"][index:end]):
        return False
    state = {**request["state"], WAVE: {"start": index, "end": end}}
    parent = registry.daemon_store.update_run_request_if_status(
        request["id"], "running", {"status": "prepared", "state": state},
        require_unlinked=True, observed_turn=request,
    )
    if parent:
        registry.activate_run_request(parent["id"])
    return True


def _children(registry: RegistryState, parent: dict[str, Any]) -> dict[int, dict[str, Any]]:
    group = parent["state"][WAVE]
    children = {}
    for i in range(group["start"], group["end"]):
        child = registry.daemon_store.get_run_request(parent["assignments"][i]["assignmentId"])
        if child:
            if child.get("parentRequestId") != parent["id"] or child["sessionId"] != parent["sessionId"]:
                raise ValueError("Discussion assignment belongs to another round.")
            children[i] = child
    return children


def collected(parent: dict[str, Any], children: dict[int, dict[str, Any]]) -> dict[str, Any]:
    """Apply settled contributions once, in roster order, even on cancellation."""
    state = dict(parent["state"])
    for i, child in sorted(children.items()):
        if child["status"] not in TERMINAL_DAEMON_STATUSES:
            continue
        result = child["state"].get("_relay_peer_result") or {}
        turn = {**parent, "state": state, "currentIndex": i, "currentRunId": result.get("runId")}
        _, state[HISTORY], _ = advance(turn, result.get("text", ""))
    state.pop(WAVE)
    return state


def partial_group(registry: RegistryState, parent: dict[str, Any]) -> dict[str, Any]:
    return {**parent, "state": collected(parent, _children(registry, parent))}


def resume_group(registry: RegistryState, parent: dict[str, Any]) -> dict[str, Any]:
    store = registry.daemon_store
    sid = parent["sessionId"]
    with store_transaction(store.engine) as conn, registry.store.mutation_scope(sid):
        current = store.get_run_request(parent["id"])
        if not current or current["status"] != "prepared" or not isinstance(current["state"].get(WAVE), dict):
            return current or parent
        state = current["state"]
        group = state[WAVE]
        session = registry.store.get_session_header(sid)
        if (session["status"] != "running" or session.get("deletionRequestedAt")
                or session.get("activeRoundId") != state[MANIFEST]["roundId"]):
            return current
        children = _children(registry, current)
        interrupted = queue_can_continue(session)
        paused = session.get("discussionPaused")
        for i in range(group["start"], group["end"]):
            child = children.get(i)
            if child:
                if child["status"] in TERMINAL_DAEMON_STATUSES:
                    continue
                age = (datetime.now(UTC) - datetime.fromisoformat(child["createdAt"])).total_seconds()
                if age >= PEER_TIMEOUT_SECONDS or (interrupted and not child.get("currentCommandId")):
                    reason = "Discussion response timed out." if age >= PEER_TIMEOUT_SECONDS else "Owner interrupted."
                    if not registry.cancel_run_request_before_delivery(child["id"], reason):
                        registry.cancel_active_run(child["nodeId"], sid, reason, expected_run_request_id=child["id"])
                continue
            if interrupted or paused:
                break
            try:
                with conn.begin_nested():
                    child = store.create_run_request({
                        "id": current["assignments"][i]["assignmentId"], "parentRequestId": current["id"],
                        "sessionId": sid, "nodeId": current["nodeId"], "status": "running",
                        "taskGoal": current["taskGoal"], "assignments": current["assignments"], "currentIndex": i,
                        "state": {k: state[k] for k in (MANIFEST, HISTORY, "_relay_discussion_context") if k in state},
                    })
                    registry._enqueue_current_assignment(child)
            except ComputerRunCapacityError:
                break
        children = _children(registry, current)
        if paused or any(c["status"] not in TERMINAL_DAEMON_STATUSES for c in children.values()):
            return current
        if not interrupted and len(children) != group["end"] - group["start"]:
            return current
        index = group["end"] if group["end"] < len(current["assignments"]) else 0
        joined = store.update_run_request_if_status(
            current["id"], "prepared", advanced_run_cursor(index, collected(current, children)), observed_turn=current,
        )
    if joined:
        registry._follow_up_run_request(joined)
    return joined or current


def progress(registry: RegistryState, parent: dict[str, Any]) -> list[dict[str, str]]:
    """One latest question per invited Agent. Never return commands, tokens or logs."""
    store = registry.daemon_store
    state = parent["state"]
    running = [parent]
    if isinstance(state.get(WAVE), dict):
        children = _children(registry, parent)
        state = collected(parent, children)
        running = [c for c in children.values() if c["status"] not in TERMINAL_DAEMON_STATUSES]
    commands = store.get_commands({c["currentCommandId"] for c in running if c.get("currentCommandId")})
    delivered = {
        item["assignments"][item["currentIndex"]]["agentId"] for item in running
        if commands.get(item.get("currentCommandId"), {}).get("dispatchedAt")
    }
    history = state.get(HISTORY, {})
    questions = {m["recipientId"]: m for m in history.get("agentMessages", []) if m["kind"] == "question"}
    answers = {m["inReplyTo"]: m for m in history.get("agentMessages", []) if m["kind"] == "response"}
    rows = []
    for agent, question in questions.items():
        status = question["status"]
        if status == "pending" and agent in delivered:
            status = "delivered"
        entry = answers.get(question["id"], question)
        rows.append({"agentId": agent, "status": status, "text": history["positions"][entry["position"]]["text"][:160]})
    return rows
