"""Add an optional display role to the user profile."""

from alembic import op
from sqlalchemy import Column, Text

revision = "20261226_0152"
down_revision = "20261226_0151"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("users", Column("display_role", Text, nullable=True))


def downgrade() -> None:
    op.drop_column("users", "display_role")
