"""Read Run Requests and their linked commands without claiming them."""

from __future__ import annotations

from typing import Any

from sqlalchemy import func, select, true

from ...core.daemon_records import (
    EXECUTION_INTERRUPTED_STATE_KEY, EXIT_UNCONFIRMED_STATE_KEY, RUNTIME_STARTED_COMMAND_STATE_KEY,
    STOP_ACK_LOST_STATE_KEY, TERMINAL_CLAIM_ID_STATE_KEY, TERMINAL_EVENT_STATE_KEY,
)
from ..db_time import format_db_time
from ..sql import jsonb_fields

from ..engine import store_transaction
from ..tables.daemon import active_run_request
from .rows import (
    row_to_command,
    row_to_run_request,
)
from .state import DaemonStoreState


def _execution_fields(table: Any, document: Any, keys: tuple[str, ...], terminal: str, pg: bool) -> tuple[Any, list[Any]]:
    # Only existence of an object matters to recovery. Never transfer the exit report.
    if pg:
        fields = jsonb_fields(document, *keys, terminal)
        source = table.join(fields, true())
        values = fields.c
        evidence = func.jsonb_typeof(values[terminal]) == "object"
    else:
        source = table
        values = document
        evidence = func.json_type(document, f"$.{terminal}") == "object"
    return source, [*(values[key].label(key) for key in keys), evidence.label("has_evidence")]


class RunRequestReads(DaemonStoreState):
    def list_execution_requests(self, *, session_ids: set[str]) -> list[dict[str, Any]]:
        """Only the execution fields used by the Thread directory."""
        fields = ("_relay_recovery_required", "_relay_recovery_reason", "_relay_workflow_admission",
                  "_relay_stop_command_id", "_relay_stop_requested_at", "_relay_finalization_retry_at",
                  EXECUTION_INTERRUPTED_STATE_KEY, EXIT_UNCONFIRMED_STATE_KEY, RUNTIME_STARTED_COMMAND_STATE_KEY,
                  STOP_ACK_LOST_STATE_KEY, TERMINAL_CLAIM_ID_STATE_KEY)
        c = self.run_requests.c
        source, columns = _execution_fields(self.run_requests, c.state, fields, TERMINAL_EVENT_STATE_KEY,
                                             self.engine.dialect.name == "postgresql")
        statement = select(c.id, c.session_id, c.parent_request_id, c.node_id, c.current_command_id, c.status,
                           c.current_progress_at, c.created_at, *columns).select_from(source).where(
            active_run_request, c.session_id.in_(session_ids),
        )
        with store_transaction(self.engine) as conn:
            rows = conn.execute(statement).mappings().all()
        return [{
            "id": str(row["id"]), "nodeId": row["node_id"], "sessionId": row["session_id"],
            "parentRequestId": str(row["parent_request_id"]) if row["parent_request_id"] else None,
            "currentCommandId": row["current_command_id"], "status": row["status"],
            "createdAt": format_db_time(row["created_at"]), "currentProgressAt": format_db_time(row["current_progress_at"]),
            "state": {**{key: row[key] for key in fields if row[key] is not None},
                      **({TERMINAL_EVENT_STATE_KEY: {}} if row["has_evidence"] else {})},
        } for row in rows]

    def get_execution_commands(self, command_ids: set[str]) -> dict[str, dict[str, Any]]:
        if not command_ids:
            return {}
        fields = ("runId", "reportRuntimeStartup", "_permissionMode")
        c = self.commands.c
        source, columns = _execution_fields(self.commands, c.command, fields, "_terminalEvent",
                                             self.engine.dialect.name == "postgresql")
        statement = select(c.id, c.status, c.created_at, c.lease_expires_at, *columns).select_from(source).where(
            c.id.in_(command_ids),
        )
        with store_transaction(self.engine) as conn:
            rows = conn.execute(statement).mappings().all()
        return {str(row["id"]): {
            "id": str(row["id"]), "status": row["status"], "createdAt": format_db_time(row["created_at"]),
            "leaseExpiresAt": format_db_time(row["lease_expires_at"]),
            "command": {**{key: row[key] for key in fields if row[key] is not None},
                        **({"_terminalEvent": {}} if row["has_evidence"] else {})},
        } for row in rows}


    def active_run_request_for_task(self, task_id: str) -> dict[str, Any] | None:
        with store_transaction(self.engine) as conn:
            row = (
                conn.execute(
                    select(self.run_requests)
                    .where(self.run_requests.c.task_id == task_id)
                    .where(active_run_request)
                    .limit(1)
                )
                .mappings()
                .first()
            )
        return row_to_run_request(row) if row else None

    def active_run_request_task_ids(self, task_ids: set[str]) -> set[str]:
        if not task_ids:
            return set()
        requests = self.run_requests
        with store_transaction(self.engine) as conn:
            return set(
                conn.scalars(
                    select(requests.c.task_id).where(active_run_request, requests.c.task_id.in_(task_ids)).distinct(),
                )
            )

    def get_run_request(self, request_id: str) -> dict[str, Any] | None:
        with store_transaction(self.engine) as conn:
            row = conn.execute(select(self.run_requests).where(self.run_requests.c.id == request_id)).mappings().first()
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

    def settled_workflow_requests(self, node_id: str, request_ids: list[str]) -> list[str]:
        """Only this node's terminal parents can release their shared step snapshots."""
        c = self.run_requests.c
        with store_transaction(self.engine) as conn:
            rows = conn.execute(select(c.id).where(
                c.node_id == node_id, c.parent_request_id.is_(None), c.id.in_(request_ids),
                c.status.in_(("completed", "cancelled", "failed")),
                c.state["_relay_parallel_workflow"].as_boolean().is_(True),
            ))
            return [str(row.id) for row in rows]

    def list_active_run_requests(
        self,
        node_id: str | None = None,
        *,
        session_ids: set[str] | None = None,
        limit: int | None = None,
        after_id: str | None = None,
    ) -> list[dict[str, Any]]:
        statement = select(self.run_requests).where(active_run_request)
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

    def active_run_request_for_session(self, node_id: str, session_id: str) -> dict[str, Any] | None:
        return next(
            (
                request
                for request in self.list_active_run_requests(node_id, session_ids={session_id})
                if not request.get("parentRequestId")
            ),
            None,
        )

    def active_run_request_for_session_any_node(self, session_id: str) -> dict[str, Any] | None:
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
