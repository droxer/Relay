"""Bring SQLite development databases through the artifact data migration."""

from __future__ import annotations

from typing import Any

from sqlalchemy import func, select, update
from sqlalchemy.dialects.sqlite import insert

from ..engine import store_transaction
from ..tables.maintenance import maintenance_cursors
from ..tables.sessions import artifact_deletions, artifact_index_batches, sessions, tombstones

_MIGRATION = "sqlite_artifact_storage_lifecycle"


def backfill_sqlite_artifact_storage(engine: Any) -> None:
    with store_transaction(engine) as conn:
        marker = conn.execute(
            insert(maintenance_cursors).values(name=_MIGRATION, updated_at=func.now())
            .on_conflict_do_nothing(index_elements=[maintenance_cursors.c.name])
        )
        if not marker.rowcount:
            return
        conn.execute(
            insert(artifact_deletions).from_select(
                ["session_id", "deleted_at", "available_at"],
                select(tombstones.c.session_id, tombstones.c.deleted_at, tombstones.c.deleted_at)
                .where(~select(sessions.c.id).where(sessions.c.id == tombstones.c.session_id).exists()),
            ).on_conflict_do_nothing(index_elements=[artifact_deletions.c.session_id])
        )
        conn.execute(
            update(artifact_index_batches)
            .where(
                artifact_index_batches.c.status == "indexed",
                func.json_array_length(artifact_index_batches.c["items"]) > 0,
            )
            .values(items=[], lease_token=None, claimed_at=None, last_error=None)
        )
