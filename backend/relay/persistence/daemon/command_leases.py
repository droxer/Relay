"""Claim and renew daemon command leases and count commands eligible for delivery."""

from __future__ import annotations

from datetime import datetime
from typing import Any

from sqlalchemy import case, func, select, true, tuple_, update
from sqlalchemy.sql.elements import ColumnElement

from ...core.daemon_records import NODE_POLL_DRAINED_AT
from ...core.ids import new_relay_id, now_iso
from ..db_time import format_db_time, parse_db_time, require_db_time
from ..engine import store_transaction
from ..events import daemon_event
from ..sql import set_json_field
from .rows import command_to_row, lease_expires_at, row_to_command
from .state import DaemonStoreState


class CommandLeaseRows(DaemonStoreState):
    def _claimable_commands(self, now: datetime | None) -> ColumnElement[bool]:
        return (self.commands.c.status == "queued") | (
            (self.commands.c.status == "dispatched")
            & (self.commands.c.type != "run.start")
            & (self.commands.c.lease_expires_at <= now)
        )

    def take_queued_commands(
        self, node_id: str, limit: int = 2**53, lease_seconds: float = 60.0, *,
        admit_runs: bool = True, renew_legacy_runs: bool = False,
    ) -> list[dict[str, Any]]:
        now = now_iso()
        now_dt = parse_db_time(now)
        with store_transaction(self.engine) as conn:
            # A drain racing the registry's initial observation must fence
            # leasing too. Heartbeats and this node-row lock serialize in SQL.
            statement = select(
                self.nodes.c.id,
                (self.nodes.c.last_poll_at == require_db_time(NODE_POLL_DRAINED_AT)).label("drained"),
            ).where(self.nodes.c.id == node_id)
            due = self._legacy_runs_due(node_id, now, lease_seconds) if renew_legacy_runs else None
            if due is not None:
                statement = statement.add_columns(due.exists().label("leases_due"))
            node = conn.execute(statement.with_for_update()).mappings().first()
            if node is None:
                raise KeyError(node_id)
            if due is not None and node["leases_due"]:
                conn.execute(self._extend_legacy_run_leases(due, now, lease_seconds))
            if node["drained"]:
                return []
            node_pk = node["id"]
            available_condition = self._claimable_commands(now_dt)
            if not admit_runs:
                available_condition = available_condition & (self.commands.c.type != "run.start")
            rows = (
                conn.execute(
                    select(self.commands)
                    .where(self.commands.c.node_id == node_pk)
                    .where(available_condition)
                    .order_by((self.commands.c.type == "run.cancel").desc(), self.commands.c.created_at)
                    .limit(limit)
                )
                .mappings()
                .all()
            )
            result = []
            for row in rows:
                record = row_to_command(row)
                command = record.get("command") or {}
                request_id = command.get("_runRequestId")
                if command.get("type") == "run.start" and request_id:
                    requests = self.run_requests.c
                    request_guard = select(requests.status, requests.current_command_id)
                    if record.get("status") == "dispatched":
                        request_guard = request_guard.add_columns(requests.state["_relay_stop_command_id"].label("stop_command_id"))
                    request_row = conn.execute(
                        request_guard.where(requests.id == request_id).with_for_update(),
                    ).mappings().first()
                    request_is_live = bool(
                        request_row
                        and request_row.get("status") == "running"
                        and str(request_row.get("current_command_id")) == record["id"]
                    )
                    if request_row and request_row.get("stop_command_id"):
                        continue
                    if not request_is_live:
                        terminal_event = {
                            "type": "run.cancelled",
                            "commandId": command["id"],
                            "sessionId": command["sessionId"],
                            "runId": command["runId"],
                            "agent": command["agent"],
                            "reason": (
                                "Run request became terminal before command claim."
                            ),
                        }
                        cancelled = {
                            **record,
                            "command": {
                                **command,
                                "_terminalEvent": terminal_event,
                            },
                            "status": "cancelled",
                            "updatedAt": now,
                            "completedAt": now,
                            "error": terminal_event["reason"],
                        }
                        applied = conn.execute(
                            update(self.commands)
                            .where(self.commands.c.id == record["id"])
                            .where(available_condition)
                            .values(
                                **command_to_row(
                                    cancelled,
                                    database_id=record["id"],
                                    node_pk=node_pk,
                                )
                            )
                        )
                        if applied.rowcount == 1:
                            conn.execute(
                                update(self.runs)
                                .where(self.runs.c.command_id == record["id"])
                                .values(
                                    status="cancelled",
                                    completed_at=now_dt,
                                    error=terminal_event["reason"],
                                )
                            )
                            self._append_daemon_event(
                                conn,
                                daemon_event(
                                    "daemon.command.cancelled",
                                    {
                                        "nodeId": node_id,
                                        "commandId": record["id"],
                                        "reason": terminal_event["reason"],
                                    },
                                ),
                            )
                        continue
                attempt = int(record.get("attempt") or 0) + 1
                updated = {
                    **record,
                    "status": "dispatched",
                    "updatedAt": now,
                    "dispatchedAt": now,
                    "leaseId": new_relay_id("lease"),
                    "leaseExpiresAt": lease_expires_at(now, lease_seconds),
                    "attempt": attempt,
                }
                claimed = conn.execute(
                    update(self.commands)
                    .where(self.commands.c.id == record["id"])
                    .where(available_condition)
                    .values(
                        **command_to_row(
                            updated, database_id=record["id"], node_pk=node_pk
                        )
                    )
                )
                if claimed.rowcount != 1:
                    continue
                self._append_daemon_event(
                    conn,
                    daemon_event(
                        "daemon.command.dispatched",
                        {"nodeId": node_id, "commandId": record["id"]},
                    ),
                )
                result.append(updated)
        return result

    def _legacy_runs_due(self, node_id: str, now: str, lease_seconds: float) -> Any:
        commands = self.commands
        due_at = require_db_time(lease_expires_at(now, lease_seconds * 2 / 3))
        return select(commands.c.id).where(
            commands.c.node_id == node_id,
            commands.c.status == "dispatched",
            commands.c.type == "run.start",
            commands.c.lease_expires_at <= due_at if lease_seconds > 0 else true(),
        )

    def _extend_legacy_run_leases(self, due: Any, now: str, lease_seconds: float) -> Any:
        commands = self.commands
        return update(commands).where(
            commands.c.id.in_(due.order_by(commands.c.id).with_for_update()),
        ).values(updated_at=require_db_time(now), lease_expires_at=require_db_time(lease_expires_at(now, lease_seconds)))

    def renew_legacy_run_leases(self, node_id: str, *, lease_seconds: float) -> None:
        """Keep runs leased when a retired or draining legacy Computer polls."""
        now = now_iso()
        due = self._legacy_runs_due(node_id, now, lease_seconds)
        with store_transaction(self.engine) as conn:
            conn.execute(self._extend_legacy_run_leases(due, now, lease_seconds))

    def queued_command_count(self, node_id: str) -> int:
        now = now_iso()
        now_dt = parse_db_time(now)
        with store_transaction(self.engine) as conn:
            node_pk = self._node_pk(conn, node_id)
            return int(
                conn.scalar(
                    select(func.count(self.commands.c.id))
                    .where(self.commands.c.node_id == node_pk)
                    .where(self._claimable_commands(now_dt))
                )
                or 0
            )

    def queued_command_counts(self, *, node_ids: set[str] | None = None) -> dict[str, int]:
        now = now_iso()
        now_dt = parse_db_time(now)
        statement = select(self.commands.c.node_id, func.count(self.commands.c.id)).where(
            self._claimable_commands(now_dt)
        )
        if node_ids is not None:
            statement = statement.where(self.commands.c.node_id.in_(node_ids))
        with store_transaction(self.engine) as conn:
            rows = conn.execute(statement.group_by(self.commands.c.node_id)).all()
        return {row[0]: row[1] for row in rows}

    def renew_command_leases(
        self,
        node_id: str,
        command_leases: list[tuple[str, str | None]],
        lease_seconds: float = 60.0,
    ) -> None:
        if not command_leases:
            return
        now = now_iso()
        requested = dict(command_leases)
        # Renew after a third of the requested lease has elapsed. The predicate
        # lives in SQL so independent registry replicas share the throttle and
        # frequent health probes do not take command-row locks unnecessarily.
        due_at = require_db_time(lease_expires_at(now, lease_seconds * 2 / 3))
        commands = self.commands
        legacy_ids = [key for key, lease in requested.items() if lease is None]
        explicit_leases = [(key, lease) for key, lease in requested.items() if lease is not None]
        due = commands.c.lease_expires_at <= due_at if lease_seconds > 0 else true()
        eligible = commands.c.id.in_(legacy_ids) & due
        values: dict[str, Any] = {
            "updated_at": require_db_time(now),
            "lease_expires_at": require_db_time(lease_expires_at(now, lease_seconds)),
        }
        if explicit_leases:
            matched = tuple_(commands.c.id, commands.c.lease_id).in_(explicit_leases)
            unacknowledged = commands.c.command["_deliveryAcknowledged"].as_boolean().is_not(True)
            eligible |= matched & (due | unacknowledged)
            acknowledge = commands.c.id.in_([key for key, _ in explicit_leases]) & unacknowledged
            values["command"] = case((acknowledge, set_json_field(
                self.engine.dialect.name, commands.c.command, "_deliveryAcknowledged", True,
            )), else_=commands.c.command)
        with store_transaction(self.engine) as conn:
            due_ids = conn.scalars(select(commands.c.id).where(
                commands.c.node_id == self._node_pk(conn, node_id),
                commands.c.status == "dispatched", eligible,
            ).order_by(commands.c.id).with_for_update()).all()
            if due_ids:
                conn.execute(update(commands).where(commands.c.id.in_(due_ids)).values(**values))

    def command_lease_records(self, node_id: str, command_ids: set[str]) -> dict[str, dict[str, Any]]:
        if not command_ids:
            return {}
        commands = self.commands
        with store_transaction(self.engine) as conn:
            rows = conn.execute(select(
                commands.c.id, commands.c.status, commands.c.lease_id,
                commands.c.lease_expires_at, commands.c.run_request_id,
            ).where(commands.c.node_id == node_id, commands.c.id.in_(command_ids))).mappings()
            return {str(row["id"]): {
                "status": row["status"], "leaseId": row["lease_id"],
                "leaseExpiresAt": format_db_time(row["lease_expires_at"]),
                "runRequestId": row["run_request_id"],
            } for row in rows}
