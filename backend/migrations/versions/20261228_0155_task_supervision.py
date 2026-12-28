"""Durable supervision checkpoint and reconciliation deadline per Task."""
from alembic import op
from sqlalchemy import Column, Float, Index, Integer, MetaData, Table, Text

revision = "20261228_0155"
down_revision = "20261228_0154"
branch_labels = None
depends_on = None
metadata = MetaData()

supervision = Table(
    "task_supervision", metadata,
    Column("task", Text, primary_key=True),
    Column("project", Text, nullable=False),
    Column("owner", Text, nullable=False),
    Column("bot", Text, nullable=False),
    Column("subscription", Text, nullable=False),
    Column("sequence", Integer, nullable=False),
    Column("revision", Integer, nullable=False),
    Column("phase", Text, nullable=False),
    Column("due", Float),
    Column("question", Text),
    Column("advice", Text),
    Index("ix_task_supervision_due", "due"),
    Index("ix_task_supervision_project", "project"),
)


def upgrade() -> None:
    supervision.create(op.get_bind())


def downgrade() -> None:
    supervision.drop(op.get_bind())
