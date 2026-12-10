"""Read the Thread's prompt history, deferring large completed Agent logs."""

from collections.abc import Callable
from dataclasses import dataclass
from itertools import batched
from typing import Any

from sqlalchemy import ColumnElement, LargeBinary, Table, case, cast, func, select, type_coerce
from sqlalchemy.engine import Connection

from ..engine import store_transaction

DISPATCH_EVENT_TYPES = (
    "session.created", "session.completed", "user.message", "user.live_message",
    "agent.completed", "human.decision",
)
_INLINE_LOG_BYTES = 16 * 1024
_LOGS_PER_READ = 4


@dataclass(frozen=True, slots=True)
class DeferredAgentLog:
    sequence: int
    load: Callable[[int], str | None]

    def read(self) -> str | None:
        return self.load(self.sequence)


def read_dispatch_events(conn: Connection, events: Table, session_id: str) -> list[dict[str, Any]]:
    payload = events.c.payload
    metadata: ColumnElement[Any]
    if conn.dialect.name == "postgresql":
        log_bytes = func.octet_length(payload["agentLog"].as_string())
        is_string = func.jsonb_typeof(payload["agentLog"]) == "string"
        metadata = payload.op("-")("agentLog")
    else:
        log_bytes = func.length(cast(func.json_extract(payload, "$.agentLog"), LargeBinary))
        is_string = func.json_type(payload, "$.agentLog") == "text"
        metadata = func.json_remove(payload, "$.agentLog")
    deferred = case((events.c.type == "agent.completed", is_string & (log_bytes > _INLINE_LOG_BYTES)))
    statement = select(
        type_coerce(case((deferred, metadata), else_=payload), payload.type),
        case((deferred, events.c.sequence)),
    ).where(
        events.c.session_id == session_id, events.c.type.in_(DISPATCH_EVENT_TYPES),
    ).order_by(events.c.sequence)
    rows = conn.execute(statement).all()
    sequences = [sequence for _, sequence in rows if sequence is not None]
    if not sequences:
        return [event for event, _ in rows]
    groups = {sequence: group for group in batched(sequences, _LOGS_PER_READ, strict=False) for sequence in group}
    cached: dict[int, str] = {}
    engine = conn.engine

    def load(sequence: int) -> str | None:
        # The prompt walks neighboring reports newest first. Keep one batch of
        # bodies even when the bridge and continuation visit several batches.
        if sequence not in cached:
            cached.clear()
            with store_transaction(engine) as connection:
                logs = connection.execute(select(
                    events.c.sequence, payload["agentLog"].as_string(),
                ).where(
                    events.c.session_id == session_id, events.c.type == "agent.completed",
                    events.c.sequence.in_(groups[sequence]),
                ))
                cached.update((sequence, body) for sequence, body in logs if isinstance(body, str))
        return cached.get(sequence)

    result = []
    for event, sequence in rows:
        if sequence is not None:
            event["agentLog"] = DeferredAgentLog(sequence, load)
        result.append(event)
    return result
