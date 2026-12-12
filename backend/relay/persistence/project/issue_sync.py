"""Durable scan progress and write-back receipts, fenced by a per-scan lease."""

from collections.abc import Callable
from time import time
from typing import Any
from uuid import uuid4

from sqlalchemy import delete, insert, select, update

from ..engine import store_transaction
from ..resource_lock import resource_transaction
from ..tables.auth import users
from ..tables.issue_sync import links, syncs
from ..tables.projects import projects
from ..tables.tasks import tasks


class IssueSyncStore:
    def __init__(self, engine: Any):
        self.engine = engine

    def read(self, project: str) -> dict[str, Any] | None:
        with store_transaction(self.engine) as conn:
            row = conn.execute(select(syncs).where(syncs.c.project_id == project)).mappings().first()
            return dict(row) if row else None

    def enable(self, project: str, owner: str, connection: str, repo: str, repo_id: int) -> bool:
        with resource_transaction(self.engine, f"github-sync:{project}") as conn:
            current = self.read(project)
            if current:
                if (current["owner_id"], current["connection_id"], current["repository_id"]) != (
                    owner, connection, repo_id
                ) or current["repository"].lower() != repo.lower():
                    return False
                conn.execute(update(syncs).where(syncs.c.project_id == project, syncs.c.lease.is_(None))
                             .values(status="active", error=None, due=0))
            else:
                conn.execute(insert(syncs).values(
                    project_id=project, owner_id=owner, connection_id=connection, repository=repo,
                    repository_id=repo_id, status="active", page=1, due=0,
                ))
            return True

    def disable(self, project: str) -> None:
        with resource_transaction(self.engine, f"github-sync:{project}") as conn:
            # SQLite stores may run without foreign key enforcement.
            conn.execute(delete(links).where(links.c.project_id == project))
            conn.execute(delete(syncs).where(syncs.c.project_id == project))

    def due_projects(self) -> list[str]:
        with store_transaction(self.engine) as conn:
            return list(conn.scalars(select(syncs.c.project_id)
                .join(projects, projects.c.id == syncs.c.project_id)
                .join(users, users.c.id == syncs.c.owner_id)
                .where(syncs.c.status != "paused", syncs.c.due <= time(),
                       projects.c.archived_at.is_(None), projects.c.enabled.is_(True),
                       projects.c.owner_user_id == syncs.c.owner_id, users.c.deleted_at.is_(None))
                .order_by(syncs.c.due).limit(50)))

    def claim(self, project: str) -> dict[str, Any] | None:
        with store_transaction(self.engine) as conn:
            row = conn.execute(update(syncs).where(
                syncs.c.project_id == project, syncs.c.due <= time(), syncs.c.status != "paused",
            ).values(lease=str(uuid4()), due=time() + 300).returning(syncs)).mappings().first()
            return dict(row) if row else None

    def finish(self, lease: str, *, status: str = "active", error: str | None = None, **progress: Any) -> None:
        with store_transaction(self.engine) as conn:
            conn.execute(update(syncs).where(syncs.c.lease == lease).values(
                lease=None, due=time() + (60 if status == "active" else 120),
                status=status, error=error, **progress,
            ))

    def bind(self, project: str, lease: str, number: int, create: Callable[[], dict[str, Any]]) -> None:
        # Task creation joins this transaction. A crash cannot leave an automatic
        # Task indistinguishable from a manual import.
        with resource_transaction(self.engine, f"github-sync:{project}") as conn:
            current = self.read(project)
            if not current or current["lease"] != lease:
                return
            if conn.scalar(select(links.c.task_id).where(links.c.project_id == project, links.c.number == number)):
                return
            task = create()
            conn.execute(insert(links).values(project_id=project, number=number, task_id=task["id"], closed=False))

    def pending(self, project: str, lease: str) -> list[int]:
        with store_transaction(self.engine) as conn:
            return list(conn.scalars(select(links.c.number)
                .join(tasks, tasks.c.id == links.c.task_id)
                .join(syncs, syncs.c.project_id == links.c.project_id)
                .where(links.c.project_id == project, syncs.c.lease == lease, links.c.closed.is_(False),
                       tasks.c.status == "done", tasks.c.project_id == project, tasks.c.deleted_at.is_(None))
                .order_by(links.c.number).limit(10)))

    def acknowledge(self, project: str, lease: str, number: int) -> None:
        with store_transaction(self.engine) as conn:
            conn.execute(update(links).where(
                links.c.project_id == project, links.c.number == number,
                links.c.project_id.in_(select(syncs.c.project_id).where(syncs.c.lease == lease)),
            ).values(closed=True))
