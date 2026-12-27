"""Small, audience-scoped validators for Task and Automation directories."""

from datetime import datetime
from typing import Any

from sqlalchemy import Connection, Text, and_, cast, func, literal, literal_column, or_, select
from sqlalchemy.dialects.postgresql import aggregate_order_by

from ..engine import store_transaction
from ..tables.agents import agents
from ..tables.auth import users
from ..tables.daemon import nodes
from ..tables.projects import projects
from ..tables.sessions import sessions
from ..tables.tasks import task_prerequisites, task_sessions, tasks
from ..tables.teams import teams
from ..workspace import workspace_task_scope
from .visibility import live_owned_tasks
from ...tasks.flow import wip_limit
from .flow import wip_count_query


def _digest(conn: Connection, relation: Any, keys: tuple[Any, ...], where: Any, fields: tuple[Any, ...]) -> Any:
    """Hash the selected row revisions in key order without returning rows."""
    if conn.dialect.name == "postgresql":
        tokens = [*keys, *fields]
        pg_row = cast(func.json_build_array(*tokens), Text)
        return select(func.md5(func.string_agg(pg_row, aggregate_order_by(literal("|"), *keys)))).select_from(
            relation,
        ).where(where).scalar_subquery()
    row = func.json_array(*[cast(value, Text) for value in (*keys, *fields)])
    ordered = select(row.label("revision")).select_from(relation).where(where).order_by(*keys).subquery()
    return select(func.group_concat(ordered.c.revision, "|")).scalar_subquery()


def _table_digest(conn: Connection, table: Any, where: Any, *fields: Any) -> Any:
    if conn.dialect.name == "postgresql":
        fields = (cast(literal_column(f"{table.name}.xmin"), Text),)
    return _digest(conn, table, (table.c.id,), where, fields)


def thread_activity_revision(engine: Any, owner: str, ids: list[str], *, home: bool) -> list[Any]:
    """One round trip for link ordering, origins, parent titles, waits and Home eligibility."""
    links = task_sessions.c
    parent = tasks.alias("source")
    task = tasks.c
    linked = task_sessions.join(tasks, links.task_id == task.id).outerjoin(
        parent, (cast(parent.c.id, Text) == task.snapshot["sourceRoutineId"].as_string())
        & and_(*live_owned_tasks(parent, owner)),
    )
    with store_transaction(engine) as conn:
        stamps = []
        if ids:
            stamps.append(_digest(
                conn, linked, (links.session_id, links.task_id),
                links.session_id.in_(ids) & and_(*workspace_task_scope(tasks, owner, include_deleted=True)),
                (links.created_at, task.version, task.deleted_at, parent.c.title),
            ))
        if home or ids:
            relevant = task.status == "waiting_for_human"
            if home:
                relevant = relevant | (task.status == "review")
            stamps.append(_table_digest(
                conn, tasks, and_(*live_owned_tasks(tasks, owner), task.is_routine.is_(False), relevant),
                task.version, task.status, task.assignee_user_id, task.updated_at,
            ))
        return list(conn.execute(select(*stamps)).one()) if stamps else []


def directory_revision(
    engine: Any, owner: str, *, automation_now: datetime | None = None,
    computer: bool = False, assignee_names: bool = False, include_flow: bool = False,
) -> list[Any]:
    """Cover related records and time-driven state before materializing a list."""
    task = tasks.c
    owned = task.owner_user_id == owner
    live = owned & task.deleted_at.is_(None)
    with store_transaction(engine) as conn:
        project_ids = select(task.project_id).where(live)
        stamps = [
            _table_digest(conn, tasks, live, task.version, task.updated_at, task.routine_next_run_at, task.automation_id),
            _table_digest(conn, projects, projects.c.id.in_(project_ids),
                          projects.c.updated_at, projects.c.archived_at, projects.c.name),
        ]
        if automation_now is not None:
            # It is enough to count due timestamps, since with the same stored
            # schedules the set can only grow as the clock advances.
            stamps.append(select(func.count()).select_from(tasks).where(
                live, task.is_routine.is_(True), task.routine_next_run_at <= automation_now,
            ).scalar_subquery())
        else:
            edges = task_prerequisites.c
            prerequisite = tasks.alias("prerequisite")
            referenced = task_prerequisites.join(prerequisite, prerequisite.c.id == edges.prerequisite_task_id)
            owned_ids = select(task.id).where(live)
            stamps.extend([
                _digest(conn, referenced, (edges.task_id, edges.prerequisite_task_id),
                        edges.task_id.in_(owned_ids), (prerequisite.c.status, prerequisite.c.deleted_at)),
                _table_digest(conn, users, users.c.id.in_(select(
                    func.coalesce(prerequisite.c.assignee_user_id, prerequisite.c.owner_user_id)
                ).select_from(referenced).where(edges.task_id.in_(owned_ids))),
                    users.c.display_name, users.c.handle, users.c.deleted_at),
            ])
        if assignee_names:
            stamps.extend([
                _table_digest(conn, agents, agents.c.supervisor_user_id == owner,
                              agents.c.display_name, agents.c.enabled, agents.c.deleted_at),
                _table_digest(conn, teams, teams.c.owner_user_id == owner, teams.c.name, teams.c.deleted_at),
            ])
        if computer:
            thread = sessions.c
            node = nodes.c
            node_refs = select(thread.snapshot["daemonNodeId"].as_string()).where(thread.owner_user_id == owner)
            # Heartbeat times have no effect on legacy Computer identity.
            stamps.extend([
                _digest(conn, sessions, (thread.id,), thread.owner_user_id == owner, (
                    thread.snapshot["computerId"].as_string(), thread.snapshot["daemonNodeId"].as_string(),
                )),
                _digest(conn, nodes, (node.id,), or_(node.user_id == owner, cast(node.id, Text).in_(node_refs)),
                        (node.user_id, node.workspace_id, node.managed_node_id)),
            ])
        if include_flow:
            stamps.extend([wip_count_query(owner).scalar_subquery(), select(
                users.c.max_concurrent_tasks,
            ).where(users.c.id == owner).scalar_subquery()])
        revision = list(conn.execute(select(*stamps)).one())
    if include_flow and revision[-1] is None:
        revision[-1] = wip_limit()
    return revision
