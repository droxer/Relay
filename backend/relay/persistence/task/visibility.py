"""Shared Task filters for lists, dashboards and aggregate queries."""

from typing import Any

from sqlalchemy import or_, select

from ..tables.projects import projects


def live_tasks(table: Any) -> tuple[Any, ...]:
    """Exclude deleted Tasks and legacy orphans before counting or paging."""
    return (
        table.c.deleted_at.is_(None),
        or_(
            table.c.project_id.is_(None),
            select(projects.c.id).where(projects.c.id == table.c.project_id).exists(),
        ),
    )


def live_owned_tasks(table: Any, user_id: str) -> tuple[Any, ...]:
    return (table.c.owner_user_id == user_id, *live_tasks(table))
