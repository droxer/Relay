"""Bounded, restartable cleanup of completed runs, preserving event identity."""

from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from sqlalchemy import (
    Table,
    func,
    insert,
    literal_column,
    select,
    text,
    tuple_,
    update,
)
from sqlalchemy.dialects.postgresql import insert as postgresql_insert

from ..output_copies import completion_reply, retire_copies
from ..db_time import parse_db_time
from ..engine import store_transaction
from ..tables.maintenance import maintenance_cursors

CURSOR_NAME = "session_output_compaction"
STREAM_OUTPUT_EVENTS = ("agent.output", "agent.output.batch")
# Long enough for one sweep of large threads, which the application-wide
# statement_timeout (RELAY_DB_STATEMENT_TIMEOUT_MS) is not sized for.
SWEEP_STATEMENT_TIMEOUT = "300s"
# Only the text is emptied: a batch keeps each entry's stream and sequence, so
# the registry's replay dedupe (_session_output_sequences) still sees them.
REDACTED_PAYLOAD = {
    "postgresql": {
        "agent.output": ('session_events.payload || \'{"text": "", "compacted": true}\'::jsonb'),
        "agent.output.batch": (
            "jsonb_set(session_events.payload || '{\"compacted\": true}'::jsonb, "
            "'{entries}', COALESCE((SELECT jsonb_agg("
            'entry.value || \'{"text": ""}\'::jsonb ORDER BY entry.ordinal) '
            "FROM jsonb_array_elements(CASE WHEN jsonb_typeof("
            "session_events.payload->'entries') = 'array' "
            "THEN session_events.payload->'entries' ELSE '[]'::jsonb END) "
            "WITH ORDINALITY AS entry(value, ordinal)), '[]'::jsonb))"
        ),
    },
    "sqlite": {
        "agent.output": ('json_patch(session_events.payload, \'{"text": "", "compacted": true}\')'),
        # The scalar subquery can return plain text. Mark it as JSON where
        # json_set inserts it so the entries remain an array.
        "agent.output.batch": (
            "json_set(json_patch(session_events.payload, '{\"compacted\": true}'), "
            "'$.entries', json((SELECT json_group_array(json(json_set(entry.value, "
            "'$.text', ''))) FROM json_each(session_events.payload, '$.entries') AS entry)))"
        ),
    },
}


def compact_completed_run_output(store: Any, *, older_than: datetime, limit: int = 20) -> int:
    """Redact streamed output of completed runs ending before ``older_than``.

    Returns how many events were redacted in this sweep.
    """
    events = store.events
    with store_transaction(store.engine) as conn:
        if conn.dialect.name == "postgresql":
            conn.execute(text(f"SET LOCAL statement_timeout = '{SWEEP_STATEMENT_TIMEOUT}'"))
        position = _claim_cursor(conn)
        if position is False:
            return 0
        order = (events.c.timestamp, events.c.session_id, events.c.sequence)
        candidates = select(*order, events.c.payload).where(
            text("type = 'agent.completed' AND payload ->> 'retentionApplied' IS NULL"),
            events.c.timestamp <= older_than,
        )
        if position and "completedAt" in position:
            candidates = candidates.where(
                tuple_(*order) > (parse_db_time(position["completedAt"]), position["id"], position["sequence"])
            )
        rows = conn.execute(candidates.order_by(*order).limit(max(1, limit))).all()
        redacted = sum(_redact_run(conn, events, sid, seq, payload) for _, sid, seq, payload in rows)
        # Wrap after the last page so skipped logs never starve later runs.
        next_position = {"id": position["id"]} if position and "id" in position else None
        if rows:
            last = rows[-1]
            next_position = {
                "id": str(last.session_id),
                "sequence": last.sequence,
                "completedAt": last.timestamp.isoformat(),
            }
        conn.execute(
            update(maintenance_cursors)
            .where(maintenance_cursors.c.name == CURSOR_NAME)
            .values(
                position=next_position,
                updated_at=func.now(),
            )
        )
    return redacted


def _claim_cursor(conn: Any) -> dict[str, Any] | None | Literal[False]:
    """Lock the sweep cursor; False when another replica holds it."""
    statement = select(maintenance_cursors.c.position).where(maintenance_cursors.c.name == CURSOR_NAME)
    if conn.dialect.name == "postgresql":
        conn.execute(
            postgresql_insert(maintenance_cursors)
            .values(name=CURSOR_NAME, position=None, updated_at=func.now())
            .on_conflict_do_nothing(index_elements=[maintenance_cursors.c.name])
        )
        row = conn.execute(statement.with_for_update(skip_locked=True)).first()
        return row.position if row is not None else False
    row = conn.execute(statement).first()
    if row is not None:
        return row.position
    conn.execute(insert(maintenance_cursors).values(name=CURSOR_NAME, position=None, updated_at=func.now()))
    return None


def _redact_run(conn: Any, events: Table, session_id: Any, sequence: int, payload: dict[str, Any]) -> int:
    run_id = payload.get("runId")
    log = payload.get("agentLog")
    if not isinstance(run_id, str) or not run_id or not isinstance(log, (str, type(None))):
        return 0
    log = log or ""
    retained = completion_reply(conn, events, session_id, run_id, log)
    if retained is None or not retire_copies(conn, session_id, run_id, log, retained):
        return 0
    conn.execute(
        update(events)
        .where(events.c.session_id == session_id, events.c.sequence == sequence)
        .values(payload={**payload, "agentLog": retained, "retentionApplied": True})
    )
    redacted = REDACTED_PAYLOAD[conn.dialect.name]
    total = int(retained != log)
    for event_type in STREAM_OUTPUT_EVENTS:
        result = conn.execute(
            update(events)
            .where(events.c.session_id == session_id)
            .where(events.c.type == event_type)
            .where(events.c.payload["compacted"].as_string().is_(None))
            .where(events.c.payload["runId"].as_string() == run_id)
            .values(payload=literal_column(redacted[event_type]))
        )
        total += result.rowcount or 0
    return total
