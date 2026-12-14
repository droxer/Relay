"""Track scoped Connection activity and claim due automation polls."""

import sqlalchemy as sa
from alembic import op

revision = "20261214_0148"
down_revision = "20261213_0147"
branch_labels = None
depends_on = None
TABLE = "service_connection_grants"


def upgrade() -> None:
    op.add_column(TABLE, sa.Column("last_used_at", sa.Text()))
    op.add_column(TABLE, sa.Column("last_result", sa.Text()))
    op.add_column(TABLE, sa.Column("poll_due", sa.Float()))
    op.add_column(TABLE, sa.Column("poll_state", sa.JSON().with_variant(sa.dialects.postgresql.JSONB(), "postgresql")))
    op.create_index("ix_connection_poll_due", TABLE, ["poll_due"])


def downgrade() -> None:
    op.drop_index("ix_connection_poll_due", table_name=TABLE)
    for name in ("last_used_at", "last_result", "poll_due", "poll_state"):
        op.drop_column(TABLE, name)
