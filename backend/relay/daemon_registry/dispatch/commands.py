"""Enqueue commands, screen them for delivery, and track active runs."""

from __future__ import annotations

import time
from typing import Any
from loguru import logger
from ...core.ids import now_iso
from ...core.daemon_records import NODE_POLL_DRAINED_AT
from ...core.daemon_capabilities import (
    DAEMON_CAPABILITY_PROJECT_LINKS,
    DAEMON_CAPABILITY_PROJECT_WORKSPACE_DELETE,
    DAEMON_CAPABILITY_REPORT_CLEANUP,
    has_capability,
)
from ...core.workspace_capabilities import required_workspace_capabilities
from ...core.report_cleanup import REPORT_CLEANUP
from .. import config
from ..records import daemon_command_payload
from ..state import RegistryState


TERMINAL_STATUSES = ("completed", "failed", "cancelled")
WORKSPACE_BROWSE_COMMANDS = ("workspace.link", "workspace.list", "workspace.read")
SUPPRESSIBLE_RUN_REQUEST_STATUSES = ("prepared", "running", "dispatching")
SUPPRESSED_RUN_REASON = (
    "Run delivery suppressed because its request or session is terminal."
)


def missing_workspace_capability(
    command: dict[str, Any], sandbox: dict[str, Any] | None
) -> str | None:
    """The first capability `command` needs that the node does not advertise."""
    required_capabilities = (
        (DAEMON_CAPABILITY_PROJECT_LINKS,)
        if command.get("type") == "workspace.link"
        else required_workspace_capabilities(
            command.get("workspaceLayout"), command.get("workspaceSubpath"),
            execution=command.get("type") == "run.start",
        )
    )
    return next(
        (
            capability for capability in required_capabilities
            if not has_capability(sandbox, capability)
        ),
        None,
    )


def run_request_is_live(
    run_request: dict[str, Any] | None, command: dict[str, Any]
) -> bool:
    return bool(
        run_request
        and run_request.get("status") == "running"
        and run_request.get("currentCommandId") == command.get("id")
    )


def session_is_live(status: str | None) -> bool:
    return status is not None and status not in TERMINAL_STATUSES


def suppressed_run_request_status(status: str | None) -> str:
    """A suppressed run's request takes its session's terminal status, else cancelled."""
    return status if status in TERMINAL_STATUSES else "cancelled"


def delivered_run_entry(sandbox_id: str, record: dict[str, Any]) -> dict[str, Any]:
    """The active-command entry for a run.start record just leased to a daemon."""
    command = record["command"]
    return {
        "sandboxId": sandbox_id,
        "commandId": command["id"],
        **({"leaseId": record["leaseId"]} if record.get("leaseId") else {}),
        "sessionId": command["sessionId"],
        "runId": command["runId"],
        "agent": command["agent"],
        "taskGoal": command["taskGoal"],
        **(
            {"workspacePath": command["workspacePath"]}
            if command.get("workspacePath")
            else {}
        ),
        "startedAt": record.get("dispatchedAt", now_iso()),
    }


class CommandQueueMixin(RegistryState):
    def enqueue(self, sandbox_id: str, command: dict[str, Any]) -> None:
        with self.dispatch_scope([sandbox_id]):
            self._enqueue_unlocked(sandbox_id, command)

    def _enqueue_unlocked(self, sandbox_id: str, command: dict[str, Any]) -> None:
        self.daemon_store.enqueue_command(sandbox_id, command)
        logger.debug(
            "Command enqueued",
            sandbox_id=sandbox_id,
            command_id=command["id"],
            command_type=command["type"],
        )
        self._track_active_command(sandbox_id, command)

    def _track_active_command(self, sandbox_id: str, command: dict[str, Any]) -> None:
        self._record_handoff_delivery(command, "queued")
        if command.get("_skillsSkipped") and "skills" not in command:
            self._record_skipped_skills(command, [])
        if command["type"] == "run.start":
            self.active_commands[command["id"]] = {
                "sandboxId": sandbox_id,
                "commandId": command["id"],
                "sessionId": command["sessionId"],
                "runId": command["runId"],
                "agent": command["agent"],
                "taskGoal": command["taskGoal"],
                **(
                    {"workspacePath": command["workspacePath"]}
                    if command.get("workspacePath")
                    else {}
                ),
                "startedAt": now_iso(),
            }

    def take_commands(
        self,
        sandbox_id: str,
        token: str | None,
        *,
        limit: int = 2**53,
        lease_seconds: float = config.DAEMON_COMMAND_LEASE_SECONDS,
        renew_known_active: bool = True,
        admit_runs: bool = True,
        recover_delivery: bool = False,
    ) -> list[dict[str, Any]]:
        with self.dispatch_scope([sandbox_id]):
            observation = self._hydrate_node_observation(sandbox_id, for_poll=True)
            self._assert_authorized(sandbox_id, token)
            if "agents" not in self.sandboxes[sandbox_id]:
                self._hydrate_node(sandbox_id)
            return self._take_commands_unlocked(
                sandbox_id,
                token,
                observation=observation,
                limit=limit,
                lease_seconds=lease_seconds,
                renew_known_active=renew_known_active,
                admit_runs=admit_runs,
                recover_delivery=recover_delivery,
            )

    def _take_commands_unlocked(
        self,
        sandbox_id: str,
        token: str | None,
        *,
        observation: dict[str, Any],
        limit: int,
        lease_seconds: float,
        renew_known_active: bool,
        admit_runs: bool = True,
        recover_delivery: bool = False,
    ) -> list[dict[str, Any]]:
        self._assert_authorized(sandbox_id, token)
        sandbox = self.sandboxes.get(sandbox_id)
        # The daemon said it is draining: a poll that still reaches us is a
        # long poll it already hung up on. Leasing into it loses the command,
        # and counting it as a poll would make the node dispatchable again.
        # Its runs stay leased through the heartbeat; registration lifts the drain.
        drained = bool(sandbox and sandbox.get("lastPollAt") == NODE_POLL_DRAINED_AT)
        if not drained:
            self._mark_seen(sandbox_id, polled=True, observation=observation)
            self._assert_authorized(sandbox_id, token)
            sandbox = self.sandboxes.get(sandbox_id)
            drained = bool(sandbox and sandbox.get('lastPollAt') == NODE_POLL_DRAINED_AT)
        if sandbox and (sandbox.get("retiredAt") or drained):
            if renew_known_active:
                self._renew_known_active_command_leases(
                    sandbox_id, lease_seconds=lease_seconds
                )
            return []
        if renew_known_active:
            self._renew_known_active_command_leases(
                sandbox_id, lease_seconds=lease_seconds
            )
        records = self.daemon_store.take_queued_commands(
            sandbox_id, limit=limit, lease_seconds=lease_seconds, admit_runs=admit_runs
        )
        if len(records) < limit and recover_delivery and admit_runs and has_capability(sandbox, 'durable-reports'):
            records.extend(self.daemon_store.recover_start_deliveries(
                sandbox_id, limit=limit - len(records), lease_seconds=lease_seconds,
            ))
        records = [
            record
            for record in records
            if self._screen_queued_command(sandbox_id, sandbox, record)
        ]
        logger.debug(
            "Commands taken by daemon node",
            sandbox_id=sandbox_id,
            command_count=len(records),
        )
        for record in records:
            command = record["command"]
            if command["type"] == "run.start":
                self.active_commands[command["id"]] = delivered_run_entry(
                    sandbox_id, record
                )
        return [daemon_command_payload(record) for record in records]

    def _screen_queued_command(
        self,
        sandbox_id: str,
        sandbox: dict[str, Any] | None,
        record: dict[str, Any],
    ) -> bool:
        """Whether a leased command may go to the daemon; settles it otherwise."""
        command = record["command"]
        if command["type"] == REPORT_CLEANUP:
            if (not sandbox or command["actorUserId"] != sandbox.get("userId")
                    or not has_capability(sandbox, DAEMON_CAPABILITY_REPORT_CLEANUP)
                    or command["expiresAt"] <= int(time.time() * 1000)):
                self.daemon_store.retire_command(command["id"], "Report cleanup authorization expired or unavailable.")
                return False
            return True
        missing_capability = missing_workspace_capability(command, sandbox)
        if not self._workspace_command_deliverable(
            sandbox_id, sandbox, command, missing_capability
        ):
            return False
        if command.get("type") != "run.start":
            return True
        return self._run_start_deliverable(sandbox_id, record, missing_capability)

    def _workspace_command_deliverable(
        self,
        sandbox_id: str,
        sandbox: dict[str, Any] | None,
        command: dict[str, Any],
        missing_capability: str | None,
    ) -> bool:
        if command.get("type") in WORKSPACE_BROWSE_COMMANDS and missing_capability:
            self.daemon_store.record_workspace_response(sandbox_id, {
                "type": "workspace.error", "commandId": command["id"],
                "path": command.get("path", ""), "code": "io-error",
                "message": f"This workspace requires {missing_capability} support; upgrade the daemon.",
            })
            return False
        if command.get("type") == "workspace.delete":
            # Local command storage cannot join the project SQL transaction.
            # Never deliver cleanup if that transaction rolled back, including
            # after a process crash between enqueue and database commit.
            if self.project_store is None or self.project_store.get_project(command["sessionId"]):
                self.daemon_store.record_workspace_response(sandbox_id, {
                    "type": "workspace.error", "commandId": command["id"],
                    "path": "", "code": "invalid-path",
                    "message": "Project still exists; cleanup cancelled.",
                })
                return False
            if not has_capability(sandbox or {}, DAEMON_CAPABILITY_PROJECT_WORKSPACE_DELETE):
                # An older daemon cannot execute this command. Keep the
                # durable lease eligible for retry after a runtime upgrade.
                return False
        return True

    def _run_start_deliverable(
        self,
        sandbox_id: str,
        record: dict[str, Any],
        missing_capability: str | None,
    ) -> bool:
        command = record["command"]
        request_id = command.get("_runRequestId")
        run_request = (
            self.daemon_store.get_run_request(request_id) if request_id else None
        )
        if run_request and missing_capability:
            self._fail_run_request(
                run_request,
                f"The {command.get('workspaceLayout')} requires a daemon with "
                f"{missing_capability} support.",
                delivery_never_sent=record.get("attempt") == 1,
            )
            return False
        try:
            status = self.store.session_status(command["sessionId"])
        except KeyError:
            status = None
        if run_request_is_live(run_request, command) and session_is_live(status):
            return True
        self._suppress_run_delivery(sandbox_id, record, run_request, status)
        return False

    def _suppress_run_delivery(
        self,
        sandbox_id: str,
        record: dict[str, Any],
        run_request: dict[str, Any] | None,
        session_status: str | None,
    ) -> None:
        command = record["command"]
        reason = SUPPRESSED_RUN_REASON
        self.daemon_store.mark_command_cancelled(
            sandbox_id,
            {
                "type": "run.cancelled",
                "commandId": command["id"],
                "sessionId": command["sessionId"],
                "runId": command["runId"],
                "agent": command["agent"],
                "reason": reason,
                **({"leaseId": record["leaseId"]} if record.get("leaseId") else {}),
            },
        )
        if run_request and run_request.get("status") in SUPPRESSIBLE_RUN_REQUEST_STATUSES:
            self.daemon_store.update_run_request_if_status(
                run_request["id"],
                run_request["status"],
                {"status": suppressed_run_request_status(session_status), "error": reason},
            )

    def available_command_count(self, sandbox_id: str, token: str | None) -> int:
        self._hydrate_node(sandbox_id)
        self._assert_authorized(sandbox_id, token)
        self._mark_seen(sandbox_id)
        return self.daemon_store.queued_command_count(sandbox_id)
