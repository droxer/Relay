"""Project the keys used by the Automation directory."""


import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

from relay.automations.model import TRIGGER_KINDS, triggers_of
from relay.core.automation_listing import automation_listing_projection
from relay.core.task_listing import task_list_text_order

revision = "20261209_0144"
down_revision = "20261207_0143"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("tasks", sa.Column("automation_listing", JSONB))
    op.add_column("agents", sa.Column("display_name_order", sa.Text()))
    op.add_column("teams", sa.Column("name_order", sa.Text()))
    conn = op.get_bind()
    tasks = sa.table("tasks", sa.column("id", sa.Uuid(as_uuid=False)), sa.column("snapshot", JSONB),
                     sa.column("title", sa.Text), sa.column("description", sa.Text), sa.column("number", sa.Integer),
                     sa.column("is_routine", sa.Boolean), sa.column("automation_listing", JSONB))
    save_listing = tasks.update().where(tasks.c.id == sa.bindparam("_id", type_=tasks.c.id.type)).values(
        automation_listing=sa.bindparam("_listing", type_=JSONB),
    )
    previous = None
    while True:
        query = sa.select(
            tasks.c.id, tasks.c.snapshot, tasks.c.title, tasks.c.description, tasks.c.number,
        ).where(tasks.c.is_routine).order_by(tasks.c.id).limit(500)
        if previous is not None:
            query = query.where(tasks.c.id > previous)
        rows = conn.execute(query).all()
        if not rows:
            break
        conn.execute(save_listing, [
            {"_id": task_id, "_listing": automation_listing_projection(
                task_id, title, description, number,
                task.get("tags") or [], [t for t in triggers_of(task) if t.get("kind") in TRIGGER_KINDS],
            )} for task_id, task, title, description, number in rows
        ])
        previous = rows[-1].id
    for table, name, projection in (("agents", "display_name", "display_name_order"), ("teams", "name", "name_order")):
        records = sa.table(table, sa.column("id", sa.Uuid(as_uuid=False)), sa.column(name, sa.Text),
                           sa.column(projection, sa.Text))
        save_order = records.update().where(records.c.id == sa.bindparam("_id", type_=records.c.id.type)).values(
            {projection: sa.bindparam("_order")},
        )
        previous = None
        while True:
            query = sa.select(records.c.id, records.c[name]).order_by(records.c.id).limit(500)
            if previous is not None:
                query = query.where(records.c.id > previous)
            rows = conn.execute(query).all()
            if not rows:
                break
            conn.execute(save_order, [
                {"_id": record_id, "_order": task_list_text_order(value.strip())} for record_id, value in rows
            ])
            previous = rows[-1].id

    op.create_index(
        "ix_tasks_automation_directory_live", "tasks", ["owner_user_id", "automation_id", "status"],
        postgresql_where=sa.text(
            "deleted_at IS NULL AND is_routine IS FALSE AND status IN ('assigned', 'queued', 'running', 'review')"
        ),
    )


def downgrade() -> None:
    op.drop_index("ix_tasks_automation_directory_live", table_name="tasks")
    op.drop_column("teams", "name_order")
    op.drop_column("agents", "display_name_order")
    op.drop_column("tasks", "automation_listing")
