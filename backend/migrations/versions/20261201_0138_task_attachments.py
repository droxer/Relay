"""Private Task inputs.

Revision ID: 20261201_0138
Revises: 20261129_0137
"""

import sqlalchemy as sa
from alembic import op

revision = "20261201_0138"
down_revision = "20261129_0137"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "task_attachments",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("owner_user_id", sa.Text(), nullable=False),
        sa.Column("task_id", sa.Uuid(), sa.ForeignKey("tasks.id", ondelete="CASCADE")),
        sa.Column("filename", sa.Text(), nullable=False),
        sa.Column("media_type", sa.Text(), nullable=False),
        sa.Column("byte_size", sa.BigInteger(), nullable=False),
        sa.Column("sha256", sa.Text(), nullable=False),
        sa.Column("blob_key", sa.Text()),
        sa.Column("content", sa.LargeBinary()),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_task_attachments_task", "task_attachments", ["task_id"])
    op.create_index("ix_task_attachments_created", "task_attachments", ["created_at"])


def downgrade() -> None:
    op.drop_table("task_attachments")
