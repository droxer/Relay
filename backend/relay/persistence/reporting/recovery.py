"""Fence recovery against the Task log, independent of the report lease."""
from typing import Any

from sqlalchemy import select

from ..tables.tasks import events


def superseded(conn: Any, task_id: str, sequence: int, *, notice: bool = False) -> bool:
    # Metadata edits invalidate intervention authority. A private notice can
    # still use the current title until a later transition replaces the failure.
    ignored = ["task.activity", "task.dispatch_outcome", "task.dispatch_released", "task.dispatch_retry_cleared"]
    if notice:
        ignored.append("task.updated")
    return bool(conn.scalar(select(events.c.id).where(
        events.c.task_id == task_id, events.c.sequence >= sequence, events.c.type.not_in(ignored),
    ).limit(1)))


def retry_used(conn: Any, task_id: str) -> bool:
    return bool(conn.scalar(select(events.c.id).where(
        events.c.task_id == task_id, events.c.type == "task.activity",
        events.c.payload["activity"]["recoveryAction"].as_string() == "retry",
    ).limit(1)))
