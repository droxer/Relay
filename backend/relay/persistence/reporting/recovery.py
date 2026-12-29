"""Fence recovery against the Task log, independent of the report lease."""
from typing import Any

from sqlalchemy import select

from ..tables.tasks import events


def superseded(conn: Any, task_id: str, sequence: int) -> bool:
    # The controller appends Activity and dispatch bookkeeping after the status.
    # Any other edit, including a second block with the same cause, supersedes it.
    return bool(conn.scalar(select(events.c.id).where(
        events.c.task_id == task_id, events.c.sequence >= sequence,
        events.c.type.not_in(("task.activity", "task.dispatch_outcome", "task.dispatch_released", "task.dispatch_retry_cleared")),
    ).limit(1)))


def retry_used(conn: Any, task_id: str) -> bool:
    return bool(conn.scalar(select(events.c.id).where(
        events.c.task_id == task_id, events.c.type == "task.activity",
        events.c.payload["activity"]["recoveryAction"].as_string() == "retry",
    ).limit(1)))
