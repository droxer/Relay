"""Transactional attachment binding and private Task input storage."""

from __future__ import annotations

import hashlib
import hmac
from datetime import UTC, datetime, timedelta
from functools import partial
from typing import Any

from loguru import logger
from sqlalchemy import delete, insert, select, update

from ...core.ids import new_database_id
from ...core.task_attachments import TaskAttachment, TaskAttachmentError, validate_task_attachment
from ..engine import after_store_commit, store_transaction
from ..events import relay_task_event
from ..sql import names_no_uuid_row
from ..tables.task_attachments import task_attachments
from .state import TaskStoreState

_STAGING_LIFETIME = timedelta(days=1)


def _metadata(row: Any) -> TaskAttachment:
    return {
        "id": row["id"], "filename": row["filename"], "mediaType": row["media_type"],
        "bytes": row["byte_size"], "sha256": row["sha256"],
    }


class TaskAttachmentRows(TaskStoreState):
    def stage_task_attachment(self, owner: str, filename: str, content: bytes, content_type: str) -> TaskAttachment:
        filename, media_type = validate_task_attachment(filename, content, content_type)
        self._prune_staged_task_attachments()
        attachment_id = new_database_id()
        blob_store = self.blob_store
        key = f"task-attachments/{attachment_id}" if blob_store else None
        row = {
            "id": attachment_id, "owner_user_id": owner, "filename": filename, "media_type": media_type,
            "byte_size": len(content), "sha256": hashlib.sha256(content).hexdigest(),
            "blob_key": key, "content": None if key else content, "created_at": datetime.now(UTC),
        }
        try:
            if blob_store and key:
                blob_store.put(key, content, content_type=media_type)
            with store_transaction(self.engine) as conn:
                conn.execute(insert(task_attachments).values(**row))
        except Exception:  # noqa: BLE001 - compensate a blob write if its metadata cannot be committed
            if key:
                self._delete_task_attachment_blob(key)
            raise
        return _metadata(row)

    def set_task_attachments(self, task_id: str, owner: str, ids: tuple[str, ...]) -> dict[str, Any]:
        columns = task_attachments.c
        cutoff = datetime.now(UTC) - _STAGING_LIFETIME
        with store_transaction(self.engine) as conn, self.task_write_scope(task_id) as task:
            if task.get("deletedAt") or task.get("ownerUserId") != owner:
                raise TaskAttachmentError("Attachments are unavailable for this Task.")
            if task.get("isRoutine") or task.get("sourceRoutineId"):
                raise TaskAttachmentError("Attachments are available for Tasks created outside Automations.")
            current = task.get("attachments", [])
            if ids == tuple(item["id"] for item in current):
                return self.get_task(task_id)
            bound: dict[str, TaskAttachment] = {}
            # Different Tasks can claim overlapping staged files in opposite order.
            for attachment_id in sorted(ids):
                row = conn.execute(
                    update(task_attachments).where(
                        columns.id == attachment_id,
                        columns.owner_user_id == owner,
                        (columns.task_id == task_id) | (columns.task_id.is_(None) & (columns.created_at >= cutoff)),
                    ).values(task_id=task_id).returning(
                        columns.id, columns.filename, columns.media_type, columns.byte_size, columns.sha256,
                    )
                ).mappings().first()
                if row is None:
                    raise TaskAttachmentError("An attachment is unavailable for this Task.")
                bound[attachment_id] = _metadata(row)
            self.append_event(task_id, relay_task_event("task.attachments_set", task_id, {
                "attachments": [bound[attachment_id] for attachment_id in ids],
            }))
            return self.get_task(task_id)

    def task_attachment_digest(self, task_id: str, attachment_id: str) -> str | None:
        if names_no_uuid_row(self.engine, attachment_id) or names_no_uuid_row(self.engine, task_id):
            return None
        columns = task_attachments.c
        with store_transaction(self.engine) as conn:
            return conn.scalar(select(columns.sha256).where(columns.id == attachment_id, columns.task_id == task_id))

    def read_task_attachment(self, task_id: str, attachment_id: str) -> tuple[TaskAttachment, bytes] | None:
        if names_no_uuid_row(self.engine, attachment_id) or names_no_uuid_row(self.engine, task_id):
            return None
        columns = task_attachments.c
        with store_transaction(self.engine) as conn:
            row = conn.execute(select(task_attachments).where(
                columns.id == attachment_id, columns.task_id == task_id,
            )).mappings().first()
        if row is None:
            return None
        content = self.blob_store.get(row["blob_key"]) if row["blob_key"] and self.blob_store else row["content"]
        if content is None or len(content) != row["byte_size"] or not hmac.compare_digest(
            hashlib.sha256(content).hexdigest(), row["sha256"],
        ):
            return None
        return _metadata(row), content

    def _delete_task_attachments(self, conn: Any, task_id: str) -> None:
        columns = task_attachments.c
        keys = conn.scalars(delete(task_attachments).where(columns.task_id == task_id).returning(columns.blob_key))
        self._remove_blobs_after_commit(keys)

    def _prune_staged_task_attachments(self) -> None:
        columns = task_attachments.c
        cutoff = datetime.now(UTC) - _STAGING_LIFETIME
        expired = select(columns.id).where(
            columns.task_id.is_(None), columns.created_at < cutoff,
        ).order_by(columns.created_at).limit(100).with_for_update(skip_locked=True)
        with store_transaction(self.engine) as conn:
            keys = conn.scalars(delete(task_attachments).where(
                columns.id.in_(expired), columns.task_id.is_(None),
            ).returning(columns.blob_key))
            self._remove_blobs_after_commit(keys)

    def _remove_blobs_after_commit(self, keys: Any) -> None:
        for key in keys:
            if key:
                after_store_commit(self.engine, partial(self._delete_task_attachment_blob, key))

    def _delete_task_attachment_blob(self, key: str) -> None:
        if self.blob_store:
            try:
                self.blob_store.delete(key)
            except Exception as error:  # noqa: BLE001 - database cleanup has committed
                logger.warning("Could not remove Task attachment blob", blob_key=key, error=str(error))
