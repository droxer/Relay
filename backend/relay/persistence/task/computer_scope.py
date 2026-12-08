"""Resolve a standalone Task's saved Computer and older Thread-based ownership."""

from collections.abc import Mapping, Sequence
from itertools import batched
from typing import Any

from sqlalchemy import Connection, Text, and_, case, cast, func, literal_column, select

from ...core.computer_identity import WORKSPACE_ID_WHITESPACE, computer_id
from .. import sql
from ..tables.daemon import nodes
from ..tables.sessions import sessions


def bound_computer(snapshot: Any) -> Any:
    return func.coalesce(
        func.nullif(snapshot["workspaceBinding"]["computerId"].as_string(), ""),
        func.nullif(snapshot["computerId"].as_string(), ""),
    )


def effective_computer(conn: Connection, owner: str, task_snapshot: Any, bound: Any) -> Any:
    """Resolve the newest owned Thread with a Computer for old unbound records."""
    postgres = conn.dialect.name == "postgresql"
    linked = task_snapshot["linkedSessionIds"]
    if postgres:
        array = case((func.jsonb_typeof(linked) == "array", linked), else_=literal_column("'[]'::jsonb"))
        # Use SQL NULL for a legacy or malformed id instead of attempting a UUID cast.
        items = func.jsonb_array_elements_text(array).table_valued(
            "value", with_ordinality="position",
        ).render_derived()
        position = items.c.position
    else:
        items = func.json_each(linked).table_valued("value", "key")
        position = items.c.key

    def database_id(value: Any) -> Any:
        if not postgres:
            return value
        uuid = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"
        return case((value.op("~*")(uuid), cast(value, sql.entity_uuid_type())))

    snapshot = sessions.c.snapshot
    daemon = func.nullif(snapshot["daemonNodeId"].as_string(), "")
    trim = func.btrim if postgres else func.trim
    machine = func.nullif(trim(nodes.c.workspace_id, WORKSPACE_ID_WHITESPACE), "")
    identity = case(
        (nodes.c.managed_node_id.is_not(None), "managed:" + cast(nodes.c.managed_node_id, Text)),
        (and_(nodes.c.user_id.is_not(None), machine.is_not(None)),
         "device:" + cast(nodes.c.user_id, Text) + ":" + machine),
        else_="node:" + daemon,
    )
    saved = func.nullif(snapshot["computerId"].as_string(), "")
    latest = select(func.coalesce(saved, identity)).select_from(
        items.join(sessions, sessions.c.id == database_id(items.c.value)).outerjoin(nodes, nodes.c.id == database_id(daemon)),
    ).where(sessions.c.owner_user_id == owner, (saved.is_not(None) | daemon.is_not(None))).order_by(
        position.desc(),
    ).limit(1).correlate_except(items, sessions, nodes)
    return func.coalesce(bound, latest.scalar_subquery())


def computer_list_columns(snapshot: Any, bound: Any) -> list[Any]:
    return [
        bound.label("bound"),
        case((bound.is_(None), snapshot["linkedSessionIds"]), else_=None).label("linked_sessions"),
    ]


def linked_computers(conn: Connection, owner: str, session_ids: set[str]) -> dict[str, str]:
    snapshot = sessions.c.snapshot
    session_nodes: dict[str, str] = {}
    identities: dict[str, str] = {}
    for ids in batched((key for key in session_ids if not sql.names_no_uuid_row(conn.engine, key)), 500, strict=False):
        rows = conn.execute(select(
            sessions.c.id, snapshot["computerId"].as_string().label("computer"),
            snapshot["daemonNodeId"].as_string().label("node"),
        ).where(sessions.c.owner_user_id == owner, sessions.c.id.in_(ids))).mappings()
        for row in rows:
            if row["computer"]:
                identities[row["id"]] = row["computer"]
            elif row["node"]:
                session_nodes[row["id"]] = row["node"]
    node_ids = set(session_nodes.values())
    node_computers: dict[str, str] = {}
    for ids in batched((key for key in node_ids if not sql.names_no_uuid_row(conn.engine, key)), 500, strict=False):
        rows = conn.execute(select(
            nodes.c.id, nodes.c.user_id.label("userId"), nodes.c.workspace_id.label("workspaceId"),
            nodes.c.managed_node_id.label("managedNodeId"),
        ).where(nodes.c.id.in_(ids))).mappings()
        node_computers.update((row["id"], computer_id(dict(row))) for row in rows)
    identities.update((key, node_computers.get(node, f"node:{node}")) for key, node in session_nodes.items())
    return identities


def latest_computer(ids: list[str], identities: dict[str, str]) -> str | None:
    return next((identities[key] for key in reversed(ids) if key in identities), None)


def with_effective_computers(
    conn: Connection, owner: str, rows: Sequence[Mapping[str, Any]],
) -> list[dict[str, Any]]:
    identities = linked_computers(conn, owner, {key for row in rows for key in row["linked_sessions"] or ()})
    return [
        dict(row, effective_computer=row["bound"] or latest_computer(row["linked_sessions"] or [], identities))
        for row in rows
    ]
