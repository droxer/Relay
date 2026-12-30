"""Delete a Thread only when no Task depends on it.

The dispatch and admission locks serialize deletion with new runs. A
delivered reservation still requires exit evidence or a recorded human
assertion before the execution lifecycle allows deletion.
"""
from __future__ import annotations

from collections.abc import Callable
from typing import Any

from ..sessions.controller import SessionController
from ..sessions.errors import SessionRunInFlightError
from ..sessions.task_scope import thread_task_scope
from ..tasks.rounds import awaits_continuation


class ThreadRequiredByTask(Exception):
    """Deleting this Thread would stop or strand a Task."""


def thread_required_by_task(
    registry: Any, session: dict[str, Any], request: dict[str, Any] | None,
) -> bool:
    """Check execution ownership and outstanding work, never just link order."""
    sid = session["id"]
    task_id, _ = thread_task_scope(
        session, request, registry.task_store, registry.daemon_store,
        statuses=frozenset({"running", "queued"}),
    )
    if task_id:
        return True
    # A completed Thread may still hold the next round or the only place to
    # answer a question. A newer link does not transfer either responsibility.
    for task in registry.task_store.list_tasks_for_session(sid):
        if task.get("isRoutine"):
            continue
        if task["status"] == "waiting_for_human" and task.get("waitingSessionId") == sid:
            return True
        if (
            task["status"] in ("assigned", "queued")
            and task.get("continuationSessionId") == sid
            and awaits_continuation(task)
        ):
            return True
    return False


def delete_thread(
    ctx: Any,
    session_id: str,
    *,
    execution_lifecycle: Any,
    deleted_by: str,
    reload: Callable[[], dict[str, Any]],
) -> None:
    """Delete a Thread after checking Task dependencies and execution safety.

    ``reload`` re-reads the thread under the locks with the caller's access rule.
    """
    controller = SessionController(
        ctx.session_store,
        task_store=ctx.task_store,
        owner_user_id=deleted_by,
    )
    with ctx.registry.dispatch_lock, execution_lifecycle.admission_scope(), ctx.session_store.mutation_scope(session_id):
        snapshot = reload()
        request = ctx.registry.daemon_store.active_run_request_for_session_any_node(session_id)
        if thread_required_by_task(ctx.registry, snapshot, request):
            raise ThreadRequiredByTask(session_id)
        if not execution_lifecycle.status(snapshot)["canDelete"]:
            raise SessionRunInFlightError(session_id)
        controller.delete_session(session_id, snapshot=snapshot, deleted_by=deleted_by)
    ctx.chat_store.clear_conversation_sessions(session_id)
