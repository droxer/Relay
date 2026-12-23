from __future__ import annotations

from contextlib import nullcontext
from typing import Any, Literal, Protocol, TypedDict

from ..persistence.chat.store import DatabaseChatIntegrationStore
from ..persistence.session.protocol import SessionStore
from ..persistence.task.protocol import TaskStore
from ..persistence.resource_lock import resource_transaction
from .claims import TaskExecutionActiveError, dispatch_claim_active
from ..sessions.controller import SessionController
from ..sessions.errors import SessionRunInFlightError
from ..security.actor import Actor

TERMINAL_SESSION_STATUSES = frozenset({"completed", "failed", "cancelled"})
# Every cascade that deletes tasks takes this lock first, so deletions that
# share a thread see each other and lock rows in the same order.
TASK_DELETION_LOCK = "relay.task-deletion"


class TaskDeletionContext(Protocol):
    @property
    def task_store(self) -> TaskStore: ...
    @property
    def session_store(self) -> SessionStore: ...
    @property
    def chat_store(self) -> DatabaseChatIntegrationStore: ...


class TaskDeletionResult(TypedDict):
    task: dict[str, Any]
    outcome: Literal["deleted", "already_deleted"]


class TaskDeletionError(RuntimeError):
    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


def task_has_active_linked_session(
    session_store: SessionStore, task: dict[str, Any], *, execution_lifecycle: Any = None
) -> bool:
    for session_id in task.get("linkedSessionIds", []):
        try:
            session = session_store.get_session_header(session_id)
        except (KeyError, FileNotFoundError):
            continue
        if execution_lifecycle is not None:
            # An unfinished conversation can be idle, and a completed one can
            # still hold an execution reservation awaiting daemon exit evidence.
            if not execution_lifecycle.status(session)["canDelete"]:
                return True
        elif session.get("status") not in TERMINAL_SESSION_STATUSES:
            return True
    return False


def delete_task(
    ctx: TaskDeletionContext,
    task_id: str,
    actor: Actor,
    *,
    execution_lifecycle: Any = None,
    delete_linked_threads: bool = True,
) -> TaskDeletionResult:
    """Delete the Task and cascade to linked Threads when the caller has that authority."""
    engine = getattr(ctx.task_store, "engine", None)
    # Lock before any task row is changed. Concurrent deletions that share a
    # thread must serialize their cascades and keep the same row lock order.
    transaction = (
        resource_transaction(engine, TASK_DELETION_LOCK)
        if engine is not None else nullcontext()
    )
    with transaction:
        return _delete_task(ctx, task_id, actor, execution_lifecycle, delete_linked_threads=delete_linked_threads)


def _delete_task(
    ctx: TaskDeletionContext, task_id: str, actor: Actor,
    execution_lifecycle: Any, *, delete_linked_threads: bool,
) -> TaskDeletionResult:
    try:
        task = ctx.task_store.get_task(task_id)
    except (KeyError, FileNotFoundError) as error:
        raise TaskDeletionError("task_not_found") from error

    actor_user_id = actor.get("userId")
    if not actor.get("isAdmin") and task.get("ownerUserId") != actor_user_id:
        raise TaskDeletionError("task_delete_forbidden")

    if task.get("deletedAt"):
        return {"task": task, "outcome": "already_deleted"}

    related = [task]
    if task.get("isRoutine"):
        for occurrence_id in task.get("occurrenceIds", []):
            try:
                related.append(ctx.task_store.get_task_record(occurrence_id))
            except (KeyError, FileNotFoundError):
                continue
        for record in related:
            if dispatch_claim_active(record) or task_has_active_linked_session(
                ctx.session_store, record, execution_lifecycle=execution_lifecycle
            ):
                raise TaskDeletionError("task_execution_active")

    try:
        deleted = ctx.task_store.delete_task(
            task_id,
            deleted_by=actor_user_id,
            reject_active_claim=True,
            active_linked_session=lambda current: task_has_active_linked_session(
                ctx.session_store, current, execution_lifecycle=execution_lifecycle
            ),
        )
        related = [deleted]
        if task.get("isRoutine"):
            # Reload after locking/deleting the parent: concurrent promotion may
            # have appended an occurrence since the initial read.
            for occurrence_id in deleted.get("occurrenceIds", []):
                try:
                    related.append(ctx.task_store.get_task_record(occurrence_id))
                except (KeyError, FileNotFoundError):
                    continue
            for record in related[1:]:
                ctx.task_store.delete_task(
                    record["id"], deleted_by=actor_user_id, reject_active_claim=True,
                    active_linked_session=lambda current: task_has_active_linked_session(
                        ctx.session_store, current, execution_lifecycle=execution_lifecycle
                    ),
                )
        if delete_linked_threads:
            session_ids = {sid for record in related for sid in record.get("linkedSessionIds", [])}
            _delete_task_threads(ctx, task_id, sorted(session_ids), actor_user_id, execution_lifecycle)
        deleted = ctx.task_store.get_task(task_id)
    except (TaskExecutionActiveError, SessionRunInFlightError) as error:
        raise TaskDeletionError("task_execution_active") from error
    return {"task": deleted, "outcome": "deleted"}


def _delete_task_threads(
    ctx: TaskDeletionContext, task_id: str, session_ids: list[str],
    deleted_by: str | None, execution_lifecycle: Any,
) -> None:
    """Delete linked Threads once their last live Task is deleted."""
    controller = SessionController(ctx.session_store, task_store=ctx.task_store)
    for session_id in session_ids:
        try:
            session = ctx.session_store.get_session_header(session_id)
        except (KeyError, FileNotFoundError):
            continue
        if execution_lifecycle and not execution_lifecycle.status(session)["canDelete"]:
            raise TaskExecutionActiveError(task_id)
        if controller.delete_session(session_id, snapshot=session, deleted_by=deleted_by, preserve_if_linked=True):
            ctx.chat_store.clear_conversation_sessions(session_id)
