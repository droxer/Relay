"""Read the Thread's prompt history, deferring large completed Agent logs."""

from collections.abc import Callable
from dataclasses import dataclass
from itertools import batched
from typing import Any

from sqlalchemy import ColumnElement, LargeBinary, Select, bindparam, case, cast, func, select, type_coerce
from sqlalchemy.engine import Connection

from ..engine import store_transaction
from ..tables.sessions import events

DISPATCH_EVENT_TYPES = (
    "session.created", "session.completed", "user.message", "user.live_message", "automation.report",
    "agent.completed", "human.decision",
)
HANDOFF_EVENT_TYPES = ("session.created", "user.message", "agent.completed", "human.decision")
_INLINE_LOG_BYTES = 16 * 1024


@dataclass(frozen=True, slots=True)
class DeferredAgentLog:
    sequence: int
    load: Callable[[int], str | None]

    def read(self) -> str | None:
        return self.load(self.sequence)


def _prompt_event_statement(*, postgres: bool) -> Select[Any]:
    payload = events.c.payload
    metadata: ColumnElement[Any]
    if postgres:
        log_bytes = func.octet_length(payload["agentLog"].as_string())
        is_string = func.jsonb_typeof(payload["agentLog"]) == "string"
        metadata = payload.op("-")("agentLog")
    else:
        log_bytes = func.length(cast(func.json_extract(payload, "$.agentLog"), LargeBinary))
        is_string = func.json_type(payload, "$.agentLog") == "text"
        metadata = func.json_remove(payload, "$.agentLog")
    deferred = case((events.c.type == "agent.completed", is_string & (log_bytes > _INLINE_LOG_BYTES)))
    return select(
        type_coerce(case((deferred, metadata), else_=payload), payload.type),
        case((deferred, events.c.sequence)),
    ).where(
        events.c.session_id == bindparam("session_id"),
        events.c.type.in_(bindparam("event_types", expanding=True)),
    ).order_by(events.c.sequence)


_POSTGRES_EVENTS = _prompt_event_statement(postgres=True)
_SQLITE_EVENTS = _prompt_event_statement(postgres=False)
_BEFORE_SEQUENCE = events.c.sequence < bindparam("before_sequence")
_POSTGRES_BOUNDED_EVENTS = _POSTGRES_EVENTS.where(_BEFORE_SEQUENCE)
_SQLITE_BOUNDED_EVENTS = _SQLITE_EVENTS.where(_BEFORE_SEQUENCE)
_LOAD_LOG_BATCH = select(events.c.sequence, events.c.payload["agentLog"].as_string()).where(
    events.c.session_id == bindparam("session_id"), events.c.type == "agent.completed",
    events.c.sequence.in_(bindparam("sequences", expanding=True)),
)


def read_prompt_events(
    conn: Connection, session_id: str, event_types: tuple[str, ...],
    *, batch_size: int, before_sequence: int | None = None,
) -> list[dict[str, Any]]:
    postgres = conn.dialect.name == "postgresql"
    params: dict[str, Any] = {"session_id": session_id, "event_types": event_types}
    if before_sequence is None:
        statement = _POSTGRES_EVENTS if postgres else _SQLITE_EVENTS
    else:
        statement = _POSTGRES_BOUNDED_EVENTS if postgres else _SQLITE_BOUNDED_EVENTS
        params["before_sequence"] = before_sequence
    rows = conn.execute(statement, params).all()
    sequences = [sequence for _, sequence in rows if sequence is not None]
    if not sequences:
        return [event for event, _ in rows]
    groups = {sequence: group for group in batched(sequences, batch_size, strict=False) for sequence in group}
    cached: dict[int, str] = {}
    engine = conn.engine

    def load(sequence: int) -> str | None:
        # Both prompt builders visit neighboring reports. Keep only one batch
        # of full bodies while their event references stay available.
        if sequence not in cached:
            cached.clear()
            with store_transaction(engine) as connection:
                logs = connection.execute(_LOAD_LOG_BATCH, {
                    "session_id": session_id, "sequences": groups[sequence],
                })
                cached.update((sequence, body) for sequence, body in logs if isinstance(body, str))
        return cached.get(sequence)

    result = []
    for event, sequence in rows:
        if sequence is not None:
            event["agentLog"] = DeferredAgentLog(sequence, load)
        result.append(event)
    return result
