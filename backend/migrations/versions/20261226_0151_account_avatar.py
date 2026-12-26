"""Store the account's selected portrait."""

from alembic import op
from sqlalchemy import Column, Text

revision = "20261226_0151"
down_revision = "20261219_0150"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("auth_accounts", Column("avatar_preset", Text, nullable=True))


def downgrade() -> None:
    op.drop_column("auth_accounts", "avatar_preset")
