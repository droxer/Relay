"""Index active Automation occurrences independently of retained history.

Revision ID: 20261206_0140
Revises: 20261204_0139
"""

import sqlalchemy as sa
from alembic import op

revision = "20261206_0140"
down_revision = "20261204_0139"
branch_labels = None
depends_on = None

_INDEX = "ix_tasks_in_flight_automation"
_PREDICATE = "deleted_at IS NULL AND automation_id IS NOT NULL AND status IN ('assigned', 'backlog', 'queued', 'running')"


def upgrade() -> None:
    with op.get_context().autocommit_block():
        valid = op.get_bind().scalar(sa.text(
            "SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass(:name)",
        ), {"name": _INDEX})
        if valid is False:
            op.execute(f"DROP INDEX CONCURRENTLY {_INDEX}")
        if not valid:
            op.execute(f"""
                CREATE INDEX CONCURRENTLY {_INDEX} ON tasks (automation_id, owner_user_id, created_at, id)
                WHERE {_PREDICATE}
            """)


def downgrade() -> None:
    # Older writers consult the array. Rebuild it from the same events the full
    # Task reader uses, preserving the first position of a repeated link.
    op.execute("""
        WITH compact AS (
            SELECT id FROM tasks WHERE is_routine AND NOT (snapshot ? 'occurrenceIds')
        ), first_links AS (
            SELECT task_id, payload ->> 'occurrenceId' AS occurrence, min(sequence) AS position
            FROM task_events JOIN compact ON compact.id = task_events.task_id
            WHERE type = 'task.occurrence_created' AND payload ->> 'occurrenceId' IS NOT NULL
            GROUP BY task_id, occurrence
        ), history AS (
            SELECT task_id, jsonb_agg(occurrence ORDER BY position) AS ids
            FROM first_links GROUP BY task_id
        )
        UPDATE tasks AS task
        SET snapshot = jsonb_set(task.snapshot, '{occurrenceIds}', COALESCE(history.ids, '[]'::jsonb))
        FROM compact LEFT JOIN history ON history.task_id = compact.id
        WHERE task.id = compact.id
    """)
    with op.get_context().autocommit_block():
        op.execute(f"DROP INDEX CONCURRENTLY IF EXISTS {_INDEX}")
