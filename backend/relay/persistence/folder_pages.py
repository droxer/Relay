"""Rank matching records before loading any Task or Thread snapshots."""

from collections.abc import Mapping
from typing import Any

from sqlalchemy import Text, case, cast, func, select

from ..core.listing.windows import FOLDER_SIZE
from .engine import store_transaction
from .tables.sessions import sessions
from .workspace import ThreadListFilter, workspace_thread_scope


def folder_window(
    conn: Any, rows: Any, filters: list[Any], order: list[Any], pages: Mapping[str, int],
) -> tuple[list[str], dict[str, int]]:
    key = func.coalesce(cast(rows.project_id, Text), "none")
    ranked = select(
        rows.id, key.label("folder"), func.count().over(partition_by=key).label("total"),
        func.row_number().over(partition_by=key, order_by=order).label("position"),
    ).where(*filters).subquery()
    page = case(dict(pages), value=ranked.c.folder, else_=1) if pages else 1
    window = conn.execute(select(ranked).where(
        ranked.c.position <= page * FOLDER_SIZE,
    ).order_by(ranked.c.folder, ranked.c.position)).all()
    return [row.id for row in window], {row.folder: row.total for row in window}


def thread_folders(engine: Any, owner: str, pages: Mapping[str, int], filters: ThreadListFilter) -> tuple[list[str], dict[str, int]]:
    rows = sessions.c
    scope = workspace_thread_scope(sessions, owner, thread_filter=filters)
    scope.append(rows.snapshot["archived"].as_boolean().is_not(True))
    with store_transaction(engine) as conn:
        return folder_window(conn, rows, scope, [rows.updated_at.desc(), rows.id.desc()], pages)
