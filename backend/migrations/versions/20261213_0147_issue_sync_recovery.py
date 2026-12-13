"""Keep read-only provenance after unlinking and retire GitHub write-back."""

import sqlalchemy as sa
from alembic import op

revision = "20261213_0147"
down_revision = "20261212_0146"
branch_labels = None
depends_on = None

SYNC = "project_github_syncs"
LINK = "project_github_issue_links"


def _provenance() -> None:
    # Only an existing automatic link proves provenance. Never infer it from
    # the issue URL, which is also present on manual imports.
    conn = op.get_bind()
    metadata = sa.MetaData()
    sync, links, tasks, events = (
        sa.Table(name, metadata, autoload_with=conn, resolve_fks=False)
        for name in (SYNC, LINK, "tasks", "task_events")
    )
    query = sa.select(
        tasks.c.id, tasks.c.snapshot, events.c.payload, sync.c.repository_id, links.c.number,
    ).select_from(links.join(sync, links.c.project_id == sync.c.project_id)
                  .join(tasks, tasks.c.id == links.c.task_id)
                  .join(events, events.c.task_id == tasks.c.id)).where(events.c.type == "task.created")
    for row in conn.execute(query).mappings():
        ref = f"github:id:{row['repository_id']}#{row['number']}"
        snapshot, payload = row["snapshot"], row["payload"]
        for record in (snapshot, payload):
            record["externalSource"].update(synced=True, ref=ref)
        conn.execute(tasks.update().where(tasks.c.id == row["id"]).values(snapshot=snapshot, external_ref=ref))
        conn.execute(events.update().where(
            events.c.task_id == row["id"], events.c.type == "task.created",
        ).values(payload=payload))


def upgrade() -> None:
    op.add_column(SYNC, sa.Column("reconcile_at", sa.Float(), nullable=False, server_default="0"))
    op.drop_column(LINK, "closed")
    # The old cursor addressed open-only pages in reverse order.
    op.execute("UPDATE project_github_syncs SET page=1, scan_started=NULL, lease=NULL, due=0")
    _provenance()


def downgrade() -> None:
    # Keep provenance and stable identity even if the worker is rolled back.
    # An older worker must not send closures for the existing links.
    op.add_column(LINK, sa.Column("closed", sa.Boolean(), nullable=False, server_default=sa.true()))
    op.drop_column(SYNC, "reconcile_at")
