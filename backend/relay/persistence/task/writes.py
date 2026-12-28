"""Creating tasks and appending their events under the per-task write scope.

A mixin of ``DatabaseTaskStore``; it shares the store's engine and tables
(declared on ``TaskStoreState``) and is not used on its own.
"""

from __future__ import annotations

import time
from collections.abc import Callable
from contextlib import contextmanager
from functools import partial
from typing import Any
from loguru import logger
from sqlalchemy import (
    and_,
    delete,
    insert,
    select,
    text,
    update,
)
from sqlalchemy.exc import IntegrityError
from ..sql import names_no_uuid_row
from ...core.ids import new_relay_id
from ...notifications.rules import task_notification_rows
from ..reporting.outbox import record_transition
from ..reporting.supervision import admission, checkpoint
from ..automation.store import insert_outbox_rows, task_outbox_rows
from ..notification.store import insert_notification_rows
from .flow import wip_count_query, user_wip_limit
from .occurrence_number import project_automation_occurrences
from .reducer import materialize_task_events, recorded_occurrence_ids
from ...core.ids import new_database_id, now_iso
from ..events import relay_task_event
from ..engine import after_store_commit, publish_database_notification, store_transaction
from ..listeners import thread_activity_key
from ..resource_lock import resource_transaction
from ...tasks.execution import prepare_execution_events
from .numbering import number_task_events
from .issue_search import write_issue_search
from ...tasks.flow import flow_scope, needs_wip_admission
from ...tasks.prerequisites import PREREQUISITES_EVENT
from .rules import _HYDRATE_TASK_WRITES, _TaskWriteConflict, TaskAlreadyImportedError, apply_task_events
from ...tasks.claims import TaskExecutionActiveError, dispatch_claim_active
from .events import (
    task_creation_events,
    task_update_events,
    validate_project_move_events,
)
from .rows import (
    compact_task_snapshot,
    task_event_to_row,
    task_snapshot_without_occurrences,
    task_to_row,
)
from .state import TaskStoreState


class TaskWriteRows(TaskStoreState):
    @contextmanager
    def task_write_scope(self, task_id: str):
        with store_transaction(self.engine) as conn:
            if self.engine.dialect.name == "sqlite":
                conn.execute(
                    update(self.tasks)
                    .where(self.tasks.c.id == task_id)
                    .values(version=self.tasks.c.version)
                )
            self._task_pk(conn, task_id, lock=True)
            if _HYDRATE_TASK_WRITES.get():
                yield self.get_task(task_id)
            else:
                row = (
                    conn.execute(
                        select(
                            self.tasks.c.id, self._write_snapshot_column(conn), self.tasks.c.version
                        ).where(self.tasks.c.id == task_id)
                    )
                    .mappings()
                    .one()
                )
                yield self._current_snapshot(conn, row)

    def create_task(self, payload: dict[str, Any]) -> dict[str, Any]:
        for attempt in range(3):
            try:
                return self._create_task_once(payload)
            except IntegrityError:
                # A concurrent create took this scope's next number.
                if attempt == 2:
                    raise
                time.sleep(0.01 * (attempt + 1))
        raise RuntimeError("unreachable")

    def _next_task_number(self, conn: Any, scope: str) -> int:
        if self.engine.dialect.name == "postgresql":
            conn.execute(
                text("SELECT pg_advisory_xact_lock(hashtextextended(:scope, 4127730619))"),
                {"scope": scope},
            )
        # A counter, not max(live numbers): a number a task moved away from
        # stays spent.
        number = conn.scalar(
            update(self.number_counters)
            .where(self.number_counters.c.scope == scope)
            .values(last_number=self.number_counters.c.last_number + 1)
            .returning(self.number_counters.c.last_number)
        )
        if number is None:
            number = 1
            conn.execute(
                insert(self.number_counters).values(scope=scope, last_number=number)
            )
        return int(number)

    def _create_task_once(self, payload: dict[str, Any]) -> dict[str, Any]:
        task_id = new_database_id()
        logger.debug(
            "Creating database task", task_id=task_id, title=payload.get("title")
        )
        ref = (payload.get("externalSource") or {}).get("ref")
        project_id = payload.get("projectId")
        destination = f"project:{project_id}" if project_id else f"user:{payload.get('ownerUserId')}"
        transaction = (
            resource_transaction(self.engine, f"task-import:{destination}:{ref}")
            if ref else store_transaction(self.engine)
        )
        with transaction as conn:
            if ref:
                scope = (
                    self.tasks.c.project_id == project_id if project_id else and_(
                        self.tasks.c.project_id.is_(None),
                        self.tasks.c.owner_user_id == payload.get("ownerUserId"),
                    )
                )
                existing_id = conn.scalar(select(self.tasks.c.id).where(
                    self.tasks.c.external_ref == ref,
                    self.tasks.c.deleted_at.is_(None),
                    scope,
                ))
                if existing_id:
                    raise TaskAlreadyImportedError(existing_id)
            events = number_task_events(
                task_creation_events(task_id, payload),
                partial(self._next_task_number, conn),
            )
            task = materialize_task_events(events)
            admitted = admission(conn, task, events, creating=True)
            if admitted is not events:
                events = admitted
                task = materialize_task_events(events)
            task_row = task_to_row(task, version=len(events))
            conn.execute(insert(self.tasks).values(**task_row))
            write_issue_search(conn, task_row["id"], task)
            checkpoint(conn, {}, task, events, len(events))
            for sequence, event in enumerate(events):
                conn.execute(
                    insert(self.events).values(
                        **task_event_to_row(task_row["id"], sequence, event)
                    )
                )
            if self.emit_automation_events:
                insert_outbox_rows(conn, task_outbox_rows(None, task))
        return task

    def append_event(self, task_id: str, event: dict[str, Any], *, execution_owner: dict[str, Any] | None = None) -> dict[str, Any]:
        return self.append_events(task_id, [event], execution_owner=execution_owner)

    def append_events(
        self,
        task_id: str,
        events: list[dict[str, Any]],
        *,
        skip_linked_session_id: str | None = None,
        reject_active_claim: bool = False,
        active_linked_session: Callable[[dict[str, Any]], bool] | None = None,
        execution_owner: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        for attempt in range(3):
            try:
                task = self._append_events_once(
                    task_id,
                    events,
                    skip_linked_session_id=skip_linked_session_id,
                    reject_active_claim=reject_active_claim,
                    active_linked_session=active_linked_session,
                    execution_owner=execution_owner,
                )
                return self._hydrate_task(task) if _HYDRATE_TASK_WRITES.get() else task
            except (IntegrityError, _TaskWriteConflict):
                if attempt == 2:
                    raise
                time.sleep(0.01 * (attempt + 1))
        raise RuntimeError("unreachable")

    def _append_events_once(
        self,
        task_id: str,
        events: list[dict[str, Any]],
        *,
        skip_linked_session_id: str | None = None,
        reject_active_claim: bool = False,
        active_linked_session: Callable[[dict[str, Any]], bool] | None = None,
        execution_owner: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        with store_transaction(self.engine) as conn:
            # Acquire SQLite's writer lock before reading. PostgreSQL locks
            # only this row; WIP admission later locks the destination scope.
            if self.engine.dialect.name == "sqlite":
                conn.execute(
                    update(self.tasks)
                    .where(self.tasks.c.id == task_id)
                    .values(version=self.tasks.c.version)
                )
            if skip_linked_session_id:
                self._lock_session_for_link(conn, skip_linked_session_id)
            row = (
                conn.execute(
                    select(self.tasks.c.id, self._write_snapshot_column(conn), self.tasks.c.version)
                    .where(self.tasks.c.id == task_id)
                    .with_for_update()
                )
                .mappings()
                .first()
            )
            if not row:
                raise KeyError(task_id)
            task_pk = row["id"]
            current = self._current_snapshot(conn, row)
            sequence = int(current["eventCount"])
            events = prepare_execution_events(current, events, execution_owner)
            if not events:
                return current
            events = admission(conn, current, events)
            deleting = any(event.get("type") == "task.deleted" for event in events)
            if deleting and current.get("deletedAt"):
                return current
            if skip_linked_session_id and current.get("deletedAt"):
                return current
            if reject_active_claim and dispatch_claim_active(current):
                raise TaskExecutionActiveError("task_execution_active")
            if active_linked_session and active_linked_session(current):
                raise TaskExecutionActiveError("task_execution_active")
            if skip_linked_session_id and skip_linked_session_id in current.get(
                "linkedSessionIds", []
            ):
                return current
            validate_project_move_events(current, events)
            if any(event.get("type") == "task.project_set" for event in events):
                self._check_project_move(conn, current)
            events = number_task_events(events, partial(self._next_task_number, conn))
            task = apply_task_events(current, events, version=sequence)
            if (current.get("externalSource") or {}).get("synced") and any(
                task.get(key) != current.get(key) for key in ("title", "description", "tags", "externalSource")
            ):
                raise ValueError("github_issue_read_only")
            if any(event.get("type") == PREREQUISITES_EVENT for event in events):
                self._check_prerequisites(conn, task)
            if needs_wip_admission(current, task):
                if self.engine.dialect.name == "postgresql":
                    conn.execute(
                        text(
                            "SELECT pg_advisory_xact_lock(hashtextextended(:scope, 7265193401))"
                        ),
                        {"scope": flow_scope(task)},
                    )
                count = conn.scalar(wip_count_query(flow_scope(task), exclude_task_id=task_pk))
                if count >= user_wip_limit(conn, flow_scope(task)):
                    raise ValueError(
                        "task_wip_limit: Finish existing work before starting another task."
                    )
            claimed = conn.execute(
                update(self.tasks)
                .where(
                    self.tasks.c.id == task_pk,
                    self.tasks.c.version == sequence,
                )
                .values(
                    **task_to_row(
                        task,
                        version=sequence + len(events),
                        database_id=task_pk,
                    )
                )
            )
            if claimed.rowcount != 1:
                raise _TaskWriteConflict(task_id)
            if deleting:
                self._delete_task_attachments(conn, task_pk)
            write_issue_search(conn, task_pk, task, previous=row["snapshot"] or {})
            occurrence_ids = {
                key for event in events if event.get("type") == "task.occurrence_created"
                and isinstance(key := event.get("occurrenceId"), str) and not names_no_uuid_row(self.engine, key)
            }
            if occurrence_ids and task.get("isRoutine"):
                conn.execute(update(self.tasks).where(
                    self.tasks.c.id.in_(occurrence_ids),
                    self.tasks.c.owner_user_id == task.get("ownerUserId"),
                    self.tasks.c.automation_id.is_(None),
                ).values(automation_id=task_pk))
            for offset, event in enumerate(events):
                conn.execute(
                    insert(self.events).values(
                        **task_event_to_row(task_pk, sequence + offset, event)
                    )
                )
                if event.get("type") == "task.session_linked":
                    self._ensure_task_session(
                        conn, task_pk, event["sessionId"], event["timestamp"]
                    )
                elif event.get("type") == PREREQUISITES_EVENT:
                    self._replace_prerequisite_rows(
                        conn, task_pk, list(task.get("prerequisiteTaskIds") or [])
                    )
                elif event.get("type") == "task.session_unlinked":
                    conn.execute(
                        delete(self.task_sessions)
                        .where(self.task_sessions.c.task_id == task_pk)
                        .where(self.task_sessions.c.session_id == event["sessionId"])
                    )
            if occurrence_ids or any(event.get("type") == "task.occurrence_created" for event in events):
                project_automation_occurrences(conn, task_pk)
            if self.emit_automation_events:
                insert_outbox_rows(conn, task_outbox_rows(current, task))
            checkpoint(conn, current, task, events, sequence + len(events))
            record_transition(conn, current, task)
            insert_notification_rows(conn, task_notification_rows(current, task, events))
            if (owner := task.get("ownerUserId")) and (
                task.get("linkedSessionIds") != current.get("linkedSessionIds")
                or task.get("status") != current.get("status")
                or task.get("deletedAt") != current.get("deletedAt")
            ):
                key = thread_activity_key(owner)
                changes = self._thread_activity_changes
                publish_database_notification(conn, self.engine, changes.database_channel, key)
                after_store_commit(self.engine, partial(changes.fire, key))
        logger.debug(
            "Database task events appended",
            task_id=task_id,
            event_types=[event.get("type") for event in events],
        )
        return task

    def _write_snapshot_column(self, conn: Any) -> Any:
        return task_snapshot_without_occurrences(self.tasks.c.snapshot, conn.dialect.name).label("snapshot")

    def _current_snapshot(self, conn: Any, row: Any) -> dict[str, Any]:
        task_pk = row["id"]
        sequence = int(row["version"] or 0)
        current = row["snapshot"] or {}
        snapshot_events = current.get("events")
        if snapshot_events or current.get("eventCount") != sequence:
            history = self._events_for_task(conn, task_pk)
            if not history and snapshot_events:
                current = self._restore_task_event_rows(conn, task_pk, sequence, snapshot_events)
            else:
                current = compact_task_snapshot(materialize_task_events(history), event_count=sequence)
        # Execution ownership remains an authoritative event fact even if
        # an older writer omitted it from the snapshot.
        owner_event = conn.scalar(
            select(self.events.c.payload)
            .where(
                self.events.c.task_id == task_pk,
                self.events.c.type == "task.execution.claimed",
            )
            .order_by(self.events.c.sequence.desc())
            .limit(1)
        )
        current = dict(current)
        current.pop("executionOwner", None)
        if owner_event:
            current["executionOwner"] = {
                "requestId": owner_event["requestId"],
                "revision": owner_event["revision"],
            }
        return current

    def _restore_task_event_rows(
        self, conn: Any, task_pk: str, version: int, history: list[dict[str, Any]],
    ) -> dict[str, Any]:
        # The Task write transaction also owns the repair. Keep cursor positions
        # by assigning event rows in the original order, and keep the revision monotonic.
        version = max(version, len(history))
        snapshot = compact_task_snapshot(materialize_task_events(history), event_count=version)
        conn.execute(insert(self.events), [
            task_event_to_row(task_pk, sequence, event) for sequence, event in enumerate(history)
        ])
        conn.execute(update(self.tasks).where(self.tasks.c.id == task_pk).values(snapshot=snapshot, version=version))
        return snapshot

    def _hydrate_task(self, task: dict[str, Any]) -> dict[str, Any]:
        with store_transaction(self.engine) as conn:
            events = list(
                conn.execute(
                    select(self.events.c.payload)
                    .where(
                        self.events.c.task_id == task["id"],
                        self.events.c.sequence < int(task.get("eventCount") or 0),
                    )
                    .order_by(self.events.c.sequence)
                ).scalars()
            )
        return {
            **{
                k: v
                for k, v in task.items()
                if k not in {"eventCount", "activityCount", "lastActivity"}
            },
            "events": events,
            "activity": [e["activity"] for e in events if e["type"] == "task.activity"],
            "occurrenceIds": recorded_occurrence_ids(events),
        }

    def delete_task(
        self,
        task_id: str,
        *,
        deleted_by: str | None = None,
        reject_active_claim: bool = False,
        active_linked_session: Callable[[dict[str, Any]], bool] | None = None,
    ) -> dict[str, Any]:
        task = self.get_task(task_id)
        if task.get("deletedAt"):
            return task
        logger.info("Database task deleted", task_id=task_id, deleted_by=deleted_by)
        return self.append_events(
            task_id,
            [
                relay_task_event(
                    "task.deleted",
                    task_id,
                    {"actorUserId": deleted_by} if deleted_by else {},
                )
            ],
            reject_active_claim=reject_active_claim,
            active_linked_session=active_linked_session,
        )

    def update_task(
        self,
        task_id: str,
        payload: dict[str, Any],
        *,
        assignment: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        return self.append_events(
            task_id,
            task_update_events(task_id, payload, assignment=assignment),
        )

    def update_task_if_not_dispatching(
        self,
        task_id: str,
        payload: dict[str, Any],
        *,
        assignment: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        return self.append_events(
            task_id,
            task_update_events(task_id, payload, assignment=assignment),
            reject_active_claim=True,
        )

    def record_activity(
        self, task_id: str, message: str, payload: dict[str, Any] | None = None,
        *, execution_owner: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        extras = payload or {}
        logger.debug(
            "Database task activity recorded", task_id=task_id, message=message
        )
        return self.append_event(
            task_id,
            relay_task_event(
                "task.activity",
                task_id,
                {
                    "activity": {
                        "id": new_relay_id("act"),
                        "createdAt": now_iso(),
                        "message": message,
                        **({"agent": extras["agent"]} if extras.get("agent") else {}),
                        **(
                            {"sessionId": extras["sessionId"]}
                            if extras.get("sessionId")
                            else {}
                        ),
                    }
                },
            ),
            execution_owner=execution_owner,
        )

    def _events_for_task(self, conn: Any, task_pk: str) -> list[dict[str, Any]]:
        rows = (
            conn.execute(
                select(self.events.c.payload)
                .where(self.events.c.task_id == task_pk)
                .order_by(self.events.c.sequence)
            )
            .mappings()
            .all()
        )
        return [row["payload"] for row in rows]
