"""One durable outbox entry per report, with independent Channel receipts."""
from sqlalchemy import Column, Float, Index, Integer, Table, Text

from alembic import op
from sqlalchemy import JSON, MetaData
from sqlalchemy.dialects.postgresql import JSONB

revision = "20261219_0149"
down_revision = "20261214_0148"
branch_labels = None
depends_on = None
metadata = MetaData()

reports = Table(
    "automation_reports", metadata,
    Column("id", Text, primary_key=True),
    Column("owner", Text, nullable=False),
    Column("project", Text, nullable=False),
    Column("bot", Text, nullable=False),
    Column("routine", Text, nullable=False),
    Column("occurrence", Text, nullable=False),
    Column("kind", Text, nullable=False),
    Column("created", Float, nullable=False),
    Column("due", Float),
    Column("lease", Text),
    Column("state", Text, nullable=False),
    Column("thread", Text),
    Column("body", Text),
    Column("details", JSON().with_variant(JSONB(), "postgresql"), nullable=False),
    Index("ix_report_due", "due"),
    Index("ix_report_history", "routine", "created"),
    Index("ix_report_occurrence", "occurrence", "created"),
    Index("ix_report_thread", "bot", "created"),
)

deliveries = Table(
    "automation_report_deliveries", metadata,
    Column("report", Text, primary_key=True),
    Column("provider", Text, primary_key=True),
    Column("integration", Text, nullable=False),
    Column("destination", JSON().with_variant(JSONB(), "postgresql"), nullable=False),
    Column("state", Text, nullable=False),
    Column("attempt", Integer, nullable=False),
    Column("due", Float),
    Column("message", Text),
    Column("thread", Text),
    Index("ix_report_reply", "integration", "message"),
)

incidents = Table(
    "automation_report_incidents", metadata,
    Column("routine", Text, primary_key=True),
    Column("key", Text, primary_key=True),
    Column("severity", Text, nullable=False),
    Column("notified", Float, nullable=False),
)


def upgrade() -> None:
    metadata.create_all(op.get_bind(), checkfirst=False)


def downgrade() -> None:
    metadata.drop_all(op.get_bind(), checkfirst=False)
