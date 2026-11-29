"""Index Issues search and scope output recovery to its run.

Stop Task writers during the search projection backfill and deploy the new
writers together. The PostgreSQL indexes build concurrently and retries repair
invalid indexes left by an interrupted build.
"""

from alembic import op
import sqlalchemy as sa

from relay.core.issue_listing import issue_search_text

revision = "20261129_0137"
down_revision = "20261128_0136"
branch_labels = None
depends_on = None

INDEXES = {
    "ix_task_issue_search_trgm": "ON task_issue_search USING gin (search_text public.gin_trgm_ops)",
    "ix_session_events_run_output": (
        "ON session_events (session_id, type, (payload ->> 'runId')) "
        "WHERE type IN ('agent.output', 'agent.collaboration', 'agent.output.batch')"
    ),
}


def _backfill(bind):
    after = None
    while True:
        seek = " AND t.id > :after" if after is not None else ""
        rows = bind.execute(sa.text(
            "SELECT t.id, t.number, t.title, t.description, t.snapshot -> 'tags' AS tags FROM tasks AS t "
            "WHERE t.deleted_at IS NULL AND t.is_routine IS FALSE "
            "AND NOT EXISTS (SELECT 1 FROM task_issue_search AS s WHERE s.task_id = t.id) "
            f"{seek} ORDER BY t.id LIMIT 500"
        ), {"after": after}).all()
        if not rows:
            return
        bind.execute(sa.text("INSERT INTO task_issue_search (task_id, search_text) VALUES (:id, :search)"), [
            {
                "id": row.id,
                "search": issue_search_text(
                    str(row.id), row.number, row.title, row.description,
                    [tag for tag in row.tags if isinstance(tag, str)] if isinstance(row.tags, list) else [],
                ),
            }
            for row in rows
        ])
        after = rows[-1].id


def upgrade():
    bind = op.get_bind()
    if not sa.inspect(bind).has_table("task_issue_search"):
        op.create_table(
            "task_issue_search",
            sa.Column("task_id", sa.Uuid(as_uuid=False), sa.ForeignKey("tasks.id", ondelete="CASCADE"), primary_key=True),
            sa.Column("search_text", sa.Text(), nullable=False),
        )
    _backfill(bind)
    with op.get_context().autocommit_block():
        for name, ddl in INDEXES.items():
            invalid = bind.scalar(sa.text(
                "SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid "
                "JOIN pg_namespace n ON n.oid = c.relnamespace "
                "WHERE c.relname = :name AND n.nspname = current_schema() AND NOT i.indisvalid"
            ), {"name": name})
            if invalid:
                op.execute(f"DROP INDEX CONCURRENTLY IF EXISTS {name}")
            op.execute(f"CREATE INDEX CONCURRENTLY IF NOT EXISTS {name} {ddl}")


def downgrade():
    with op.get_context().autocommit_block():
        for name in reversed(INDEXES):
            op.execute(f"DROP INDEX CONCURRENTLY IF EXISTS {name}")
    op.drop_table("task_issue_search")
