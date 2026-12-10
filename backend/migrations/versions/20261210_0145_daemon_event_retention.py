"""Replace the PostgreSQL daemon event timestamp index for retention cleanup."""

from alembic import op
import sqlalchemy as sa

revision = "20261210_0145"
down_revision = "20261209_0144"
branch_labels = None
depends_on = None

_RETENTION_INDEX = "ix_daemon_events_retention"
_TIMESTAMP_INDEX = "ix_daemon_events_timestamp"
_PREDICATE = (
    "type LIKE 'daemon.command.%' OR type LIKE 'daemon.workspace.%' OR "
    "type LIKE 'daemon.run_request.%' OR type = 'daemon.node.seen'"
)


def _drop(name: str) -> None:
    op.drop_index(name, table_name="daemon_events", postgresql_concurrently=True, if_exists=True)


def _create(name: str, columns: list[str], *, predicate: str | None = None) -> None:
    # An interrupted concurrent build can leave an index that cannot serve reads.
    invalid = op.get_bind().scalar(sa.text("""
        SELECT 1 FROM pg_index i
        JOIN pg_class c ON c.oid = i.indexrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relname = :name AND n.nspname = current_schema() AND NOT i.indisvalid
    """), {"name": name})
    if invalid:
        _drop(name)
    op.create_index(
        name, "daemon_events", columns, postgresql_where=sa.text(predicate) if predicate else None,
        postgresql_concurrently=True, if_not_exists=True,
    )


def upgrade() -> None:
    with op.get_context().autocommit_block():
        _create(_RETENTION_INDEX, ["timestamp", "id"], predicate=_PREDICATE)
        _drop(_TIMESTAMP_INDEX)


def downgrade() -> None:
    with op.get_context().autocommit_block():
        _create(_TIMESTAMP_INDEX, ["timestamp"])
        _drop(_RETENTION_INDEX)
