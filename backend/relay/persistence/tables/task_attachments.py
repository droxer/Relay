"""Private inputs staged by an account and bound to a Task."""

from sqlalchemy import BigInteger, Column, DateTime, ForeignKey, Index, LargeBinary, Table, Text

from ..sql import database_id_column, entity_uuid_type, metadata

task_attachments = Table(
    "task_attachments",
    metadata,
    database_id_column(),
    Column("owner_user_id", Text, nullable=False),
    Column("task_id", entity_uuid_type(), ForeignKey("tasks.id", ondelete="CASCADE")),
    Column("filename", Text, nullable=False),
    Column("media_type", Text, nullable=False),
    Column("byte_size", BigInteger, nullable=False),
    Column("sha256", Text, nullable=False),
    Column("blob_key", Text),
    Column("content", LargeBinary),
    Column("created_at", DateTime(timezone=True), nullable=False),
    Index("ix_task_attachments_task", "task_id"),
    Index("ix_task_attachments_created", "created_at"),
)
