"""Durable plumbing for automations: the outbox, per-automation firing state,
and webhook secrets.

Outbox rows are written inside the task or session store's own transaction
(``store_transaction`` joins it), so an event and the automation's record of
it commit together or not at all. Only the database stores write them; the
file stores are test fixtures and run no automations. Routine ids are plain
text, not foreign keys: a row must outlive the routine it names.
"""

from __future__ import annotations

import hashlib
import hmac
import secrets
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import datetime, timedelta, UTC
from typing import Any

from sqlalchemy import delete, func, insert, inspect, or_, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

from ..engine import create_all_tables, shared_engine, store_transaction
from ...core.ids import new_database_id
from ..tables.automations import automation_outbox, automation_state, automation_webhook_secrets
from ..tables.tasks import tasks, task_sessions
from .discovery import candidate_ids, routing_page

AUTOMATION_LOCK_KEY = 738102401
STALE_CLAIM = timedelta(minutes=5)
# Pending events kept per automation; the rest are only counted.
MAX_PENDING_EVENTS = 20
# Occurrences whose outcome already fed the failure streak, newest last.
# Occurrences run one at a time, so a re-count can only come from a recent one
# flipping again (a retry); twenty covers that without growing forever.
MAX_COUNTED_OCCURRENCES = 20
SUBJECT_KEYS = (
    "id",
    "title",
    "status",
    "priority",
    "projectId",
    "assignedAgentId",
    "assignedTeamId",
    "ownerUserId",
    "assigneeUserId",
)


def subject_of(task: dict[str, Any]) -> dict[str, Any]:
    return {key: task[key] for key in SUBJECT_KEYS if task.get(key) is not None}


def _row(kind: str, event_type: str, **fields: Any) -> dict[str, Any]:
    return {"kind": kind, "event_type": event_type, "payload": {}, "depth": 0, **fields}


def task_outbox_rows(before: dict[str, Any] | None, after: dict[str, Any]) -> list[dict[str, Any]]:
    """Rows a task write produces. Routine definitions never fire triggers;
    occurrences fire only status changes, stamped with where they came from."""
    if after.get("isRoutine") or after.get("deletedAt"):
        return []
    origin = after.get("sourceRoutineId")
    provenance = {
        "source_type": "task",
        "source_id": after["id"],
        "origin_automation_id": origin,
        "depth": int(after.get("routineTriggerDepth") or 0) + 1 if origin else 0,
    }
    if before is None:
        if origin:
            return []
        return [_row("task_event", "task.created", payload={"subject": subject_of(after)}, **provenance)]
    rows = []
    outcome = occurrence_outcome(before, after) if origin else None
    if outcome:
        rows.append(
            _row("occurrence_outcome", f"occurrence.{outcome}", payload={"occurrenceId": after["id"]}, **provenance)
        )
    if before.get("status") != after.get("status"):
        payload = {"subject": subject_of(after), "from": before.get("status"), "to": after.get("status")}
        rows.append(_row("task_event", "task.status_changed", payload=payload, **provenance))
    return rows


def terminal_failure(task: dict[str, Any]) -> bool:
    """Whether ``task`` is blocked because its work definitively failed: the
    round's closeout (``execution_failed``) or a refused dispatch. A failed
    agent run inside a round (``agent_exit_failed``) is not one: the round may
    still repair it. Cancels, a person's block, and blocks with no recorded
    cause are not failures either."""
    attention = task.get("attention") if task.get("status") == "blocked" else None
    if not isinstance(attention, dict):
        return False
    return attention.get("code") == "execution_failed" or attention.get("source") == "dispatch"


def occurrence_outcome(before: dict[str, Any], after: dict[str, Any]) -> str | None:
    """``done`` or ``failed`` when an occurrence reaches that verdict in this
    write. A failure can land on an already-blocked occurrence: a failed
    agent run blocks it first, and the round's closeout confirms it."""
    if after.get("status") == "done" and before.get("status") != "done":
        return "done"
    if terminal_failure(after) and not terminal_failure(before):
        return "failed"
    return None


def session_outbox_rows(session_id: str, event: dict[str, Any]) -> list[dict[str, Any]]:
    if event.get("type") != "agent.completed" or event.get("status") not in ("completed", "failed"):
        return []
    payload = {"sessionId": session_id, "runId": event.get("runId"), "agent": event.get("agent")}
    if event["status"] == "failed" and event.get("error"):
        payload["error"] = str(event["error"])[:500]
    return [_row("run_event", f"run.{event['status']}", source_type="session", source_id=session_id, payload=payload)]


def record_session_outbox(conn: Any, session_id: str, session: dict[str, Any], event: dict[str, Any]) -> None:
    """Capture matching facts inside the completion transaction, before later edits."""
    # Summarizing a run must never recursively trigger run-event Automations.
    if event.get("type") == "agent.completed" and any(
        item.get("source") == "automation_report" and item.get("roundId") == session.get("activeRoundId")
        for item in reversed(session.get("collaborationRounds") or [])
    ):
        return
    rows = session_outbox_rows(session_id, event)
    if not rows:
        return
    task = conn.scalar(
        select(tasks.c.snapshot)
        .join(task_sessions, task_sessions.c.task_id == tasks.c.id)
        .where(task_sessions.c.session_id == session_id, tasks.c.is_routine.is_(False), tasks.c.deleted_at.is_(None))
        .order_by(tasks.c.id)
        .limit(1)
    )
    subject = (
        subject_of(task) if task else {"projectId": session.get("projectId"), "ownerUserId": session.get("ownerUserId")}
    )
    run: dict[str, Any] = next((run for run in session.get("agentRuns", []) if run.get("id") == event.get("runId")), {})
    if not subject.get("assignedAgentId") and run.get("logicalAgentId"):
        subject = {**subject, "assignedAgentId": run["logicalAgentId"]}
    origin = task.get("sourceRoutineId") if task else None
    rows[0].update(origin_automation_id=origin, depth=int(task.get("routineTriggerDepth") or 0) + 1 if origin else 0)
    rows[0]["payload"]["subject"] = subject
    insert_outbox_rows(conn, rows)


def insert_outbox_rows(conn: Any, rows: list[dict[str, Any]]) -> None:
    now = datetime.now(UTC)
    for row in rows:
        conn.execute(insert(automation_outbox).values(id=new_database_id(), created_at=now, claimed_at=None, **row))


def _empty_state(routine_id: str) -> dict[str, Any]:
    return {
        "routine_id": routine_id,
        "pending": False,
        "pending_events": [],
        "pending_dropped": 0,
        "pending_since": None,
        "fired_window_start": None,
        "fired_count": 0,
        "consecutive_failures": 0,
        "counted_occurrence_ids": [],
        "events_after": None,
    }


def _hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


class DatabaseAutomationStore:
    def __init__(self, database_url: str, *, create_schema: bool = False) -> None:
        self.engine = shared_engine(database_url)
        self._tick_state: ContextVar[dict[str, dict[str, Any]] | None] = ContextVar("automation_recipient_state", default=None)
        if create_schema:
            create_all_tables(self.engine)

    def verify_schema(self) -> None:
        with self.engine.connect() as conn:
            schema = inspect(conn)
            if not {
                "automation_outbox",
                "automation_state",
                "automation_webhook_secrets",
                "automation_scan_cursors",
                "automation_reports",
                "automation_report_deliveries",
                "automation_report_incidents",
            } <= set(schema.get_table_names()) or not {
                "routing_before",
                "routing_after_created_at",
                "routing_after_id",
                "routed_at",
            } <= {column["name"] for column in schema.get_columns("automation_outbox")}:
                raise RuntimeError("Automation discovery requires migrations through 20261219_0149 for reporting.")

    def candidate_ids(self, *, limit: int, now: datetime) -> list[str]:
        return candidate_ids(self.engine, limit=limit, now=now)

    def routing_page(
        self, *, limit: int, before: datetime, after_created_at: datetime | None = None, after_id: str | None = None
    ) -> list[dict[str, Any]]:
        return routing_page(
            self.engine, limit=limit, before=before, after_created_at=after_created_at, after_id=after_id
        )

    def advance_routing(self, row_id: str, before: datetime, last: dict[str, Any]) -> None:
        with store_transaction(self.engine) as conn:
            conn.execute(
                update(automation_outbox)
                .where(automation_outbox.c.id == row_id)
                .values(
                    routing_before=before,
                    routing_after_created_at=last["createdAt"],
                    routing_after_id=last["id"],
                    routed_at=datetime.now(UTC),
                )
            )

    def release_outbox(self, ids: list[str]) -> None:
        if ids:
            with store_transaction(self.engine) as conn:
                conn.execute(update(automation_outbox).where(automation_outbox.c.id.in_(ids)).values(claimed_at=None))

    def enqueue_webhook(self, routine_id: str, payload: Any) -> None:
        row = _row("webhook", "webhook", target_routine_id=routine_id, payload={"body": payload})
        with store_transaction(self.engine) as conn:
            insert_outbox_rows(conn, [row])

    def enqueue_manual(self, routine_id: str) -> None:
        with store_transaction(self.engine) as conn:
            insert_outbox_rows(conn, [_row("manual", "manual", target_routine_id=routine_id)])

    def claim_outbox(self, limit: int, now: datetime) -> list[dict[str, Any]]:
        claimable = or_(automation_outbox.c.claimed_at.is_(None), automation_outbox.c.claimed_at < now - STALE_CLAIM)
        claimed: list[dict[str, Any]] = []
        with store_transaction(self.engine) as conn:
            rows = (
                conn.execute(
                    select(automation_outbox)
                    .where(claimable)
                    .order_by(
                        func.coalesce(automation_outbox.c.routed_at, automation_outbox.c.created_at),
                        automation_outbox.c.id,
                    )
                    .limit(limit)
                )
                .mappings()
                .all()
            )
            for row in rows:
                won = (
                    conn.execute(
                        update(automation_outbox)
                        .where(automation_outbox.c.id == row["id"], claimable)
                        .values(claimed_at=now)
                    ).rowcount
                    == 1
                )
                if won:
                    claimed.append({key: row[key] for key in row.keys() if key != "claimed_at"})
        return claimed

    def delete_outbox(self, ids: list[str]) -> None:
        if ids:
            with store_transaction(self.engine) as conn:
                conn.execute(delete(automation_outbox).where(automation_outbox.c.id.in_(ids)))

    def prune_outbox(self, before: datetime, *, limit: int = 1000) -> int:
        with store_transaction(self.engine) as conn:
            expired = (
                select(automation_outbox.c.id)
                .where(automation_outbox.c.created_at < before)
                .order_by(automation_outbox.c.created_at, automation_outbox.c.id)
                .limit(limit)
            )
            return conn.execute(delete(automation_outbox).where(automation_outbox.c.id.in_(expired))).rowcount

    @contextmanager
    def recipient_state_scope(self) -> Iterator[None]:
        """Reuse the recipient's state inside one locked tick savepoint."""
        token = self._tick_state.set({})
        try:
            yield
        finally:
            self._tick_state.reset(token)

    def get_state(self, routine_id: str) -> dict[str, Any]:
        cached = self._tick_state.get()
        if cached is not None and routine_id in cached:
            return cached[routine_id]
        with store_transaction(self.engine) as conn:
            row = conn.execute(select(automation_state).where(
                automation_state.c.routine_id == routine_id,
            )).mappings().first()
        state = {**dict(row), "counted_occurrence_ids": list(row["counted_occurrence_ids"] or [])} if row else _empty_state(routine_id)
        if cached is not None:
            cached[routine_id] = state
        return state

    def save_state(self, routine_id: str, state: dict[str, Any]) -> None:
        values = {key: value for key, value in state.items() if key != "routine_id"}
        with store_transaction(self.engine) as conn:
            dialect_insert = pg_insert if conn.dialect.name == "postgresql" else sqlite_insert
            statement = dialect_insert(automation_state).values(routine_id=routine_id, **values)
            conn.execute(statement.on_conflict_do_update(
                index_elements=[automation_state.c.routine_id],
                set_={key: statement.excluded[key] for key in values},
            ))
        cached = self._tick_state.get()
        if cached is not None:
            cached[routine_id] = {**state, "routine_id": routine_id}

    def mark_pending(self, routine_id: str, event: dict[str, Any], now: datetime) -> None:
        """Park ``event`` on the automation's pending state. Past
        ``MAX_PENDING_EVENTS`` an event is counted, not kept."""
        with store_transaction(self.engine):
            state = self.get_state(routine_id)
            events = list(state["pending_events"])
            dropped = int(state["pending_dropped"])
            if len(events) < MAX_PENDING_EVENTS:
                events = [*events, event]
            else:
                dropped += 1
            self.save_state(
                routine_id,
                {
                    **state,
                    "pending": True,
                    "pending_events": events,
                    "pending_dropped": dropped,
                    "pending_since": state["pending_since"] or now,
                },
            )

    def clear_state(self, routine_id: str) -> None:
        """Forget pending events but keep the rate window and the failure
        streak: a fired automation still counts toward its hourly cap, and
        dropping stale events says nothing about how its runs went."""
        current = self.get_state(routine_id)
        self.save_state(
            routine_id,
            {
                **_empty_state(routine_id),
                "fired_window_start": current["fired_window_start"],
                "fired_count": current["fired_count"],
                "consecutive_failures": current["consecutive_failures"],
                "events_after": current["events_after"],
                "counted_occurrence_ids": current["counted_occurrence_ids"],
            },
        )

    def reset_rate_window(self, routine_id: str) -> None:
        """Start over completely: pending events, the rate window, and the
        failure streak. Which occurrences were counted stays, so an old one
        flipping again after a resume still counts only once."""
        current = self.get_state(routine_id)
        self.save_state(
            routine_id,
            {
                **_empty_state(routine_id),
                "events_after": current["events_after"],
                "counted_occurrence_ids": current["counted_occurrence_ids"],
            },
        )

    def set_events_after(self, routine_id: str, after: datetime) -> None:
        """A resume ignores older outbox deliveries, including broadcast retries."""
        state = self.get_state(routine_id)
        self.save_state(routine_id, {**state, "events_after": after})

    def record_outcome(self, routine_id: str, occurrence_id: str, failed: bool) -> int | None:
        """Count one finished occurrence: a failure extends the streak, a
        success ends it. Each occurrence counts once; a repeat returns
        ``None``. Otherwise returns the new consecutive-failure count."""
        with store_transaction(self.engine):
            state = self.get_state(routine_id)
            counted = list(state.get("counted_occurrence_ids") or [])
            if occurrence_id in counted:
                return None
            count = int(state.get("consecutive_failures") or 0) + 1 if failed else 0
            self.save_state(
                routine_id,
                {
                    **state,
                    "consecutive_failures": count,
                    "counted_occurrence_ids": [*counted, occurrence_id][-MAX_COUNTED_OCCURRENCES:],
                },
            )
        return count

    def reset_failures(self, routine_id: str) -> None:
        """A resumed automation starts its failure count over; its rate window
        stays, so pausing and resuming cannot bypass the hourly cap."""
        with store_transaction(self.engine) as conn:
            conn.execute(
                update(automation_state)
                .where(automation_state.c.routine_id == routine_id)
                .values(consecutive_failures=0)
            )

    def list_pending_states(self) -> list[dict[str, Any]]:
        with store_transaction(self.engine) as conn:
            rows = conn.execute(select(automation_state).where(automation_state.c.pending.is_(True))).mappings().all()
        return [dict(row) for row in rows]

    def set_webhook_secret(self, routine_id: str) -> str:
        token = secrets.token_urlsafe(32)
        with store_transaction(self.engine) as conn:
            conn.execute(
                delete(automation_webhook_secrets).where(automation_webhook_secrets.c.routine_id == routine_id)
            )
            conn.execute(
                insert(automation_webhook_secrets).values(
                    routine_id=routine_id, secret_hash=_hash(token), created_at=datetime.now(UTC)
                )
            )
        return token

    def verify_webhook_secret(self, routine_id: str, token: str) -> bool:
        with store_transaction(self.engine) as conn:
            stored = conn.scalar(
                select(automation_webhook_secrets.c.secret_hash).where(
                    automation_webhook_secrets.c.routine_id == routine_id
                )
            )
        return bool(stored) and hmac.compare_digest(stored, _hash(token))

    def has_webhook_secret(self, routine_id: str) -> bool:
        with store_transaction(self.engine) as conn:
            found = conn.scalar(
                select(automation_webhook_secrets.c.routine_id).where(
                    automation_webhook_secrets.c.routine_id == routine_id
                )
            )
        return found is not None

    def delete_webhook_secret(self, routine_id: str) -> None:
        with store_transaction(self.engine) as conn:
            conn.execute(
                delete(automation_webhook_secrets).where(automation_webhook_secrets.c.routine_id == routine_id)
            )

    def forget_routines(self, routine_ids: list[str]) -> None:
        """Drop every trace of hard-deleted routines: state, rate window, and webhook secret."""
        if not routine_ids:
            return
        with store_transaction(self.engine) as conn:
            conn.execute(delete(automation_state).where(automation_state.c.routine_id.in_(routine_ids)))
            conn.execute(
                delete(automation_webhook_secrets).where(automation_webhook_secrets.c.routine_id.in_(routine_ids))
            )
