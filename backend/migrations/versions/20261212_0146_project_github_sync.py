"""Project authorization and the exact Tasks eligible for GitHub write-back."""

from sqlalchemy import BigInteger, Boolean, Column, Float, ForeignKey, Integer, Table, Text

from alembic import op
from sqlalchemy import MetaData, Uuid

revision = "20261212_0146"
down_revision = "20261210_0145"
branch_labels = None
depends_on = None


def entity_uuid_type():
    return Uuid(as_uuid=False).with_variant(Text(), "sqlite")


metadata = MetaData()
for name in ("projects", "tasks"):
    Table(name, metadata, Column("id", entity_uuid_type(), primary_key=True))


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


def upgrade() -> None:
    syncs.create(op.get_bind(), checkfirst=True)
    links.create(op.get_bind(), checkfirst=True)


def downgrade() -> None:
    links.drop(op.get_bind())
    syncs.drop(op.get_bind())
