"""The engine and tables every ``DatabaseTaskStore`` mixin shares."""

from __future__ import annotations

from collections.abc import Callable
from contextlib import AbstractContextManager
from functools import partial
from typing import TYPE_CHECKING, Any

from ..blob.store import BlobStore
from ..engine import after_store_commit, publish_database_notification
from ..listeners import ChangeListener, thread_activity_key


class TaskStoreState:
    metadata: Any
    tasks: Any
    events: Any
    number_counters: Any
    task_sessions: Any
    task_prerequisites: Any
    engine: Any
    blob_store: BlobStore | None
    emit_automation_events: Any
    _thread_activity_changes: ChangeListener

    def _notify_thread_activity(self, conn: Any, owner: str) -> None:
        key = thread_activity_key(owner)
        changes = self._thread_activity_changes
        publish_database_notification(conn, conn.engine, changes.database_channel, key)
        after_store_commit(conn.engine, partial(changes.fire, key))

    if TYPE_CHECKING:
        # Methods one mixin calls on another, declared so each type-checks alone.
        def task_write_scope(self, task_id: str) -> AbstractContextManager[dict[str, Any]]:
            ...

        def _delete_task_attachments(self, conn: Any, task_id: str) -> None:
            ...

        def _current_snapshot(self, conn: Any, row: Any) -> dict[str, Any]:
            ...

        def _write_snapshot_column(self, conn: Any) -> Any:
            ...

        def _ensure_task_session(self, conn: Any, task_pk: str, session_id: str, timestamp: str) -> None:
            ...

        def _check_prerequisites(self, conn: Any, task: dict[str, Any]) -> None:
            ...

        def _check_project_move(self, conn: Any, task: dict[str, Any]) -> None:
            ...

        def task_dependents(self, task_id: str) -> list[str]:
            ...

        def _replace_prerequisite_rows(self, conn: Any, task_pk: str, prerequisite_ids: list[str]) -> None:
            ...

        def _events_for_task(self, conn: Any, task_pk: str) -> list[dict[str, Any]]:
            ...

        def _hydrate_task(self, task: dict[str, Any]) -> dict[str, Any]:
            ...

        def _lock_session_for_link(self, conn: Any, session_id: str) -> None:
            ...

        def _next_task_number(self, conn: Any, scope: str) -> int:
            ...

        def _task_pk(self, conn: Any, task_id: str, *, lock: bool=False) -> str:
            ...

        def append_event(self, task_id: str, event: dict[str, Any], *, execution_owner: dict[str, Any] | None=None) -> dict[str, Any]:
            ...

        def append_events(self, task_id: str, events: list[dict[str, Any]], *, skip_linked_session_id: str | None=None, reject_active_claim: bool=False, active_linked_session: Callable[[dict[str, Any]], bool] | None=None, execution_owner: dict[str, Any] | None=None) -> dict[str, Any]:
            ...

        def get_task(self, task_id: str) -> dict[str, Any]:
            ...

        def record_activity(self, task_id: str, message: str, payload: dict[str, Any] | None=None, *, execution_owner: dict[str, Any] | None=None) -> dict[str, Any]:
            ...
