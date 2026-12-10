"""Run requests: creation, claims (dispatch, terminal, recovery), and guarded updates.

A mixin of ``DatabaseDaemonStore``; it shares the store's engine and tables
(declared on ``DaemonStoreState``) and is not used on its own.
"""

from __future__ import annotations

from datetime import timedelta
from functools import partial
from typing import Any
from sqlalchemy import (
    bindparam,
    case,
    func,
    insert,
    literal,
    or_,
    select,
    true,
    update,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.exc import IntegrityError
from sqlalchemy.sql.selectable import FromClause
from ..db_time import require_db_time
from ..events import daemon_event
from ...core.ids import new_database_id, now_iso
from ..engine import after_store_commit, publish_database_notification, store_transaction
from ...core.thread_queue import THREAD_QUEUE_READY_PREFIX
from ..tables.daemon import ACTIVE_RUN_REQUEST_STATUSES, active_run_request, nodes, run_requests
from .rules import _assert_node_run_request_capacity
from ...core.daemon_records import (
    assignment_runtime,
    runtime_run_capacity,
    DISPATCH_CLAIM_EXPIRES_STATE_KEY,
    DISPATCH_CLAIM_ID_STATE_KEY,
    EXECUTION_INTERRUPTED_STATE_KEY,
    RUNTIME_STARTED_COMMAND_STATE_KEY,
    TERMINAL_CLAIM_EXPIRES_STATE_KEY,
    TERMINAL_CLAIM_ID_STATE_KEY,
    TERMINAL_DAEMON_STATUSES,
    TERMINAL_EVENT_STATE_KEY,
    ThreadRunActiveError,
)
from ..sql import jsonb_fields, set_json_field
from .rows import (
    lease_expires_at,
    row_to_command,
    row_to_run_request,
    run_request_to_row,
)
from .state import DaemonStoreState
from .workspace_queue import preferred_workspace_session
from ..tables.sessions import sessions
from ..workspace import thread_workspace_statement


_THREAD_RESERVATION_LOCK = select(
    sessions.c.snapshot["deletionRequestedAt"].label("deletion_requested"),
).where(sessions.c.id == bindparam("thread_id")).with_for_update()
_NODE_RESERVATION_LOCK = select(
    nodes.c.id, nodes.c.max_concurrent_runs,
).where(nodes.c.id == bindparam("node_id")).with_for_update()

# Other active requests contribute to capacity and ownership checks.
# Only a retry returns a complete persisted request.
_RESERVATION_RETRY = run_requests.c.id == bindparam("request_id")
_ACTIVE_RESERVATIONS = select(*(
    case((_RESERVATION_RETRY, column)).label(column.name)
    if column.name in {"assignments", "state", "task_goal", "error"} else column
    for column in run_requests.c
)).where(run_requests.c.node_id == bindparam("node_id"), active_run_request)
_ACTIVE_RESERVATIONS_WITH_PARENT = _ACTIVE_RESERVATIONS.add_columns(
    run_requests.c.state["_relay_parallel_workflow"].label("parallel_workflow"),
)

_LINKED_RECOVERY_STATE = ("_relay_stop_command_id", EXECUTION_INTERRUPTED_STATE_KEY)
_RECOVERY_PAYLOAD_FIELDS = {"task_goal", "assignments", "state"}
_RECOVERY_BATCH = select(run_requests).where(
    active_run_request,
    or_(run_requests.c.recovery_after.is_(None), run_requests.c.recovery_after <= bindparam("recovery_now")),
).order_by(run_requests.c.recovery_after.asc().nulls_first(), run_requests.c.id).limit(
    bindparam("recovery_limit"),
).with_for_update(skip_locked=True).subquery("recovery_batch")


def _recovery_claim_statement(*, postgres: bool) -> Any:
    requests = _RECOVERY_BATCH.c
    linked = (requests.status == "running") & requests.current_command_id.is_not(None)
    source: FromClause = _RECOVERY_BATCH
    if postgres:
        # Expand the two recovery markers together. Separate JSONB reads can
        # each decompress the same large Run Request state.
        # A malformed legacy state must not prevent its neighbors from being claimed.
        marker_state = case(
            (linked & (func.jsonb_typeof(requests.state) == "object"), requests.state),
            else_=literal({}, type_=JSONB),
        )
        fields = jsonb_fields(marker_state, *_LINKED_RECOVERY_STATE)
        source = source.join(fields, true())
        state_columns = tuple(fields.c[key] for key in _LINKED_RECOVERY_STATE)
    else:
        state_columns = tuple(case((linked, requests.state[key])).label(key) for key in _LINKED_RECOVERY_STATE)
    return select(*(
        case((~linked, column)).label(column.name) if column.name in _RECOVERY_PAYLOAD_FIELDS else column
        for column in requests
    ), *state_columns).select_from(source).order_by(requests.recovery_after.asc().nulls_first(), requests.id)


_POSTGRES_RECOVERY_CLAIM = _recovery_claim_statement(postgres=True)
_SQLITE_RECOVERY_CLAIM = _recovery_claim_statement(postgres=False)


class RunRequestRows(DaemonStoreState):
    def _notify_thread_queue_after_release(
        self, conn: Any, current: dict[str, Any], updated: dict[str, Any]
    ) -> None:
        channel = self._thread_queue_changes.database_channel
        if (not channel or current["status"] not in ACTIVE_RUN_REQUEST_STATUSES
                or updated["status"] not in TERMINAL_DAEMON_STATUSES):
            return
        snapshot = sessions.c.snapshot
        queued = conn.scalar(select(sessions.c.id).where(
            sessions.c.id == current["sessionId"],
            snapshot["messageQueue"]["messages"][0]["id"].as_string().is_not(None),
            snapshot["messageQueue"]["paused"].as_boolean().is_(False),
        ))
        if queued:
            key = f"{THREAD_QUEUE_READY_PREFIX}{queued}"
            publish_database_notification(conn, self.engine, channel, key)
            after_store_commit(self.engine, partial(self._thread_queue_changes.fire, key))

    def create_run_request(self, request: dict[str, Any]) -> dict[str, Any]:
        now = now_iso()
        record = {
            "id": request.get("id") or new_database_id(),
            "status": "running",
            "currentIndex": 0,
            "createdAt": now,
            "updatedAt": now,
            **request,
        }
        try:
            with store_transaction(self.engine) as conn:
                session_store = getattr(self, "session_store", None)
                if session_store and getattr(session_store, "engine", None) is self.engine:
                    # Same lock as deletion and event append, before node locks.
                    # Read the marker itself so legacy snapshots also block admission.
                    thread = conn.execute(
                        _THREAD_RESERVATION_LOCK, {"thread_id": record["sessionId"]},
                    ).one_or_none()
                    if thread is None:
                        raise KeyError(record["sessionId"])
                    if thread.deletion_requested:
                        raise ValueError("Thread deletion has been requested.")
                elif session_store and session_store.get_session_header(record["sessionId"]).get("deletionRequestedAt"):
                    raise ValueError("Thread deletion has been requested.")
                # The node row is the cross-replica capacity mutex. PostgreSQL
                # serializes all reservations for one node while unrelated
                # nodes remain independent.
                node_row = (
                    conn.execute(_NODE_RESERVATION_LOCK, {"node_id": record["nodeId"]})
                    .mappings()
                    .first()
                )
                if not node_row:
                    raise KeyError(record["nodeId"])
                node_pk = node_row["id"]
                parent_id = record.get("parentRequestId")
                statement = _ACTIVE_RESERVATIONS_WITH_PARENT if parent_id else _ACTIVE_RESERVATIONS
                active_rows = conn.execute(
                    statement, {"request_id": record["id"], "node_id": node_pk},
                ).mappings().all()
                idempotent = next(
                    (item for item in active_rows if str(item["id"]) == record["id"]), None,
                )
                if idempotent is not None:
                    return row_to_run_request(idempotent)
                if parent_id:
                    if record.get("taskId") or not any(
                        str(item["id"]) == parent_id and item["session_id"] == record["sessionId"]
                        and item["status"] == "prepared" and not item["current_command_id"]
                        and item["parallel_workflow"]
                        for item in active_rows
                    ):
                        raise ThreadRunActiveError(record["sessionId"])
                elif any(item["session_id"] == record["sessionId"] for item in active_rows):
                    raise ThreadRunActiveError(record["sessionId"])
                _assert_node_run_request_capacity(node_row["max_concurrent_runs"], len(active_rows))
                conn.execute(
                    insert(self.run_requests).values(
                        **run_request_to_row(record, node_pk=node_pk)
                    )
                )
                self._append_daemon_event(
                    conn,
                    daemon_event(
                        "daemon.run_request.created",
                        {
                            "nodeId": record["nodeId"],
                            "runRequestId": record["id"],
                            "sessionId": record["sessionId"],
                        },
                    ),
                )
        except IntegrityError as error:
            existing = self.get_run_request(record["id"])
            if existing:
                return existing
            if self.active_run_request_for_session_any_node(record["sessionId"]):
                raise ThreadRunActiveError(record["sessionId"]) from error
            if record.get("taskId") and self.active_run_request_for_task(record["taskId"]):
                raise ValueError("task_ownership_conflict: this task already has an active daemon run.") from error
            raise
        return record

    def active_run_request_for_task(self, task_id: str) -> dict[str, Any] | None:
        with store_transaction(self.engine) as conn:
            row = conn.execute(
                select(self.run_requests)
                .where(self.run_requests.c.task_id == task_id)
                .where(active_run_request)
                .limit(1)
            ).mappings().first()
        return row_to_run_request(row) if row else None

    def active_run_request_task_ids(self, task_ids: set[str]) -> set[str]:
        if not task_ids:
            return set()
        requests = self.run_requests
        with store_transaction(self.engine) as conn:
            return set(conn.scalars(
                select(requests.c.task_id).where(active_run_request, requests.c.task_id.in_(task_ids)).distinct(),
            ))

    def get_run_request(self, request_id: str) -> dict[str, Any] | None:
        with store_transaction(self.engine) as conn:
            row = (
                conn.execute(
                    select(self.run_requests).where(
                        self.run_requests.c.id == request_id
                    )
                )
                .mappings()
                .first()
            )
        return row_to_run_request(row) if row else None

    def get_run_request_delivery(self, request_id: str) -> dict[str, Any] | None:
        """Read the request identity and status needed to screen a leased command."""
        requests = self.run_requests.c
        with store_transaction(self.engine) as conn:
            row = conn.execute(
                select(requests.id, requests.status, requests.current_command_id).where(requests.id == request_id),
            ).one_or_none()
        if row is None:
            return None
        return {"id": str(row.id), "status": row.status, "currentCommandId": row.current_command_id}

    def claim_recovery_requests(self, *, limit: int = 100, lease_seconds: float = 5.0) -> list[dict[str, Any]]:
        """Claim the next page, projecting running requests with a linked command."""
        now = require_db_time(now_iso())
        with store_transaction(self.engine) as conn:
            statement = _POSTGRES_RECOVERY_CLAIM if conn.dialect.name == "postgresql" else _SQLITE_RECOVERY_CLAIM
            rows = conn.execute(statement, {"recovery_now": now, "recovery_limit": max(1, limit)}).mappings().all()
            if rows:
                conn.execute(update(self.run_requests).where(self.run_requests.c.id.in_([row["id"] for row in rows])).values(
                    recovery_after=now + timedelta(seconds=lease_seconds)))
            requests = []
            for row in rows:
                request = row_to_run_request(row)
                if row["task_goal"] is None:
                    # The reaper must reload before using the assignment or full
                    # state for a recovery transition.
                    del request["taskGoal"], request["assignments"]
                    request["state"] = {key: row[key] for key in _LINKED_RECOVERY_STATE if row[key] is not None}
                requests.append(request)
            return requests

    def list_active_run_requests(
        self, node_id: str | None = None, *, session_ids: set[str] | None = None, limit: int | None = None, after_id: str | None = None
    ) -> list[dict[str, Any]]:
        statement = select(self.run_requests).where(
            active_run_request
        )
        if node_id is not None:
            statement = statement.where(self.run_requests.c.node_id == node_id)
        if session_ids is not None:
            statement = statement.where(self.run_requests.c.session_id.in_(session_ids))
        if after_id is not None:
            statement = statement.where(self.run_requests.c.id > after_id)
        if limit is not None:
            statement = statement.order_by(self.run_requests.c.id).limit(max(1, limit))
        with store_transaction(self.engine) as conn:
            rows = conn.execute(statement).mappings().all()
        return [row_to_run_request(row) for row in rows]

    def active_run_request_for_session(
        self, node_id: str, session_id: str
    ) -> dict[str, Any] | None:
        return next(
            (
                request
                for request in self.list_active_run_requests(
                    node_id, session_ids={session_id}
                )
                if not request.get("parentRequestId")
            ),
            None,
        )

    def active_run_request_for_session_any_node(
        self, session_id: str
    ) -> dict[str, Any] | None:
        return next(
            (
                request
                for request in self.list_active_run_requests(session_ids={session_id})
                if not request.get("parentRequestId")
            ),
            None,
        )

    def run_request_for_command(self, command_id: str) -> dict[str, Any] | None:
        with store_transaction(self.engine) as conn:
            row = (
                conn.execute(
                    select(self.run_requests)
                    .where(active_run_request)
                    .where(self.run_requests.c.current_command_id == command_id)
                )
                .mappings()
                .first()
            )
        return row_to_run_request(row) if row else None

    def pending_command_for_run_request(self, request_id: str) -> dict[str, Any] | None:
        with store_transaction(self.engine) as conn:
            row = (
                conn.execute(
                    select(self.commands)
                    .where(self.commands.c.run_request_id == str(request_id))
                    .where(self.commands.c.status == "pending")
                    .order_by(self.commands.c.created_at, self.commands.c.id)
                    .limit(1)
                )
                .mappings()
                .first()
            )
        return row_to_command(row) if row else None

    def claim_terminal_run_request(
        self,
        command_id: str,
        event: dict[str, Any],
        claim_id: str,
        lease_seconds: float,
    ) -> dict[str, Any] | None:
        now = now_iso()
        with store_transaction(self.engine) as conn:
            row = (
                conn.execute(
                    select(self.run_requests)
                    .where(self.run_requests.c.current_command_id == command_id)
                    .where(active_run_request)
                    .with_for_update()
                )
                .mappings()
                .first()
            )
            if not row:
                return None
            request = row_to_run_request(row)
            state = dict(request.get("state") or {})
            if request.get("status") == "finalizing":
                if state.get("_relay_recovery_required"):
                    return None
                expires_at = state.get(TERMINAL_CLAIM_EXPIRES_STATE_KEY)
                if expires_at and require_db_time(expires_at) > require_db_time(now):
                    return None
            state.update(
                {
                    TERMINAL_EVENT_STATE_KEY: event,
                    TERMINAL_CLAIM_ID_STATE_KEY: claim_id,
                    TERMINAL_CLAIM_EXPIRES_STATE_KEY: lease_expires_at(
                        now, lease_seconds
                    ),
                }
            )
            updated = {
                **request,
                "status": "finalizing",
                "state": state,
                "updatedAt": now,
            }
            claimed = conn.execute(
                update(self.run_requests)
                .where(self.run_requests.c.id == row["id"])
                .where(self.run_requests.c.updated_at == row["updated_at"])
                .values(
                    **run_request_to_row(
                        updated, database_id=row["id"], node_pk=row["node_id"]
                    )
                )
            )
            if claimed.rowcount != 1:
                return None
            self._append_daemon_event(
                conn,
                daemon_event(
                    "daemon.run_request.finalizing",
                    {
                        "nodeId": updated["nodeId"],
                        "runRequestId": updated["id"],
                        "commandId": command_id,
                    },
                ),
            )
        return updated

    def claim_run_request_dispatch(
        self, request_id: str, claim_id: str, lease_seconds: float
    ) -> dict[str, Any] | None:
        now = now_iso()
        with store_transaction(self.engine) as conn:
            row = (
                conn.execute(
                    select(self.run_requests)
                    .where(self.run_requests.c.id == request_id)
                    .where(self.run_requests.c.status.in_(("running", "dispatching")))
                    .where(self.run_requests.c.current_command_id.is_(None))
                    .with_for_update()
                )
                .mappings()
                .first()
            )
            if not row:
                return None
            request = row_to_run_request(row)
            state = dict(request.get("state") or {})
            if request.get("status") == "dispatching":
                expires_at = state.get(DISPATCH_CLAIM_EXPIRES_STATE_KEY)
                if expires_at and require_db_time(expires_at) > require_db_time(now):
                    return None
            # Admission may have read a stale capacity snapshot on another
            # replica. Serialize the actual reservation on the node row, just
            # like request creation. Include unpublished staged commands and
            # claims not yet staged; both can still become executing runs.
            capacity = conn.execute(select(self.nodes.c.max_concurrent_runs).where(
                self.nodes.c.id == row["node_id"]
            ).with_for_update()).scalar_one() or 1
            session = conn.execute(
                thread_workspace_statement(conn.dialect.name), {"thread_id": request["sessionId"]},
            ).mappings().one_or_none()
            preferred = preferred_workspace_session(conn, row["node_id"], session or {})
            if preferred and preferred != request["sessionId"]:
                return None
            # Count every command, including siblings in one Workflow Run.
            # A staged command and its dispatch claim share the request ID.
            reservations = {
                str(item["run_request_id"] or item["command_id"] or item["id"]): item["agent"]
                for item in conn.execute(
                    select(self.runs.c.id, self.runs.c.command_id, self.runs.c.agent, self.commands.c.run_request_id)
                    .select_from(self.runs.outerjoin(self.commands, self.commands.c.id == self.runs.c.command_id))
                    .where(self.runs.c.node_id == row["node_id"], self.runs.c.status.in_(("pending", "running")))
                ).mappings()
            }
            for item in conn.execute(select(self.run_requests).where(
                self.run_requests.c.node_id == row["node_id"],
                self.run_requests.c.status == "dispatching",
                self.run_requests.c.id != request_id,
            )).mappings():
                reservations[str(item["id"])] = assignment_runtime(row_to_run_request(item))
            reservations.pop(request_id, None)
            if len(reservations) >= max(1, capacity):
                return None
            executor_kind = assignment_runtime(request)
            if executor_kind:
                details = conn.execute(select(self.node_agents.c.details).where(
                    self.node_agents.c.node_id == row["node_id"],
                    self.node_agents.c.agent == executor_kind,
                )).scalar_one_or_none()
                limit = runtime_run_capacity({"maxConcurrentRuns": capacity,
                    "agentDetails": {executor_kind: details}}, executor_kind)
                if sum(kind == executor_kind for kind in reservations.values()) >= limit:
                    return None
            state.update(
                {
                    DISPATCH_CLAIM_ID_STATE_KEY: claim_id,
                    DISPATCH_CLAIM_EXPIRES_STATE_KEY: lease_expires_at(
                        now, lease_seconds
                    ),
                }
            )
            updated = {
                **request,
                "status": "dispatching",
                "state": state,
                "updatedAt": now,
            }
            claimed = conn.execute(
                update(self.run_requests)
                .where(self.run_requests.c.id == row["id"])
                .where(self.run_requests.c.updated_at == row["updated_at"])
                .where(self.run_requests.c.current_command_id.is_(None))
                .values(
                    **run_request_to_row(
                        updated, database_id=row["id"], node_pk=row["node_id"]
                    )
                )
            )
            if claimed.rowcount != 1:
                return None
            self._append_daemon_event(
                conn,
                daemon_event(
                    "daemon.run_request.dispatching",
                    {
                        "nodeId": updated["nodeId"],
                        "runRequestId": updated["id"],
                    },
                ),
            )
        return updated

    def update_run_request(
        self, request_id: str, patch: dict[str, Any]
    ) -> dict[str, Any]:
        current = self.get_run_request(request_id)
        if not current:
            raise KeyError(request_id)
        now = now_iso()
        updated = {**current, **patch, "updatedAt": now}
        if patch.get("status") in ("completed", "failed", "cancelled"):
            updated["completedAt"] = now
        with store_transaction(self.engine) as conn:
            node_pk = self._node_pk(conn, updated["nodeId"])
            conn.execute(
                update(self.run_requests)
                .where(self.run_requests.c.id == request_id)
                .values(
                    recovery_after=None,
                    **run_request_to_row(
                        updated, database_id=current["id"], node_pk=node_pk
                    )
                )
            )
            self._append_daemon_event(
                conn,
                daemon_event(
                    "daemon.run_request.updated",
                    {
                        "nodeId": updated["nodeId"],
                        "runRequestId": updated["id"],
                        "status": updated["status"],
                    },
                ),
            )
            self._notify_thread_queue_after_release(conn, current, updated)
        return updated

    def record_run_progress(self, request_id: str, command_id: str, *, runtime_started: bool) -> bool:
        """Advance only the active request whose current command reported progress."""
        requests = self.run_requests
        now = require_db_time(now_iso())
        values: dict[str, Any] = {"current_progress_at": now, "updated_at": now, "recovery_after": None}
        if runtime_started:
            values["state"] = set_json_field(
                self.engine.dialect.name, requests.c.state, RUNTIME_STARTED_COMMAND_STATE_KEY, command_id,
            )
        with store_transaction(self.engine) as conn:
            row = conn.execute(update(requests).where(
                requests.c.id == request_id, requests.c.current_command_id == command_id, active_run_request,
            ).values(**values).returning(requests.c.node_id, requests.c.status)).one_or_none()
            if row is None:
                return False
            self._append_daemon_event(conn, daemon_event("daemon.run_request.updated", {
                "nodeId": row.node_id, "runRequestId": request_id, "status": row.status,
            }))
        return True

    def update_run_request_if_status(
        self, request_id: str, expected_status: str, patch: dict[str, Any],
        *, require_undelivered: bool = False,
    ) -> dict[str, Any] | None:
        """Atomically apply a run-request transition from one status."""
        now = now_iso()
        with store_transaction(self.engine) as conn:
            row = (
                conn.execute(
                    select(self.run_requests)
                    .where(self.run_requests.c.id == request_id)
                    .with_for_update()
                )
                .mappings()
                .first()
            )
            if not row:
                return None
            current = row_to_run_request(row)
            if current.get("status") != expected_status:
                return None
            # Delivery and publication lock this same request row. Keep the
            # delivery check inside that transaction: a registry-local lock
            # cannot fence another backend replica's daemon poll.
            if require_undelivered and current.get("currentCommandId"):
                command = self.get_command(current["currentCommandId"])
                if not command or command.get("status") not in ("pending", "queued"):
                    return None
            updated = {**current, **patch, "updatedAt": now}
            if patch.get("status") in TERMINAL_DAEMON_STATUSES:
                updated["completedAt"] = now
            node_pk = self._node_pk(conn, updated["nodeId"])
            applied = conn.execute(
                update(self.run_requests)
                .where(self.run_requests.c.id == row["id"])
                .where(self.run_requests.c.status == expected_status)
                .values(
                    **run_request_to_row(
                        updated, database_id=row["id"], node_pk=node_pk
                    )
                )
            )
            if applied.rowcount != 1:
                return None
            self._append_daemon_event(
                conn,
                daemon_event(
                    "daemon.run_request.updated",
                    {
                        "nodeId": updated["nodeId"],
                        "runRequestId": updated["id"],
                        "status": updated["status"],
                    },
                ),
            )
            self._notify_thread_queue_after_release(conn, current, updated)
        return updated

    def mark_run_request_state(self, request_id: str, key: str) -> dict[str, Any] | None:
        with store_transaction(self.engine) as conn:
            row = conn.execute(select(self.run_requests).where(self.run_requests.c.id == request_id).with_for_update()).mappings().first()
            if not row:
                return None
            current = row_to_run_request(row)
            if current.get("status") not in ACTIVE_RUN_REQUEST_STATUSES:
                return None
            state = dict(current.get("state") or {})
            if state.get(key):
                return None
            state[key] = now_iso()
            return self.update_run_request(request_id, {"state": state})

    def request_run_stop(
        self, request_id: str, command_id: str, reason: str,
        *, actor_user_id: str | None = None,
    ) -> dict[str, Any] | None:
        with store_transaction(self.engine) as conn:
            row = conn.execute(select(self.run_requests).where(self.run_requests.c.id == request_id).with_for_update()).mappings().first()
            if not row:
                return None
            current = row_to_run_request(row)
            if current.get("status") != "running" or current.get("currentCommandId") != command_id:
                return None
            state = dict(current.get("state") or {})
            state.setdefault("_relay_stop_command_id", new_database_id())
            state.setdefault("_relay_stop_requested_at", now_iso())
            if actor_user_id:
                state.setdefault("_relay_stop_actor_user_id", actor_user_id)
            if state == current.get("state"):
                return current
            return self.update_run_request(request_id, {"state": state, "error": reason})

    def update_run_request_if_claimed(
        self,
        request_id: str,
        claim_key: str,
        claim_id: str,
        patch: dict[str, Any],
    ) -> dict[str, Any] | None:
        now = now_iso()
        with store_transaction(self.engine) as conn:
            row = (
                conn.execute(
                    select(self.run_requests)
                    .where(self.run_requests.c.id == request_id)
                    .with_for_update()
                )
                .mappings()
                .first()
            )
            if not row:
                return None
            current = row_to_run_request(row)
            if (current.get("state") or {}).get(claim_key) != claim_id or (
                claim_key == DISPATCH_CLAIM_ID_STATE_KEY
                and current.get("status") != "dispatching"
            ):
                return None
            updated = {**current, **patch, "updatedAt": now}
            if patch.get("status") in TERMINAL_DAEMON_STATUSES:
                updated["completedAt"] = now
            applied = conn.execute(
                update(self.run_requests)
                .where(self.run_requests.c.id == row["id"])
                .where(self.run_requests.c.updated_at == row["updated_at"])
                .values(
                    **run_request_to_row(
                        updated, database_id=row["id"], node_pk=row["node_id"]
                    )
                )
            )
            if applied.rowcount != 1:
                return None
            self._append_daemon_event(
                conn,
                daemon_event(
                    "daemon.run_request.updated",
                    {
                        "nodeId": updated["nodeId"],
                        "runRequestId": updated["id"],
                        "status": updated["status"],
                    },
                ),
            )
            self._notify_thread_queue_after_release(conn, current, updated)
        return updated
