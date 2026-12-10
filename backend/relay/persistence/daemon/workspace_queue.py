"""Keep a workspace's last executing Thread ahead while it has follow-ups.

Read durable runs and queues rather than process-local state, so a daemon poll
or recovery on another backend replica observes the same handoff policy.
"""

from typing import Any

from sqlalchemy import bindparam, exists, func, select, true
from sqlalchemy.sql.selectable import FromClause

from ...core.workspace_scheduling import IN_FLIGHT_STATUSES, preferred_thread_id
from ..db_time import format_db_time
from ..engine import store_transaction
from ..sql import jsonb_fields
from ..tables import daemon, sessions
from .state import DaemonStoreState


_PREFERENCE_FIELDS = (
    "archived", "deletionRequestedAt", "pendingDecision", "inputQuestion", "status", "workOutcome",
)
_REQUESTS = daemon.run_requests.c
_WORKSPACE_REQUESTS = select(
    _REQUESTS.id, _REQUESTS.session_id, _REQUESTS.status,
    _REQUESTS.current_command_id, _REQUESTS.created_at,
).where(_REQUESTS.node_id == bindparam("node_id"), _REQUESTS.status.in_(sorted(IN_FLIGHT_STATUSES)))


def _has_array_item(array: Any, *, postgres: bool) -> Any:
    if postgres:
        return func.jsonb_typeof(array[0]).is_not(None)
    return func.json_type(array, "$[0]").is_not(None)


def _preferred_workspace_thread(*, postgres: bool) -> Any:
    threads = sessions.sessions
    snapshot = threads.c.snapshot
    candidate = (
        select(threads.c.id, snapshot)
        .join(daemon.runs, daemon.runs.c.session_id == threads.c.id)
        .where(daemon.runs.c.node_id == bindparam("node_id"))
        .order_by(daemon.runs.c.started_at.desc(), daemon.runs.c.id.desc())
        .limit(1)
    )
    if postgres:
        candidate = candidate.where(snapshot.op("@>")(bindparam("workspace", type_=snapshot.type)))
    else:
        candidate = candidate.where(
            snapshot["workspaceLayout"].as_string() == "task",
            snapshot["workspaceSubpath"].as_string() == bindparam("subpath"),
        )
    previous = candidate.subquery("previous_thread")
    keys = (*_PREFERENCE_FIELDS, "messageQueue", "permissionRequests")
    source: FromClause
    if postgres:
        record = jsonb_fields(previous.c.snapshot, *keys)
        fields = record.c
        source = previous.join(record, true())
    else:
        fields = {key: previous.c.snapshot[key] for key in keys}
        source = previous
    queue = fields["messageQueue"]
    # Once the message is consumed, its admitted run still owns the handoff.
    admitted = exists().where(
        _REQUESTS.node_id == bindparam("node_id"),
        _REQUESTS.session_id == previous.c.id,
        _REQUESTS.status.in_(sorted(IN_FLIGHT_STATUSES)),
    ).correlate(previous)
    return select(
        previous.c.id,
        *(fields[key].label(key) for key in _PREFERENCE_FIELDS),
        _has_array_item(fields["permissionRequests"], postgres=postgres).label("permissionRequests"),
        _has_array_item(queue["messages"], postgres=postgres).label("has_messages"),
        *(queue[key].label(key) for key in ("paused", "sending", "sendRequested")),
        admitted.label("follow_up_admitted"),
    ).select_from(source)


_POSTGRES_PREFERRED_THREAD = _preferred_workspace_thread(postgres=True)
_SQLITE_PREFERRED_THREAD = _preferred_workspace_thread(postgres=False)


def preferred_workspace_session(conn: Any, node_id: str, session: dict[str, Any]) -> str | None:
    layout, subpath = session.get("workspaceLayout"), session.get("workspaceSubpath")
    if layout != "task" or not subpath:
        return None
    if conn.dialect.name == "postgresql":
        statement = _POSTGRES_PREFERRED_THREAD
        scope = {"workspace": {"workspaceLayout": layout, "workspaceSubpath": subpath}}
    else:
        statement = _SQLITE_PREFERRED_THREAD
        scope = {"subpath": subpath}
    row = conn.execute(
        statement, {"node_id": node_id, **scope},
    ).mappings().one_or_none()
    if row is None:
        return None
    previous = dict(row)
    # Queue policy needs message and permission-request presence, plus flags.
    previous["messageQueue"] = {
        "messages": previous.pop("has_messages"),
        **{key: previous.pop(key) for key in ("paused", "sending", "sendRequested")},
    }
    return preferred_thread_id(previous, follow_up_admitted=previous.pop("follow_up_admitted"))


class WorkspaceQueueRows(DaemonStoreState):
    def list_workspace_run_requests(self, node_id: str) -> list[dict[str, Any]]:
        """Read the in-flight rows relevant to workspace ordering."""
        with store_transaction(self.engine) as conn:
            rows = conn.execute(_WORKSPACE_REQUESTS, {"node_id": node_id}).all()
        return [
            {
                "id": str(row.id), "sessionId": row.session_id, "status": row.status,
                "currentCommandId": row.current_command_id, "createdAt": format_db_time(row.created_at),
            }
            for row in rows
        ]

    def preferred_workspace_session(self, node_id: str, session: dict[str, Any]) -> str | None:
        with store_transaction(self.engine) as conn:
            return preferred_workspace_session(conn, node_id, session)
