"""Allow step requests under one Workflow Run reservation.

Revision ID: 20261204_0139
Revises: 20261201_0138
"""

import sqlalchemy as sa
from alembic import op

revision = "20261204_0139"
down_revision = "20261201_0138"
branch_labels = None
depends_on = None

_TABLE = "daemon_run_requests"
_INDEX = "uq_daemon_run_requests_active_session"
_ACTIVE = "status IN ('dispatching', 'finalizing', 'prepared', 'running')"


def _session_index(predicate: str) -> None:
    op.create_index(_INDEX, _TABLE, ["session_id"], unique=True,
                    postgresql_where=sa.text(predicate), sqlite_where=sa.text(predicate))


def upgrade() -> None:
    op.add_column(_TABLE, sa.Column("parent_request_id", sa.Uuid(), nullable=True))
    op.drop_index(_INDEX, table_name=_TABLE)
    _session_index(f"{_ACTIVE} AND parent_request_id IS NULL")


def downgrade() -> None:
    # An active parallel run must settle before changing its request contract.
    if op.get_bind().execute(sa.text(
        f"SELECT 1 FROM {_TABLE} WHERE parent_request_id IS NOT NULL AND {_ACTIVE} LIMIT 1"
    )).scalar():
        raise RuntimeError("Settle active parallel Workflow Runs before downgrade.")
    op.drop_index(_INDEX, table_name=_TABLE)
    _session_index(_ACTIVE)
    op.drop_column(_TABLE, "parent_request_id")
