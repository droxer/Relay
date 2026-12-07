"""Release completed indexing payloads and persist artifact cleanup work."""

import sqlalchemy as sa
from alembic import op

revision = "20261207_0143"
down_revision = "20261206_0142"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "session_artifact_deletions",
        sa.Column("session_id", sa.Uuid(as_uuid=False), primary_key=True),
        sa.Column("deleted_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("available_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("lease_token", sa.Uuid(as_uuid=False), nullable=True),
        sa.Column("attempts", sa.BigInteger(), nullable=False, server_default="0"),
    )
    op.create_index(
        "ix_session_artifact_deletions_due",
        "session_artifact_deletions", ["deleted_at", "available_at", "session_id"],
    )
    # Old deletions may have left objects behind after a partial prefix
    # delete. The worker applies the restore window to these dates too.
    op.execute("""
        INSERT INTO session_artifact_deletions (session_id, deleted_at, available_at)
        SELECT t.session_id, t.deleted_at, t.deleted_at
        FROM session_tombstones AS t
        WHERE NOT EXISTS (SELECT 1 FROM sessions AS s WHERE s.id = t.session_id)
    """)
    op.execute("""
        UPDATE session_artifact_index_batches
        SET items = '[]'::jsonb, lease_token = NULL, claimed_at = NULL, last_error = NULL
        WHERE status = 'indexed' AND items <> '[]'::jsonb
    """)


def downgrade() -> None:
    # Old workers only claim pending/indexing rows. Indexed receipts continue
    # to work with an empty payload and their artifact rows retain the bytes.
    op.drop_table("session_artifact_deletions")
