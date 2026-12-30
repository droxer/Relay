"""A Computer that cannot take commands has not admitted the Task."""
from typing import Any

from ...persistence.task.protocol import TaskDispatchAssignment, TaskStore
from ..claims import dispatch_claim_active
from ..dispatch_outcome import DispatchResult, _result


def record_command_wait(
    store: TaskStore, task: dict[str, Any], *, code: str = "node_not_accepting_commands",
) -> DispatchResult:
    """Keep Ready work eligible without claiming it on every scheduler tick."""
    message = "Waiting for the assigned Computer to accept commands. This task will start automatically."
    with store.task_write_scope(task["id"]) as current:
        if (
            current["status"] not in ("assigned", "queued")
            or current.get("deletedAt")
            or dispatch_claim_active(current)
            or not TaskDispatchAssignment.capture(task).matches(current)
            or current.get("executionOwner") != task.get("executionOwner")
        ):
            return _result(current, "queued", code="dispatch_superseded")
        outcome = current.get("dispatchOutcome") or {}
        if outcome.get("state") != "queued" or outcome.get("code") != code:
            current = store.record_dispatch_outcome(task["id"], "queued", code=code, message=message)
        return _result(current, "queued", code=code, message=message)
