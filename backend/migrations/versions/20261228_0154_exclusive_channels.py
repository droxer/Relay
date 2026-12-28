"""Enforce one live Project per Channel without choosing a winner for legacy bindings."""

from alembic import op
from sqlalchemy import text

revision = "20261228_0154"
down_revision = "20261226_0153"
branch_labels = None
depends_on = None

PROVIDERS = ("feishu", "telegram")


def upgrade() -> None:
    for provider in PROVIDERS:
        expression = f"(snapshot ->> '{provider}IntegrationId')"
        predicate = f"archived_at IS NULL AND {expression} IS NOT NULL"
        if op.get_bind().scalar(text(
            f"SELECT 1 FROM projects WHERE {predicate} GROUP BY {expression} HAVING count(*) > 1 LIMIT 1"
        )):
            raise RuntimeError(
                f"Multiple live Projects share a {provider} Channel. "
                "Choose one Project per Channel in Channels before retrying the migration."
            )
        op.create_index(
            f"uq_projects_live_{provider}_channel", "projects", [text(expression)],
            unique=True, postgresql_where=text(predicate), sqlite_where=text(predicate),
        )


def downgrade() -> None:
    for provider in PROVIDERS:
        op.drop_index(f"uq_projects_live_{provider}_channel", table_name="projects")
