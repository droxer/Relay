"""Reserve independent openings and join their results in roster order."""

from typing import Any

from ...collaboration.conversation.turns import next_speaker
from ...core.thread_queue import queue_can_continue
from ...collaboration.deliberation import HISTORY
from ...collaboration.models import COLLABORATION_MANIFEST_STATE_KEY
from ...core.discussion import discussion_stage
from ...core.daemon_records import ComputerRunCapacityError
from ...persistence.engine import store_transaction
from ..records import ROUND_RESULT_STATE_KEY
from ..runs.run_cursor import advanced_run_cursor
from ..state import RegistryState


def admit_openings(
    registry: RegistryState, parent: dict[str, Any], patch: dict[str, Any], capacity: int,
) -> dict[str, Any]:
    store = registry.daemon_store
    sid = parent["sessionId"]
    with store_transaction(store.engine) as connection, registry.store.mutation_scope(sid):
        state = {**patch["state"], "_relay_parallel_discussion": True}
        current = store.get_run_request(parent["id"])
        if current and current["status"] == "prepared" and not current["state"].get("_relay_parallel_discussion"):
            current = store.update_run_request_if_status(parent["id"], "prepared", {
                **patch, "status": "prepared", "state": state,
            })
        if not current or current["status"] != "prepared":
            return store.get_run_request(parent["id"]) or parent
        state = dict(current["state"])
        session = registry.store.get_session_header(sid)
        if session.get("status") != "running" or session.get("discussionPaused") or session.get("deletionRequestedAt"):
            return current
        openings = [a for a in current["assignments"] if discussion_stage(a) == "opening"]
        children = [store.get_run_request(a["assignmentId"]) for a in openings]
        active = sum(1 for c in children if c and c["status"] != "completed")
        chat = state[COLLABORATION_MANIFEST_STATE_KEY]["deliberation"].get("conversational")
        interrupted = chat and any(children) and queue_can_continue(session)
        if interrupted and active:
            return current
        if not interrupted and (active or not all(children)):
            for step, child in zip(openings, children, strict=True):
                if active >= capacity:
                    break
                if child:
                    continue
                try:
                    with connection.begin_nested():
                        child = store.create_run_request({
                            "id": step["assignmentId"], "parentRequestId": current["id"],
                            "sessionId": sid, "nodeId": current["nodeId"], "status": "running",
                            "taskGoal": current["taskGoal"], "assignments": [step],
                            "state": {key: value for key, value in state.items()
                                      if key in (COLLABORATION_MANIFEST_STATE_KEY, "_relay_discussion_context")},
                        })
                        registry._enqueue_current_assignment(child)
                        active += 1
                except ComputerRunCapacityError:
                    break
            return current

        # Only the replica winning the prepared -> running transition may
        # enqueue the first reply. A restart can reconstruct this same join.
        state.pop("_relay_parallel_discussion")
        positions = []
        index = len(openings)
        for child in children:
            if child is None:
                continue
            if verdict := child["state"].get(ROUND_RESULT_STATE_KEY):
                state[ROUND_RESULT_STATE_KEY] = verdict
                index = len(current["assignments"])
                break
            positions.extend(child["state"][HISTORY]["positions"])
        state[HISTORY] = {"positions": positions}
        if chat and ROUND_RESULT_STATE_KEY not in state:
            index, state[HISTORY], outcome = next_speaker(current, state[HISTORY], interrupted=interrupted)
            if outcome:
                state[ROUND_RESULT_STATE_KEY] = outcome
        joined = store.update_run_request_if_status(parent["id"], "prepared", advanced_run_cursor(index, state))
    if joined:
        registry._follow_up_run_request(joined)
    return joined or current
