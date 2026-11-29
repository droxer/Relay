"""The searchable text for each live Issue."""

from typing import Any

from sqlalchemy import Connection, delete, false, select
from sqlalchemy.dialects.postgresql import insert as postgres_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.sql.elements import ColumnElement

from ...core.issue_listing import issue_search_text
from ..tables.tasks import issue_search


def issue_search_matches(task_id: ColumnElement[Any], query: str) -> ColumnElement[bool]:
    # PostgreSQL text cannot carry NUL, so it cannot occur in the index.
    if "\x00" in query:
        return false()
    matches = select(issue_search.c.task_id).where(issue_search.c.search_text.contains(query, autoescape=True))
    return task_id.in_(matches)


def write_issue_search(
    conn: Connection, task_id: str, task: dict[str, Any], *, previous: dict[str, Any] | None = None,
) -> None:
    if task.get("isRoutine") or task.get("deletedAt"):
        if previous is not None and not (previous.get("isRoutine") or previous.get("deletedAt")):
            conn.execute(delete(issue_search).where(issue_search.c.task_id == task_id))
        return
    if previous is not None and all(
        task.get(key) == previous.get(key) for key in ("title", "description", "number", "tags", "isRoutine", "deletedAt")
    ):
        return
    body = issue_search_text(task_id, task.get("number"), task["title"], task.get("description", ""), task.get("tags") or ())
    dialect_insert = postgres_insert if conn.dialect.name == "postgresql" else sqlite_insert
    write = dialect_insert(issue_search).values(task_id=task_id, search_text=body)
    conn.execute(write.on_conflict_do_update(
        index_elements=[issue_search.c.task_id], set_={"search_text": write.excluded.search_text},
        where=issue_search.c.search_text != write.excluded.search_text,
    ))
