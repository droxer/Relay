"""Persist daemon command outcomes and the terminal evidence behind them."""

from __future__ import annotations

from typing import Any

from sqlalchemy import select, update

from ...core.daemon_records import TERMINAL_DAEMON_STATUSES
from ...core.ids import now_iso
from ...core.report_cleanup import REPORT_CLEANUP
from ..db_time import require_db_time
from ..engine import store_transaction
from ..events import daemon_event
from .rows import command_to_row, row_to_command, row_to_run
from .rules import completed_cancel_record
from .state import DaemonStoreState


class CommandOutcomeRows(DaemonStoreState):
    def terminal_events_for_session(self, session_id: str, *, run_ids: set[str]) -> list[dict[str, Any]]:
        terminal = self.commands.c.command["_terminalEvent"]
        with store_transaction(self.engine) as conn:
            events = conn.execute(
                select(terminal)
                .join(self.runs, self.runs.c.command_id == self.commands.c.id)
                .where(self.runs.c.session_id == session_id)
                .where(self.commands.c.status.in_(TERMINAL_DAEMON_STATUSES))
                .where(terminal["runId"].as_string().in_(run_ids))
            ).scalars().all()
        return [event for event in events if isinstance(event, dict)]

    def complete_runtime_refresh(self, node_id: str, acknowledgement: dict[str, Any]) -> None:
        """Acknowledge only the refresh lease held by this authenticated node."""
        with store_transaction(self.engine) as conn:
            now = require_db_time(now_iso())
            changed = conn.execute(
                update(self.commands)
                .where(self.commands.c.id == acknowledgement["commandId"])
                .where(self.commands.c.node_id == self._node_pk(conn, node_id))
                .where(self.commands.c.type == "runtime.refresh")
                .where(self.commands.c.status == "dispatched")
                .where(self.commands.c.lease_id == acknowledgement["leaseId"])
                .values(status="completed", updated_at=now, completed_at=now)
            )
            if changed.rowcount:
                self._append_daemon_event(conn, daemon_event(
                    "daemon.command.runtime-refreshed",
                    {"nodeId": node_id, "commandId": acknowledgement["commandId"]},
                ))

    def complete_report_cleanup(
        self, node_id: str, command_id: str, lease_id: str, result: dict[str, Any]
    ) -> bool:
        with store_transaction(self.engine) as conn:
            row = conn.execute(
                select(self.commands)
                .where(
                    self.commands.c.id == command_id,
                    self.commands.c.node_id == node_id,
                    self.commands.c.type == REPORT_CLEANUP,
                    self.commands.c.lease_id == lease_id,
                )
                .with_for_update()
            ).mappings().first()
            if row is None:
                return False
            command = row["command"]
            if row["status"] == "completed":
                return command.get("_cleanupResult") == result
            if row["status"] != "dispatched":
                return False
            if result["outcome"] in ("ready", "discarded") and (
                (command["action"] == "preview") != (result["outcome"] == "ready")
            ):
                return False
            now = require_db_time(now_iso())
            conn.execute(update(self.commands).where(self.commands.c.id == command_id).values(
                command={**command, "_cleanupResult": result},
                status="completed", updated_at=now, completed_at=now,
            ))
        return True

    def retire_command(self, command_id: str, reason: str) -> bool:
        """Close an unfinished command whose work was handed to another node."""
        now = require_db_time(now_iso())
        with store_transaction(self.engine) as conn:
            result = conn.execute(
                update(self.commands)
                .where(self.commands.c.id == command_id)
                .where(self.commands.c.status.in_(("queued", "dispatched")))
                .values(status="cancelled", updated_at=now, completed_at=now, error=reason)
            )
        return result.rowcount == 1

    def mark_command_completed(self, node_id: str, event: dict[str, Any]) -> bool:
        return self._mark_command_terminal(
            node_id, event, "completed", event.get("exitCode"), None
        )

    def mark_command_failed(self, node_id: str, event: dict[str, Any]) -> bool:
        return self._mark_command_terminal(
            node_id, event, "failed", event.get("exitCode"), event.get("error")
        )

    def mark_command_cancelled(self, node_id: str, event: dict[str, Any]) -> bool:
        return self._mark_command_terminal(
            node_id, event, "cancelled", None, event.get("reason")
        )

    def retire_run_stops(self, node_id: str, target_command_id: str, reason: str) -> None:
        """Supersede unfinished stops without recording daemon acknowledgement."""
        now = require_db_time(now_iso())
        with store_transaction(self.engine) as conn:
            conn.execute(update(self.commands).where(
                self.commands.c.node_id == self._node_pk(conn, node_id),
                self.commands.c.type == "run.cancel",
                self.commands.c.command["commandId"].as_string() == target_command_id,
                ~self.commands.c.status.in_(TERMINAL_DAEMON_STATUSES),
            ).values(status="cancelled", updated_at=now, completed_at=now, error=reason))

    def mark_cancel_commands_completed(
        self, node_id: str, target_command_id: str
    ) -> None:
        now = now_iso()
        finished_at = require_db_time(now)
        with store_transaction(self.engine) as conn:
            node_pk = self._node_pk(conn, node_id)
            rows = (
                conn.execute(
                    select(self.commands)
                    .where(self.commands.c.node_id == node_pk)
                    .where(self.commands.c.type == "run.cancel")
                    .where(self.commands.c.command["commandId"].as_string() == target_command_id)
                    .where(~self.commands.c.status.in_(TERMINAL_DAEMON_STATUSES))
                )
                .mappings()
                .all()
            )
            for row in rows:
                record = row_to_command(row)
                updated, completion_event = completed_cancel_record(record, now)
                changed = conn.execute(
                    update(self.commands)
                    .where(self.commands.c.id == record["id"])
                    .where(~self.commands.c.status.in_(TERMINAL_DAEMON_STATUSES))
                    .values(
                        status=updated["status"], updated_at=finished_at, completed_at=finished_at,
                    )
                )
                if changed.rowcount:
                    self._append_daemon_event(conn, completion_event)

    def _mark_command_terminal(
        self,
        node_id: str,
        event: dict[str, Any],
        status: str,
        exit_code: int | None,
        error: str | None,
    ) -> bool:
        now = now_iso()
        with store_transaction(self.engine) as conn:
            node_pk = self._node_pk(conn, node_id)
            row = (
                conn.execute(
                    select(self.commands).where(
                        self.commands.c.id == event["commandId"]
                    ).with_for_update()
                )
                .mappings()
                .first()
            )
            if not row:
                return False
            command = row_to_command(row)
            if command.get("status") not in ("pending", "queued", "dispatched") or (
                command.get("status") == "pending" and not event.get("_requireUndelivered")
            ) or (
                event.get("_requireUndelivered") and command.get("status") == "dispatched"
            ) or (
                event.get("leaseId") is not None
                and (
                    command.get("status") != "dispatched"
                    or command.get("leaseId") != event["leaseId"]
                )
            ):
                return False
            conn.execute(
                update(self.commands)
                .where(self.commands.c.id == command["id"])
                .values(
                    **command_to_row(
                        {
                            **command,
                            "command": {
                                **command["command"],
                                "_terminalEvent": event,
                            },
                            "status": status,
                            "updatedAt": now,
                            "completedAt": now,
                            **(
                                {"exitCode": exit_code} if exit_code is not None else {}
                            ),
                            **({"error": error} if error else {}),
                        },
                        database_id=command["id"],
                        node_pk=node_pk,
                    )
                )
            )
            run_row = (
                conn.execute(select(self.runs).where(self.runs.c.id == event["runId"]))
                .mappings()
                .first()
            )
            run = (
                row_to_run(run_row)
                if run_row
                else {
                    "nodeId": node_id,
                    "commandId": event["commandId"],
                    "sessionId": event["sessionId"],
                    "runId": event["runId"],
                    "agent": event["agent"],
                    "taskGoal": "",
                    "startedAt": now,
                }
            )
            self._write_run(
                conn,
                {
                    **run,
                    "status": status,
                    "completedAt": now,
                    **({"exitCode": exit_code} if exit_code is not None else {}),
                    **({"error": error} if error else {}),
                },
            )
            event_type = {
                "completed": "daemon.command.completed",
                "failed": "daemon.command.failed",
                "cancelled": "daemon.command.cancelled",
            }[status]
            self._append_daemon_event(
                conn,
                daemon_event(
                    event_type,
                    {
                        "nodeId": node_id,
                        "commandId": event["commandId"],
                        "runId": event["runId"],
                        **({"exitCode": exit_code} if exit_code is not None else {}),
                        **({"error": error} if error else {}),
                    },
                ),
            )
            return True
