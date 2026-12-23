"""Read Run Requests and their linked commands without claiming them."""

from __future__ import annotations

from typing import Any

from sqlalchemy import (
    select,
)

from ..engine import store_transaction
from ..tables.daemon import active_run_request
from .rows import (
    row_to_command,
    row_to_run_request,
)
from .state import DaemonStoreState


class RunRequestReads(DaemonStoreState):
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
