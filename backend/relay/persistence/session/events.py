"""Appending thread events and reading them back in pages.

A mixin of ``DatabaseSessionStore``; it shares the store's engine and tables
(declared on ``SessionStoreState``) and is not used on its own.
"""

from __future__ import annotations

import time
from collections.abc import Callable
from typing import Any
from loguru import logger
from sqlalchemy import (
    LargeBinary,
    Text,
    bindparam,
    case,
    cast,
    delete,
    func,
    insert,
    literal_column,
    or_,
    select,
    text,
    update,
)
from sqlalchemy.exc import IntegrityError
from ..automation.store import record_session_outbox
from .reducer import SNAPSHOT_NEUTRAL_SESSION_EVENTS, apply_session_event
from ...core.ids import new_database_id
from ..engine import publish_database_notification, store_transaction
from ..events import relay_event
from ..notification.store import insert_notification_rows
from ...notifications.rules import workflow_decision_rows
from .rows import (
    _canonical_database_session_id,
    compact_session_snapshot,
    session_event_cursor_expression,
    session_event_to_row,
    session_run_token_usage_to_row,
    session_to_row,
)
from .state import SessionStoreState


def _payload_field(pg: bool, key: str) -> str:
    """SQL text reading one scalar field of the event payload in either dialect."""
    return (
        f"session_events.payload->>'{key}'"
        if pg
        else f"json_extract(session_events.payload, '$.{key}')"
    )


class SessionEventRows(SessionStoreState):
    def append_event(
        self,
        session_id: str,
        event: dict[str, Any],
        *,
        hydrate_events: bool = True,
    ) -> dict[str, Any]:
        for attempt in range(3):
            try:
                session = self._append_event_once(session_id, event)
                self._notify_event(session_id)
                return self.get_session(session_id) if hydrate_events else session
            except IntegrityError:
                if attempt == 2:
                    raise
                time.sleep(0.01 * (attempt + 1))
        raise RuntimeError("unreachable")

    def _append_event_once(
        self, session_id: str, event: dict[str, Any]
    ) -> dict[str, Any]:
        if event.get("type") in SNAPSHOT_NEUTRAL_SESSION_EVENTS:
            return self._append_neutral_event(session_id, event)
        with store_transaction(self.engine) as conn:
            row = self._locked_session_row(conn, session_id)
            session_pk = row["id"]
            if event.get("type") == "session.deletion_requested" and (row["snapshot"] or {}).get("deletionRequestedAt"):
                return row["snapshot"]
            sequence = int(row["version"] or 0)
            snapshot = row["snapshot"] or {}
            title = None
            if event.get("type") == "user.message" and snapshot.get("projectLeadDiscussion"):
                words = str(event.get("text") or "").split()
                if words:
                    prior = list(conn.execute(
                        select(self.events.c.type).where(
                            self.events.c.session_id == session_pk,
                            self.events.c.type.in_(["user.message", "session.renamed"]),
                        ).limit(3)
                    ).scalars())
                    if prior == ["session.renamed"]:
                        text = " ".join(words)
                        title = text if len(text) <= 80 else text[:79].rstrip() + "…"
            conn.execute(
                insert(self.events).values(
                    **session_event_to_row(session_pk, sequence, event)
                )
            )
            session = apply_session_event(
                compact_session_snapshot(
                    snapshot, event_count=sequence + 1
                ),
                event,
                retain_event=False,
            )
            if title:
                renamed = relay_event("session.renamed", session_id, {"title": title})
                conn.execute(insert(self.events).values(
                    **session_event_to_row(session_pk, sequence + 1, renamed)
                ))
                session = apply_session_event(
                    compact_session_snapshot(session, event_count=sequence + 2),
                    renamed, retain_event=False,
                )
            conn.execute(
                update(self.sessions)
                .where(self.sessions.c.id == session_pk)
                .values(
                    **session_to_row(
                        session, version=sequence + 1 + int(title is not None), database_id=session_pk
                    )
                )
            )
            self._project_appended_event(conn, session_id, session_pk, session, event)
            publish_database_notification(
                conn,
                self.engine,
                self._event_changes.database_channel,
                f"session:{session_id}",
            )
        logger.debug(
            "Database session event appended",
            session_id=session_id,
            event_type=event.get("type"),
        )
        return session

    def _locked_session_row(self, conn: Any, session_id: str) -> Any:
        """The session's id, snapshot, and version, locked for this transaction."""
        row = (
            conn.execute(
                select(
                    self.sessions.c.id,
                    self.sessions.c.snapshot,
                    self.sessions.c.version,
                )
                .where(self.sessions.c.id == session_id)
                .with_for_update()
            )
            .mappings()
            .first()
        )
        if not row:
            raise KeyError(session_id)
        return row

    def _project_appended_event(
        self,
        conn: Any,
        session_id: str,
        session_pk: str,
        session: dict[str, Any],
        event: dict[str, Any],
    ) -> None:
        """Write what the event feeds besides the snapshot: outbox, files, runs, usage."""
        if self.emit_automation_events:
            record_session_outbox(conn, session_id, session, event)
        if str(event.get("type", "")).startswith("workflow."):
            insert_notification_rows(conn, workflow_decision_rows(session))
        if event.get("type") == "artifact.created":
            self._index_workspace_files(conn, session_pk, session, [event["artifact"]])
        if event.get("type") == "agent.completed":
            self._sync_run_token_usage(
                conn, session_pk, session, str(event.get("runId") or "")
            )
        elif event.get("type") == "agent.started":
            run = next(
                (
                    item
                    for item in session.get("agentRuns") or []
                    if item.get("id") == event.get("runId")
                ),
                None,
            )
            if run:
                self._insert_agent_run(conn, session_pk, run)

    def _append_neutral_event(
        self, session_id: str, event: dict[str, Any]
    ) -> dict[str, Any]:
        """Append an event that changes no projection field.

        Bumping ``version`` in place both reserves the sequence and takes the
        same row lock the full path takes, without reading or rewriting the
        snapshot. ``version`` is unindexed, so PostgreSQL can apply it as a HOT
        update. Returns only the identity and new event count; callers that
        want the session ask for it with ``hydrate_events``.
        """
        with store_transaction(self.engine) as conn:
            version = conn.scalar(
                update(self.sessions)
                .where(self.sessions.c.id == session_id)
                .values(version=self.sessions.c.version + 1)
                .returning(self.sessions.c.version)
            )
            if version is None:
                raise KeyError(session_id)
            conn.execute(
                insert(self.events).values(
                    **session_event_to_row(session_id, int(version) - 1, event)
                )
            )
            publish_database_notification(
                conn,
                self.engine,
                self._event_changes.database_channel,
                f"session:{session_id}",
            )
        return {"id": session_id, "eventCount": int(version)}

    def scan_session_history(
        self, session_id: str, *, before: int, emit: Callable[[dict[str, Any] | str], int],
    ) -> tuple[int, dict[str, Any]]:
        """Visit events in sequence through a Thread header's exclusive boundary."""
        events = self.events.c
        payload = events.payload
        postgres = self.engine.dialect.name == "postgresql"
        has_log = payload.op("?")("agentLog") if postgres else func.json_type(payload, "$.agentLog").is_not(None)
        completed_log = (events.type == "agent.completed") & has_log
        statement = select(
            cast(payload, Text) if postgres else payload,
            case((completed_log, payload["runId"].as_string())),
            case((completed_log, payload["agentLog"])),
        ).where(
            events.session_id == _canonical_database_session_id(session_id),
            events.sequence < before,
        ).order_by(events.sequence).execution_options(stream_results=True)
        count = 0
        logs: dict[str, Any] = {}
        with store_transaction(self.engine) as conn, conn.execute(statement) as rows:
            fetch_size, next_fetch_limit = 1, 7
            while batch := rows.fetchmany(fetch_size):
                batch_bytes = 0
                for event, run_id, log in batch:
                    batch_bytes += emit(event)
                    if run_id is not None:
                        logs[run_id] = log
                count += len(batch)
                # Estimate from encoded bytes so large output events use smaller fetches.
                fetch_size = max(1, min(next_fetch_limit, 512 * 1024 * len(batch) // max(1, batch_bytes)))
                next_fetch_limit = 64
                del batch
        return count, logs

    def read_event_page(
        self,
        session_id: str,
        *,
        after_event_id: str | None = None,
        after_sequence: int | None = None,
        limit: int = 256,
        max_bytes: int | None = None,
    ) -> dict[str, Any]:
        """Read an event tail directly from the append-only event table."""
        with store_transaction(self.engine) as conn:
            session = (
                conn.execute(
                    select(
                        self.sessions.c.id,
                        self.sessions.c.status,
                        self.sessions.c.version,
                    ).where(self.sessions.c.id == session_id)
                )
                .mappings()
                .first()
            )
            if not session:
                raise KeyError(session_id)

            version = int(session["version"] or 0)
            cursor_reset = False
            if after_sequence is not None:
                if after_sequence > version:
                    start = 0
                    cursor_reset = True
                else:
                    start = max(0, after_sequence)
            elif after_event_id:
                cursor = conn.scalar(
                    select(self.events.c.sequence).where(
                        self.events.c.session_id == session["id"],
                        session_event_cursor_expression(self.events) == after_event_id,
                    )
                )
                if cursor is None:
                    start = 0
                    cursor_reset = True
                else:
                    start = int(cursor) + 1
            else:
                start = 0

            sequence, payload = self.events.c.sequence, self.events.c.payload
            statement = select(sequence, payload).where(
                self.events.c.session_id == session["id"], sequence >= start,
            ).order_by(sequence).limit(max(1, limit))
            if max_bytes is None:
                rows = conn.execute(statement).mappings().all()
            elif session["status"] == "running" and version <= start + 1:
                # A live notification often has only one event. The first
                # event always fits by itself, so it needs no streamed cursor.
                rows = conn.execute(statement.limit(1)).mappings().all()
            else:
                rows = self._bounded_event_rows(conn, statement, max_bytes)
            next_sequence = int(rows[-1]["sequence"]) + 1 if rows else start
            return {
                "events": [row["payload"] for row in rows],
                "sequences": [int(row["sequence"]) for row in rows],
                "nextSequence": next_sequence,
                "version": version,
                "status": session["status"],
                "cursorReset": cursor_reset,
            }

    def _bounded_event_rows(self, conn: Any, statement: Any, max_bytes: int) -> list[Any]:
        # A PostgreSQL server-side cursor only sizes and transfers rows as
        # they are fetched. Size the next fetch from the last batch so a few
        # large events do not repeatedly pull a full block past the budget.
        bounded = statement.add_columns(self._event_payload_bytes().label("bytes")).execution_options(stream_results=True)
        # SQLAlchemy prefetches one row when opening the streamed result.
        # Use that row to size the rest of the initial fetch.
        remaining, fetch_size, next_fetch_limit = max_bytes, 1, 7
        rows: list[Any] = []
        with conn.execute(bounded) as result:
            records = result.mappings()
            while batch := records.fetchmany(fetch_size):
                batch_bytes = 0
                for row in batch:
                    size = row["bytes"]
                    if rows and size > remaining:
                        return rows
                    # An oversized first event still advances the cursor.
                    rows.append(row)
                    remaining -= size
                    if remaining <= 0:
                        return rows
                    batch_bytes += size
                fetch_size = max(1, min(next_fetch_limit, remaining * len(batch) // max(1, batch_bytes)))
                next_fetch_limit = 16
        return rows

    def read_transcript_page(
        self, session_id: str, *, before: int, limit: int, max_bytes: int,
    ) -> tuple[int, list[dict[str, Any]]]:
        """Read a contiguous suffix before an exclusive sequence boundary."""
        sequence, payload = self.events.c.sequence, self.events.c.payload
        size = self._event_payload_bytes()
        candidates = (
            select(sequence, size.label("bytes"))
            .where(self.events.c.session_id == session_id, sequence < before)
            .order_by(sequence.desc()).limit(limit).subquery()
        )
        sized = select(
            candidates.c.sequence,
            func.sum(candidates.c.bytes).over(
                order_by=candidates.c.sequence.desc(), rows=(None, 0),
            ).label("total_bytes"),
        ).subquery()
        # Always make progress even when an individual event exceeds the budget.
        statement = (
            select(sequence, payload)
            .join(sized, sized.c.sequence == sequence)
            .where(self.events.c.session_id == session_id,
                   or_(sized.c.total_bytes <= max_bytes, sequence == before - 1))
            .order_by(sequence)
        )
        with store_transaction(self.engine) as conn:
            rows = conn.execute(statement).all()
        return (int(rows[0].sequence) if rows else before), [row.payload for row in rows]

    def _event_payload_bytes(self) -> Any:
        payload = self.events.c.payload
        if self.engine.dialect.name == "postgresql":
            return func.octet_length(cast(payload, Text))
        return func.length(cast(payload, LargeBinary))

    def run_output_tail(self, session_id: str, run_id: str, *, max_chars: int) -> str:
        """Read the fallback transcript from committed output in stream order."""
        return self._output_tail(session_id, run_id, max_chars, stdout_only=False)

    def review_output_tail(self, session_id: str, run_id: str, *, max_chars: int, start: int = 0) -> str:
        """A live owner instruction can change the goal. Respect it without forwarding its text."""
        pg = self.engine.dialect.name == "postgresql"
        with store_transaction(self.engine) as conn:
            if conn.scalar(select(self.events.c.sequence).where(
                self.events.c.session_id == session_id, self.events.c.type == "user.live_message",
                literal_column(_payload_field(pg, "runId")) == run_id,
            ).limit(1)) is not None:
                return ""
            return self._output_tail(session_id, run_id, max_chars, stdout_only=True, start=start)

    def _output_tail(self, session_id: str, run_id: str, max_chars: int, *, stdout_only: bool, start: int = 0) -> str:
        if max_chars <= 0:
            return ""
        pg = self.engine.dialect.name == "postgresql"
        statement = (
            select(self.events.c.payload)
            .where(
                self.events.c.session_id == session_id,
                self.events.c.type.in_((literal_column("'agent.output'"), literal_column("'agent.output.batch'"))),
                literal_column(_payload_field(pg, "runId")) == run_id,
            )
            .order_by(self.events.c.sequence.desc())
            .execution_options(yield_per=8)
        )
        if stdout_only:
            statement = statement.where(self.events.c.sequence >= start).limit(64)
        remaining = max_chars
        chunks: list[str] = []
        with store_transaction(self.engine) as conn, conn.execute(statement) as result:
            for event in result.scalars():
                entries = event.get("entries") if event.get("type") == "agent.output.batch" else [event]
                if not isinstance(entries, list):
                    continue
                for entry in reversed(entries):
                    if not isinstance(entry, dict) or (stdout_only and entry.get("stream") != "stdout"):
                        continue
                    value = entry.get("text")
                    if isinstance(value, str) and value:
                        chunks.append(value[-remaining:])
                        remaining -= len(chunks[-1])
                        if not remaining:
                            return "".join(reversed(chunks))
        return "".join(reversed(chunks))

    def run_output_sequences(self, session_id: str, run_id: str) -> dict[str, int]:
        """The highest streamed sequence per stream one run has already logged.

        ``agent.output`` and ``agent.collaboration`` carry one sequence each
        (the latter on the ``collaboration`` stream); ``agent.output.batch``
        carries one per entry. Aggregated in SQL so a run's dedupe cursor is
        one query over its own rows, never a replay of the whole thread.
        """
        pg = self.engine.dialect.name == "postgresql"
        seen: dict[str, int] = {}

        def note(stream: Any, sequence: Any) -> None:
            if isinstance(stream, str) and sequence is not None:
                seen[stream] = max(seen.get(stream, -1), int(sequence))

        with store_transaction(self.engine) as conn:
            # PostgreSQL refuses a constant GROUP BY ("non-integer constant"),
            # so the collaboration stream groups by its one event type instead.
            for stream_expr, group_key, event_type in (
                (_payload_field(pg, "stream"), literal_column(_payload_field(pg, "stream")), "agent.output"),
                ("'collaboration'", self.events.c.type, "agent.collaboration"),
            ):
                for stream, sequence in conn.execute(
                    select(
                        literal_column(stream_expr),
                        func.max(literal_column(f"CAST({_payload_field(pg, 'sequence')} AS BIGINT)")),
                    )
                    .where(
                        self.events.c.session_id == session_id,
                        # A fixed type lets PostgreSQL use the partial run index
                        # even when psycopg reuses a generic plan.
                        self.events.c.type == literal_column(f"'{event_type}'"),
                        literal_column(_payload_field(pg, "runId")) == run_id,
                    )
                    .group_by(group_key)
                ):
                    note(stream, sequence)
            entries = (
                "jsonb_array_elements(session_events.payload->'entries')"
                if pg
                else "json_each(json_extract(session_events.payload, '$.entries'))"
            )
            entry_field = (
                "e.value->>'{0}'" if pg else "json_extract(e.value, '$.{0}')"
            )
            batch_rows = conn.execute(
                text(
                    f"SELECT {entry_field.format('stream')} AS stream, "
                    f"MAX(CAST({entry_field.format('sequence')} AS BIGINT)) AS sequence "
                    f"FROM session_events, {entries} AS e "
                    "WHERE session_events.session_id = :session_id "
                    "AND session_events.type = 'agent.output.batch' "
                    f"AND {_payload_field(pg, 'runId')} = :run_id "
                    f"GROUP BY {entry_field.format('stream')}"
                ).bindparams(
                    bindparam("session_id", session_id, type_=self.events.c.session_id.type),
                    bindparam("run_id", run_id),
                )
            )
            for stream, sequence in batch_rows:
                note(stream, sequence)
        return seen

    def has_agent_run(self, logical_agent_id: str, placement_ids: set[str]) -> bool:
        """Use indexed run projections rather than scanning session snapshots."""
        predicates = [self.agent_runs.c.logical_agent_id == logical_agent_id]
        if placement_ids:
            predicates.append(self.agent_runs.c.placement_id.in_(placement_ids))
        with store_transaction(self.engine) as conn:
            return (
                conn.execute(
                    select(self.agent_runs.c.id).where(or_(*predicates)).limit(1)
                ).first()
                is not None
            )

    def _insert_agent_run(
        self, conn: Any, session_pk: str, run: dict[str, Any]
    ) -> None:
        if not run.get("logicalAgentId") and not run.get("placementId"):
            return
        exists = conn.execute(
            select(self.agent_runs.c.id)
            .where(self.agent_runs.c.session_id == session_pk)
            .where(self.agent_runs.c.run_id == run["id"])
        ).first()
        if exists:
            return
        conn.execute(
            insert(self.agent_runs).values(
                id=new_database_id(),
                session_id=session_pk,
                run_id=run["id"],
                logical_agent_id=run.get("logicalAgentId"),
                placement_id=run.get("placementId"),
            )
        )

    def _events_for_session(
        self, conn: Any, session_pk: str, event_types: tuple[str, ...] | None = None,
        *, before_sequence: int | None = None,
    ) -> list[dict[str, Any]]:
        statement = select(self.events.c.payload).where(self.events.c.session_id == session_pk)
        if event_types is not None:
            statement = statement.where(self.events.c.type.in_(event_types))
        if before_sequence is not None:
            statement = statement.where(self.events.c.sequence < before_sequence)
        return list(conn.scalars(statement.order_by(self.events.c.sequence)))

    def _sync_run_token_usage(
        self, conn: Any, session_pk: str, session: dict[str, Any], run_id: str
    ) -> None:
        row = session_run_token_usage_to_row(session_pk, session, run_id)
        existing_id = conn.scalar(
            select(self.run_token_usage.c.id)
            .where(self.run_token_usage.c.session_id == session_pk)
            .where(self.run_token_usage.c.run_id == run_id)
        )
        if row:
            if existing_id:
                conn.execute(
                    update(self.run_token_usage)
                    .where(self.run_token_usage.c.id == existing_id)
                    .values({**row, "id": existing_id})
                )
            else:
                conn.execute(insert(self.run_token_usage).values(**row))
        elif existing_id:
            conn.execute(
                delete(self.run_token_usage).where(
                    self.run_token_usage.c.id == existing_id
                )
            )
