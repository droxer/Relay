"""Read the runtime reserved by each neighboring dispatch claim."""

from collections.abc import Iterator
from typing import Any

from sqlalchemy import Text, bindparam, case, cast, func, literal, select, true
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.engine import Connection

from ...core.daemon_records import assignment_executor_kind
from ..sql import jsonb_fields
from ..tables.daemon import node_agents, run_requests

_REQUEST = run_requests.c
_RUNTIME_FIELDS = ("executorKind", "agent")
_DISPATCHING = (
    _REQUEST.node_id == bindparam("node_id"),
    _REQUEST.status == "dispatching",
    _REQUEST.id != bindparam("request_id"),
)


def _postgres_dispatching_runtimes() -> Any:
    # PostgreSQL arrays interpret negative indexes as offsets from the end.
    index = case((_REQUEST.current_index >= 0, _REQUEST.current_index))
    assignment = _REQUEST.assignments.op("->")(index)
    document = case((func.jsonb_typeof(assignment) == "object", assignment), else_=literal({}, type_=JSONB))
    fields = jsonb_fields(document, *_RUNTIME_FIELDS)
    return select(_REQUEST.id, *fields.c).select_from(run_requests.join(fields, true())).where(*_DISPATCHING)


def _sqlite_dispatching_runtimes() -> Any:
    path = literal("$[") + cast(_REQUEST.current_index, Text) + literal("].")
    return select(_REQUEST.id, *(
        case((_REQUEST.current_index >= 0, func.json_extract(_REQUEST.assignments, path + literal(key)))).label(key)
        for key in _RUNTIME_FIELDS
    )).where(*_DISPATCHING)


_POSTGRES_DISPATCHING_RUNTIMES = _postgres_dispatching_runtimes()
_SQLITE_DISPATCHING_RUNTIMES = _sqlite_dispatching_runtimes()

_NODE_AGENT = node_agents.c
_RUNTIME_LIMIT_SCOPE = (_NODE_AGENT.node_id == bindparam("node_id"), _NODE_AGENT.agent == bindparam("executor_kind"))
_POSTGRES_RUNTIME_LIMIT = select(_NODE_AGENT.details["maxConcurrentRuns"]).where(*_RUNTIME_LIMIT_SCOPE)
# SQLite JSON extraction represents JSON booleans as integers. A limit must
# be a JSON integer to preserve the runtime capacity rule.
_RUNTIME_LIMIT_PATH = "$.maxConcurrentRuns"
_SQLITE_RUNTIME_LIMIT = select(case((
    func.json_type(_NODE_AGENT.details, _RUNTIME_LIMIT_PATH) == "integer",
    func.json_extract(_NODE_AGENT.details, _RUNTIME_LIMIT_PATH),
))).where(*_RUNTIME_LIMIT_SCOPE)


def dispatching_reservation_runtimes(conn: Connection, node_id: str, request_id: str) -> Iterator[tuple[str, str | None]]:
    statement = _POSTGRES_DISPATCHING_RUNTIMES if conn.dialect.name == "postgresql" else _SQLITE_DISPATCHING_RUNTIMES
    for row in conn.execute(statement, {"node_id": node_id, "request_id": request_id}).mappings():
        yield str(row["id"]), assignment_executor_kind({key: row[key] for key in _RUNTIME_FIELDS})


def runtime_capacity_limit(conn: Connection, node_id: str, executor_kind: str) -> Any:
    statement = _POSTGRES_RUNTIME_LIMIT if conn.dialect.name == "postgresql" else _SQLITE_RUNTIME_LIMIT
    return conn.execute(statement, {"node_id": node_id, "executor_kind": executor_kind}).scalar_one_or_none()
