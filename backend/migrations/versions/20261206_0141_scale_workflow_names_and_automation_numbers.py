"""Project Automation occurrence numbers and index scoped Workflow name checks.

Revision ID: 20261206_0141
Revises: 20261206_0140
"""

import sqlalchemy as sa
from alembic import op

revision = "20261206_0141"
down_revision = "20261206_0140"
branch_labels = None
depends_on = None

_INDEXES = (
    ("ix_workflows_live_team_name", "owner_team_id, owner_user_id, name_key", "owner_team_id"),
    ("ix_workflows_live_computer_name", "owner_user_id, computer_id, name_key", "computer_id"),
)


def upgrade() -> None:
    with op.get_context().autocommit_block():
        for name, columns, scope in _INDEXES:
            valid = op.get_bind().scalar(sa.text(
                "SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass(:name)",
            ), {"name": name})
            if valid is False:
                op.execute(f"DROP INDEX CONCURRENTLY {name}")
            if not valid:
                op.execute(f"""
                    CREATE INDEX CONCURRENTLY {name} ON workflows ({columns})
                    WHERE deleted_at IS NULL AND {scope} IS NOT NULL
                """)
        # Commit the table and its FK lock before scanning the historical log.
        op.create_table(
            "task_automation_occurrences",
            sa.Column("automation_id", sa.Uuid(as_uuid=False), sa.ForeignKey("tasks.id", ondelete="CASCADE"), primary_key=True),
            sa.Column("occurrence_id", sa.Text, primary_key=True),
            sa.Column("ordinal", sa.BigInteger, nullable=False),
            sa.Column("event_sequence", sa.BigInteger, nullable=False),
            sa.UniqueConstraint("automation_id", "ordinal", name="uq_task_automation_occurrence_ordinal"),
            if_not_exists=True,
        )
    op.execute("""
        WITH first_links AS (
            SELECT task_id, payload ->> 'occurrenceId' AS occurrence_id, min(sequence) AS position
            FROM task_events
            WHERE type = 'task.occurrence_created' AND payload ->> 'occurrenceId' IS NOT NULL
            GROUP BY task_id, occurrence_id
        )
        INSERT INTO task_automation_occurrences (automation_id, occurrence_id, ordinal, event_sequence)
        SELECT task_id, occurrence_id, row_number() OVER (PARTITION BY task_id ORDER BY position), position
        FROM first_links
    """)


def downgrade() -> None:
    op.drop_table("task_automation_occurrences", if_exists=True)
    with op.get_context().autocommit_block():
        for name, _, _ in _INDEXES:
            op.execute(f"DROP INDEX CONCURRENTLY IF EXISTS {name}")
