"""Allow administrators to override the deployment retention policy."""

from alembic import op
from sqlalchemy import Column, Integer, text

revision = "20261226_0153"
down_revision = "20261226_0152"
branch_labels = None
depends_on = None


INDEX = "ix_session_events_pending_retention"
PENDING = "type = 'agent.completed' AND payload ->> 'retentionApplied' IS NULL"


def upgrade() -> None:
    if op.get_bind().dialect.name == "postgresql":
        # Build first so an interrupted concurrent operation can be retried
        # without committing the new settings column ahead of the revision.
        with op.get_context().autocommit_block():
            op.execute(f"DROP INDEX CONCURRENTLY IF EXISTS {INDEX}")
            op.execute(
                f"CREATE INDEX CONCURRENTLY {INDEX} ON session_events "
                f"(timestamp, session_id, sequence) WHERE {PENDING}"
            )
    else:
        op.create_index(INDEX, "session_events", ["timestamp", "session_id", "sequence"], sqlite_where=text(PENDING))
    op.add_column("org_settings", Column("output_retention_days", Integer))


def downgrade() -> None:
    if op.get_bind().dialect.name == "postgresql":
        with op.get_context().autocommit_block():
            op.execute(f"DROP INDEX CONCURRENTLY IF EXISTS {INDEX}")
    else:
        op.drop_index(INDEX, table_name="session_events")
    op.execute("UPDATE maintenance_cursors SET position = NULL WHERE name = 'session_output_compaction'")
    op.drop_column("org_settings", "output_retention_days")
