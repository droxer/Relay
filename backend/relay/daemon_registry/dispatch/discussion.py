"""Apply owner controls at discussion turn boundaries and recover older rounds."""

from typing import Any

from ...collaboration.conversation.turns import finish_chat, next_speaker, unavailable_turn
from ...collaboration.deliberation import HISTORY
from ...collaboration.models import COLLABORATION_MANIFEST_STATE_KEY
from ...core.discussion import discussion_stage
from ...core.project_roles import project_bot_id, project_member_ids
from ...core.thread_queue import queue_can_continue
from ...persistence.engine import store_transaction
from ..records import ROUND_RESULT_STATE_KEY
from ..runs.run_cursor import advanced_run_cursor
from ..state import RegistryState
from .consultation import is_peer, start_group


def discussion_follow_up(
    registry: RegistryState, request: dict[str, Any], manifest: dict[str, Any],
) -> dict[str, Any] | None:
    """Use the same decision for normal turns, explicit resume and recovery."""
    session = registry.store.get_session_header(request["sessionId"])
    chat = manifest["deliberation"].get("conversational")
    end = len(request["assignments"])
    finished = request.get("currentIndex", 0) >= end
    # Closing a paused chat would let the Thread queue start another round.
    if session.get("discussionPaused") and (chat or not finished):
        return None
    if finished:
        return request
    if session.get("status") != "running" or session.get("activeRoundId") != manifest["roundId"]:
        return None
    state = request["state"]
    messages = state.get(HISTORY, {}).get("positions", [])
    if not chat or not messages:
        return request
    if not queue_can_continue(session):
        if manifest["deliberation"].get("coordinatorAgentId"):
            if start_group(registry, request):
                return None
            return _check_project_speakers(registry, request, manifest)
        return request

    if is_peer(request):
        registry.cancel_run_request_before_delivery(request["id"], "Owner interrupted.")
        return None
    # Yield to the owner unless another replica already linked the next turn.
    _, history, verdict = finish_chat(request, state[HISTORY], "queued_message")
    patch = advanced_run_cursor(end, {**state, HISTORY: history, ROUND_RESULT_STATE_KEY: verdict})
    return registry.daemon_store.update_run_request_if_status(
        request["id"], "running", patch, require_unlinked=True, observed_turn=request,
    )


def skip_unavailable_speaker(
    registry: RegistryState, request: dict[str, Any], *, bot_unavailable: bool = False,
    terminalized: bool = False,
) -> bool:
    state = request["state"]
    manifest = state.get(COLLABORATION_MANIFEST_STATE_KEY) or {}
    if not (manifest.get("deliberation") or {}).get("coordinatorAgentId"):
        return False
    if is_peer(request):
        registry.daemon_store.update_run_request_if_status(
            request["id"], request["status"], {"status": "failed"}, require_unlinked=not terminalized,
            observed_turn=request,
        )
        return True
    index, history, verdict = unavailable_turn(
        request, bot_unavailable=bot_unavailable or not request.get("currentIndex"),
    )
    state = {**state, HISTORY: history}
    if verdict:
        state[ROUND_RESULT_STATE_KEY] = verdict
    updated = registry.daemon_store.update_run_request_if_status(
        request["id"], "running", advanced_run_cursor(index, state),
        require_unlinked=not terminalized, observed_turn=request,
    )
    if updated:
        registry._follow_up_run_request(updated)
    return True


def _check_project_speakers(
    registry: RegistryState, request: dict[str, Any], manifest: dict[str, Any],
) -> dict[str, Any] | None:
    snapshot = manifest["projectSnapshot"]
    project = registry.project_store.get_project(snapshot["projectId"]) or {}
    bot = manifest["deliberation"]["coordinatorAgentId"]
    if project_bot_id(project) != bot or not project.get("enabled", True) or project.get("archivedAt"):
        skip_unavailable_speaker(registry, request, bot_unavailable=True)
        return None
    removed = project_member_ids(snapshot) - project_member_ids(project)
    if request["assignments"][request["currentIndex"]]["agentId"] in removed:
        skip_unavailable_speaker(registry, request)
        return None
    return request


def resume_legacy_openings(
    registry: RegistryState, parent: dict[str, Any],
) -> dict[str, Any]:
    store = registry.daemon_store
    sid = parent["sessionId"]
    with store_transaction(store.engine), registry.store.mutation_scope(sid):
        current = store.get_run_request(parent["id"])
        if not current or current["status"] != "prepared" or not current["state"].get("_relay_parallel_discussion"):
            return current or parent
        state = dict(current["state"])
        session = registry.store.get_session_header(sid)
        if session.get("status") != "running" or session.get("discussionPaused") or session.get("deletionRequestedAt"):
            return current
        openings = [a for a in current["assignments"] if discussion_stage(a) == "opening"]
        children = [store.get_run_request(a["assignmentId"]) for a in openings]
        if any(child and child["status"] != "completed" for child in children):
            return current

        # Older servers created children in roster order. Resume the parent
        # at the first unstarted turn, with the completed openings as context.
        state.pop("_relay_parallel_discussion")
        positions = []
        index = 0
        for child in children:
            if child is None:
                break
            if verdict := child["state"].get(ROUND_RESULT_STATE_KEY):
                state[ROUND_RESULT_STATE_KEY] = verdict
                index = len(current["assignments"])
                break
            index += 1
            positions.extend(child["state"][HISTORY]["positions"])
        state[HISTORY] = {"positions": positions}
        chat = state[COLLABORATION_MANIFEST_STATE_KEY]["deliberation"].get("conversational")
        if chat and positions and ROUND_RESULT_STATE_KEY not in state:
            index, state[HISTORY], outcome = next_speaker(current, state[HISTORY])
            if outcome:
                state[ROUND_RESULT_STATE_KEY] = outcome
        joined = store.update_run_request_if_status(parent["id"], "prepared", advanced_run_cursor(index, state))
    if joined:
        registry._follow_up_run_request(joined)
    return joined or current
