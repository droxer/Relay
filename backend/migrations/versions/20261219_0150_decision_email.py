"""Track opt-in and one delivery attempt for decision emails."""

from alembic import op
from sqlalchemy import Column, DateTime

revision = "20261219_0150"
down_revision = "20261219_0149"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("notification_preferences", Column("decision_email_since", DateTime(timezone=True)))
    op.add_column("notifications", Column("decision_email_claimed_at", DateTime(timezone=True)))


def downgrade() -> None:
    op.drop_column("notifications", "decision_email_claimed_at")
    op.drop_column("notification_preferences", "decision_email_since")
