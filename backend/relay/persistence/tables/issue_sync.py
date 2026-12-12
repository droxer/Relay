"""Project authorization and the exact Tasks eligible for GitHub write-back."""

from sqlalchemy import BigInteger, Boolean, Column, Float, ForeignKey, Integer, Table, Text

from ..sql import entity_uuid_type, metadata

syncs = Table(
    "project_github_syncs", metadata,
    Column("project_id", entity_uuid_type(), ForeignKey("projects.id", ondelete="CASCADE"), primary_key=True),
    Column("owner_id", entity_uuid_type(), nullable=False),
    Column("connection_id", Text, nullable=False),
    Column("repository", Text, nullable=False),
    Column("repository_id", BigInteger, nullable=False),
    Column("status", Text, nullable=False),
    Column("error", Text),
    Column("last_sync", Text),
    Column("scan_started", Text),
    Column("page", Integer, nullable=False),
    Column("lease", Text),
    Column("due", Float, nullable=False),
)

links = Table(
    "project_github_issue_links", metadata,
    Column("project_id", entity_uuid_type(), ForeignKey("project_github_syncs.project_id", ondelete="CASCADE"),
           primary_key=True),
    Column("number", BigInteger, primary_key=True),
    Column("task_id", entity_uuid_type(), ForeignKey("tasks.id", ondelete="CASCADE"), nullable=False, unique=True),
    Column("closed", Boolean, nullable=False),
)
