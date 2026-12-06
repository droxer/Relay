"""Negotiate generation-bound retirement of acknowledged daemon receipts.

Revision ID: 20261206_0142
Revises: 20261206_0141
"""

import sqlalchemy as sa
from alembic import op

revision = "20261206_0142"
down_revision = "20261206_0141"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("daemon_report_receipts", sa.Column("release_token", sa.Uuid(as_uuid=False), nullable=True))


def downgrade() -> None:
    op.drop_column("daemon_report_receipts", "release_token")
