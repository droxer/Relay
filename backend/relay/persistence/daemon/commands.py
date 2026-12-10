"""Stage, publish, and read the durable per-node command queue."""

from __future__ import annotations

from typing import Any

from sqlalchemy import bindparam, case, delete, func, insert, select, update

from ...core.daemon_records import DISPATCH_CLAIM_ID_STATE_KEY, TERMINAL_DAEMON_STATUSES
from ...core.ids import now_iso
from ..db_time import format_db_time
from ..engine import publish_database_notification, store_transaction
from ..events import daemon_event
from ..tables.daemon import commands
from .rows import command_to_row, row_to_command, run_to_row
from .rules import daemon_command_queue_limit
from .state import DaemonStoreState


_COMMAND = commands.c
_COMMAND_RECOVERY = select(
    _COMMAND.id, _COMMAND.status, _COMMAND.type, _COMMAND.lease_expires_at,
    case(
        (_COMMAND.status == "pending", _COMMAND.command),
        (_COMMAND.status.in_(sorted(TERMINAL_DAEMON_STATUSES)), _COMMAND.command["_terminalEvent"]),
    ).label("recovery_payload"),
).where(_COMMAND.id == bindparam("command_id"))


class CommandQueueRows(DaemonStoreState):
    def get_commands(self, command_ids: set[str]) -> dict[str, dict[str, Any]]:
        if not command_ids:
            return {}
        with store_transaction(self.engine) as conn:
            rows = (
                conn.execute(
                    select(self.commands).where(self.commands.c.id.in_(command_ids))
                )
                .mappings()
                .all()
            )
        return {str(row["id"]): row_to_command(row) for row in rows}

    def get_command(self, command_id: str) -> dict[str, Any] | None:
        with store_transaction(self.engine) as conn:
            row = (
                conn.execute(
                    select(self.commands).where(self.commands.c.id == command_id)
                )
                .mappings()
                .first()
            )
        return row_to_command(row) if row else None

    def get_command_recovery(self, command_id: str) -> dict[str, Any] | None:
        """Read a linked command's lease, unpublished payload, or terminal evidence."""
        with store_transaction(self.engine) as conn:
            row = conn.execute(_COMMAND_RECOVERY, {"command_id": command_id}).one_or_none()
        if row is None:
            return None
        payload = row.recovery_payload if row.status == "pending" else {
            "type": row.type, "_terminalEvent": row.recovery_payload,
        }
        return {
            "id": str(row.id), "status": row.status, "command": payload,
            "leaseExpiresAt": format_db_time(row.lease_expires_at),
        }

    def enqueue_command(self, node_id: str, command: dict[str, Any]) -> dict[str, Any]:
        with store_transaction(self.engine) as conn:
            node_pk = conn.scalar(
                select(self.nodes.c.id)
                .where(self.nodes.c.id == node_id)
                .with_for_update()
            )
            if not node_pk:
                raise KeyError(node_id)
            queued = conn.scalar(
                select(func.count())
                .select_from(self.commands)
                .where(self.commands.c.node_id == node_pk)
                .where(~self.commands.c.status.in_(TERMINAL_DAEMON_STATUSES))
            )
            if int(queued or 0) >= daemon_command_queue_limit():
                raise ValueError(f"Daemon node {node_id} command queue is full.")
            self.stage_command(node_id, command)
        published = self.publish_command(command["id"])
        if published is None:
            # Only a request-scoped publish can decline; this one has none.
            raise RuntimeError(f"Command {command['id']} was not published.")
        return published

    def stage_command(
        self,
        node_id: str,
        command: dict[str, Any],
        *,
        request_id: str | None = None,
        claim_id: str | None = None,
    ) -> dict[str, Any] | None:
        now = now_iso()
        record = {
            "id": command["id"],
            "nodeId": node_id,
            "command": command,
            "status": "pending",
            "createdAt": now,
            "updatedAt": now,
        }
        with store_transaction(self.engine) as conn:
            if request_id is not None:
                requests = self.run_requests.c
                request_row = (
                    conn.execute(
                        select(requests.status, requests.state[DISPATCH_CLAIM_ID_STATE_KEY].label("claim_id"))
                        .where(requests.id == request_id)
                        .with_for_update()
                    )
                    .mappings()
                    .first()
                )
                if (
                    not request_row
                    or request_row.get("status") != "dispatching"
                    or request_row["claim_id"] != claim_id
                ):
                    return None
            node_pk = self._node_pk(conn, node_id)
            command_row = command_to_row(record, node_pk=node_pk)
            conn.execute(insert(self.commands).values(**command_row))
            if command["type"] == "run.start":
                self._write_run(
                    conn,
                    {
                        "nodeId": node_id,
                        "commandId": command["id"],
                        "sessionId": command["sessionId"],
                        "runId": command["runId"],
                        "agent": command["agent"],
                        **(
                            {"logicalAgentId": command["logicalAgentId"]}
                            if command.get("logicalAgentId")
                            else {}
                        ),
                        **(
                            {"placementId": command["placementId"]}
                            if command.get("placementId")
                            else {}
                        ),
                        "taskGoal": command["taskGoal"],
                        **(
                            {"workspacePath": command["workspacePath"]}
                            if command.get("workspacePath")
                            else {}
                        ),
                        "status": "pending",
                        "startedAt": now,
                    },
                )
            self._append_daemon_event(
                conn,
                daemon_event(
                    "daemon.command.staged",
                    {"nodeId": node_id, "commandId": command["id"]},
                ),
            )
        return record

    def publish_command(
        self, command_id: str, *, request_id: str | None = None
    ) -> dict[str, Any] | None:
        now = now_iso()
        with store_transaction(self.engine) as conn:
            if request_id is not None:
                requests = self.run_requests.c
                request_row = (
                    conn.execute(
                        select(requests.status, requests.current_command_id)
                        .where(requests.id == request_id)
                        .with_for_update()
                    )
                    .mappings()
                    .first()
                )
                if not (
                    request_row
                    and request_row.get("status") == "running"
                    and str(request_row.get("current_command_id")) == command_id
                ):
                    return None
            row = (
                conn.execute(
                    select(self.commands)
                    .where(self.commands.c.id == command_id)
                    .with_for_update()
                )
                .mappings()
                .first()
            )
            if not row:
                raise KeyError(command_id)
            record = row_to_command(row)
            if record["status"] != "pending":
                return record
            updated = {**record, "status": "queued", "updatedAt": now}
            conn.execute(
                update(self.commands)
                .where(self.commands.c.id == record["id"])
                .values(
                    **command_to_row(
                        updated,
                        database_id=record["id"],
                        node_pk=row["node_id"],
                    )
                )
            )
            conn.execute(
                update(self.runs)
                .where(self.runs.c.command_id == command_id)
                .where(self.runs.c.status == "pending")
                .values(status="running")
            )
            self._append_daemon_event(
                conn,
                daemon_event(
                    "daemon.command.queued",
                    {"nodeId": record["nodeId"], "commandId": command_id},
                ),
            )
            publish_database_notification(
                conn,
                self.engine,
                self._command_changes.database_channel,
                f"node:{record['nodeId']}",
            )
        self._notify_command(record["nodeId"])
        return updated

    def discard_staged_command(self, command_id: str) -> None:
        with store_transaction(self.engine) as conn:
            row = (
                conn.execute(
                    select(self.commands)
                    .where(self.commands.c.id == command_id)
                    .where(self.commands.c.status == "pending")
                )
                .mappings()
                .first()
            )
            if not row:
                return
            conn.execute(delete(self.runs).where(self.runs.c.command_id == command_id))
            conn.execute(delete(self.commands).where(self.commands.c.id == row["id"]))

    def update_staged_command(
        self, command_id: str, command: dict[str, Any]
    ) -> dict[str, Any] | None:
        now = now_iso()
        with store_transaction(self.engine) as conn:
            row = (
                conn.execute(
                    select(self.commands)
                    .where(self.commands.c.id == command_id)
                    .where(self.commands.c.status == "pending")
                    .with_for_update()
                )
                .mappings()
                .first()
            )
            if not row:
                return None
            record = row_to_command(row)
            updated = {**record, "command": command, "updatedAt": now}
            conn.execute(
                update(self.commands)
                .where(self.commands.c.id == row["id"])
                .values(
                    **command_to_row(
                        updated, database_id=row["id"], node_pk=row["node_id"]
                    )
                )
            )
        return updated

    def pending_commands_of_type(
        self, node_id: str, command_type: str
    ) -> list[dict[str, Any]]:
        """Published commands of one type that have not finished, delivered or not."""
        with store_transaction(self.engine) as conn:
            node_pk = conn.scalar(select(self.nodes.c.id).where(self.nodes.c.id == node_id))
            if not node_pk:
                return []
            rows = (
                conn.execute(
                    select(self.commands)
                    .where(self.commands.c.node_id == node_pk)
                    .where(self.commands.c.type == command_type)
                    .where(self.commands.c.status.in_(("queued", "dispatched")))
                    .order_by(self.commands.c.created_at, self.commands.c.id)
                )
                .mappings()
                .all()
            )
        return [row_to_command(row) for row in rows]

    def _write_run(self, conn: Any, run: dict[str, Any]) -> None:
        values = run_to_row(run)
        existing = conn.scalar(
            select(self.runs.c.id).where(self.runs.c.id == run["runId"])
        )
        if existing:
            conn.execute(
                update(self.runs)
                .where(self.runs.c.id == existing)
                .values(**run_to_row(run, database_id=existing))
            )
        else:
            conn.execute(insert(self.runs).values(**values))
