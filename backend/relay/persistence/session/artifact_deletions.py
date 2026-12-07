"""Durable cleanup of Thread snapshot objects after the database restore window."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any

from loguru import logger
from sqlalchemy import delete, select, update
from sqlalchemy.dialects.postgresql import insert as postgres_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

from ...core.ids import new_database_id
from ..engine import store_transaction
from ..tables.sessions import artifact_deletions, sessions
from .artifact_blobs import session_blob_prefix
from .state import SessionStoreState


def enqueue_artifact_deletion(conn: Any, session_id: str, deleted_at: datetime) -> None:
    insert = postgres_insert if conn.dialect.name == "postgresql" else sqlite_insert
    conn.execute(
        insert(artifact_deletions)
        .values(session_id=session_id, deleted_at=deleted_at, available_at=deleted_at)
        .on_conflict_do_update(
            index_elements=[artifact_deletions.c.session_id],
            set_={"deleted_at": deleted_at, "available_at": deleted_at, "attempts": 0, "lease_token": None},
            where=artifact_deletions.c.deleted_at < deleted_at,
        )
    )


class SessionArtifactDeletionRows(SessionStoreState):
    def purge_due_artifact_snapshots(
        self, *, retention_days: int, now: datetime | None = None, limit: int = 10,
    ) -> int:
        """Purge committed deletions and retry failures on a later worker tick."""
        if self.blob_store is None:
            return 0
        purged = 0
        for _ in range(limit):
            claimed_at = now or datetime.now(UTC)
            token = new_database_id()
            entries = artifact_deletions.c
            due = (
                (entries.available_at <= claimed_at)
                & (entries.deleted_at <= claimed_at - timedelta(days=retention_days))
                & ~select(sessions.c.id).where(sessions.c.id == entries.session_id).exists()
            )
            with store_transaction(self.engine) as conn:
                candidate = (
                    select(entries.session_id).where(due)
                    .order_by(entries.deleted_at, entries.available_at, entries.session_id).limit(1)
                )
                if conn.dialect.name == "postgresql":
                    candidate = candidate.with_for_update(skip_locked=True)
                claim = conn.execute(
                    update(artifact_deletions)
                    .where(entries.session_id == candidate.scalar_subquery(), due)
                    .values(available_at=claimed_at + timedelta(minutes=5), lease_token=token)
                    .returning(entries.session_id, entries.attempts)
                ).first()
            if claim is None:
                break

            session_id, attempts = claim
            owned = (entries.session_id == session_id) & (entries.lease_token == token)
            try:
                self.blob_store.delete_prefix(session_blob_prefix(session_id))
            except Exception as error:  # noqa: BLE001 - leave the durable work eligible for retry
                logger.warning("Artifact snapshot cleanup failed", session_id=session_id, error=str(error))
                retry_at = (now or datetime.now(UTC)) + timedelta(minutes=2 ** min(attempts, 10))
                with store_transaction(self.engine) as conn:
                    conn.execute(update(artifact_deletions).where(owned).values(
                        available_at=retry_at, attempts=attempts + 1, lease_token=None,
                    ))
            else:
                with store_transaction(self.engine) as conn:
                    result = conn.execute(delete(artifact_deletions).where(owned))
                    purged += result.rowcount
        return purged
