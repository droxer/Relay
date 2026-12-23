"""Recover staged and linked commands and confirm lost dispatches."""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

from loguru import logger

from ...core.daemon_capabilities import (
    DAEMON_CAPABILITY_EXECUTION_JOURNAL_REPORT,
    has_capability,
)
from ...core.daemon_records import EXECUTION_INTERRUPTED_STATE_KEY
from ...core.ids import new_relay_id
from .. import config
from ..state import RegistryState
from ..workflow.guard import assert_workflow_runtime_supported

TERMINAL_COMMAND_STATUSES = ("completed", "failed", "cancelled")


def lost_dispatch_event(command: dict[str, Any], sandbox: dict[str, Any], *, stopping: bool) -> dict[str, Any]:
    """The terminal event a daemon that never received run.start would have sent."""
    # A daemon that reports its journal at registration would have named
    # this run if it had admitted it, so its silence means never received.
    # Older daemons cannot say, so claim only what Relay observed.
    reason = (
        "The run never started: its computer did not receive it."
        if has_capability(sandbox, DAEMON_CAPABILITY_EXECUTION_JOURNAL_REPORT)
        else "The computer stopped responding before the run reported progress."
    )
    return {
        "type": "run.cancelled" if stopping else "run.failed",
        "commandId": command["id"],
        "sessionId": command["sessionId"],
        "runId": command["runId"],
        "agent": command["agent"],
        **({"reason": reason} if stopping else {"error": reason, "exitCode": 1, "_deliveryLost": True}),
    }


class DeliveryRecoveryMixin(RegistryState):
    def _recovery_request_for_transition(self, observed: dict[str, Any]) -> dict[str, Any] | None:
        if "assignments" in observed:
            return observed
        current = self.daemon_store.get_run_request(observed["id"])
        # Leave a different attempt for the next recovery pass. Its runtime
        # may have started while the current page was being inspected.
        if current is None or any(
            current.get(key) != observed.get(key)
            for key in (
                "status",
                "currentCommandId",
                "currentRunId",
                "currentIndex",
            )
        ):
            return None
        return current

    @contextmanager
    def _delivery_failure_budget(self, request: dict[str, Any]) -> Iterator[None]:
        """Staged and linked-but-unpublished commands bypass the normal enqueue
        helper, but share its failure budget."""
        try:
            yield
        except Exception as error:
            try:
                self._record_follow_up_failure(request, error)
            except Exception:  # noqa: BLE001 - best-effort side effect; logged, retried by the next pass
                logger.exception("Could not record delivery recovery failure", run_request_id=request["id"])
            raise

    def _recover_unlinked_request(self, request: dict[str, Any]) -> None:
        staged = self.daemon_store.pending_command_for_run_request(request["id"])
        if not staged:
            if not self._follow_up_backing_off(request):
                self._follow_up_run_request(request)
            return
        if self._follow_up_backing_off(request):
            return
        with self._delivery_failure_budget(request):
            self._redeliver_staged_command(request, staged)

    def _redeliver_staged_command(self, request: dict[str, Any], staged: dict[str, Any]) -> None:
        assert_workflow_runtime_supported(request)
        command = staged["command"]
        if not self.store.session_has_agent_run(request["sessionId"], command["runId"]):
            claim = self._claim_staged_command(request["id"], command)
            if not claim:
                return
            request, command = claim
            if not (request.get("taskId") and command.get("reportExecutionStarted")):
                self._ensure_agent_started_for_command(request, command)
        linked = self.daemon_store.update_run_request_if_claimed(
            request["id"],
            "_relay_dispatch_claim_id",
            command.get("_dispatchClaimId", ""),
            self._run_request_command_link(command),
        )
        if not linked:
            claim = self._claim_staged_command(command["_runRequestId"], command)
            if not claim:
                return
            claimed, command = claim
            linked = self.daemon_store.update_run_request_if_claimed(
                claimed["id"],
                "_relay_dispatch_claim_id",
                command["_dispatchClaimId"],
                self._run_request_command_link(command),
            )
            if not linked:
                return
        published = self._publish_run_start(linked, command)
        if published:
            self._record_queued_delivery(command)

    def _claim_staged_command(
        self, run_request_id: str, command: dict[str, Any]
    ) -> tuple[dict[str, Any], dict[str, Any]] | None:
        """Claim dispatch of a run request and stamp the claim on its staged command."""
        claimed = self.daemon_store.claim_run_request_dispatch(
            run_request_id,
            new_relay_id("claim"),
            config.DISPATCH_CLAIM_LEASE_SECONDS,
        )
        if not claimed:
            return None
        claimed_command = {
            **command,
            "_dispatchClaimId": claimed["state"]["_relay_dispatch_claim_id"],
        }
        self.daemon_store.update_staged_command(claimed_command["id"], claimed_command)
        return claimed, claimed_command

    def _recover_linked_request(self, request: dict[str, Any], command_id: str) -> None:
        command_record = self.daemon_store.get_command_recovery(command_id)
        if command_record and command_record.get("status") == "pending":
            current = self._recovery_request_for_transition(request)
            if current is None:
                return
            request = current
            assert_workflow_runtime_supported(request)
            if self._follow_up_backing_off(request):
                return
            with self._delivery_failure_budget(request):
                published = self._publish_run_start(request, command_record["command"])
                if not published:
                    return
                self._record_queued_delivery(command_record["command"])
        if command_record and command_record.get("status") in TERMINAL_COMMAND_STATUSES:
            terminal_event = command_record["command"].get("_terminalEvent")
            if isinstance(terminal_event, dict):
                self._claim_and_advance_run_request(terminal_event)
                return
        parallel = bool(request.get("parentRequestId"))
        if parallel:
            self._hydrate_node(request["nodeId"])
        sandbox = self.sandboxes.get(request["nodeId"])
        if not sandbox:
            if not parallel:
                current = self._recovery_request_for_transition(request)
                if current is not None:
                    self._fail_run_request(current, f"Daemon node {request['nodeId']} disappeared.")
            return
        if command_record and self._settle_lost_dispatch(
            request,
            command_record,
            stopping=bool((request.get("state") or {}).get("_relay_stop_command_id")),
        ):
            return
        # A node heartbeat can land on a different backend replica from this
        # reaper. Command leases are the durable ownership signal, so
        # replica-local liveness must not make the run terminal.
        outcome = self._stale_run_outcome(request)
        if outcome:
            current = self._recovery_request_for_transition(request)
            if current is None:
                return
            outcome = self._stale_run_outcome(current)
            if not outcome:
                return
            self.cancel_active_run(
                request["nodeId"], request["sessionId"], outcome, expected_run_request_id=request["id"]
            )
            if not parallel:
                self._fail_run_request(current, outcome)

    # -- lost dispatches ----------------------------------------------------

    def _settle_lost_dispatch(self, request: dict[str, Any], command_record: dict[str, Any], *, stopping: bool) -> bool:
        """Close a delivered run.start that no daemon is executing.

        A poll response the daemon never read leaves run.start dispatched with
        nobody running it. It is never redelivered (that could run the agent
        twice) and a daemon that never saw it never acknowledges a stop, so the
        run would hold its node's slot forever.

        Timeout and lost liveness are not exit evidence, but this is: the run
        never showed a sign of life (no lease renewal, run.executing, or output
        ever stamped `currentProgressAt`) and its lease lapsed a full lease
        period ago on a node that is still heartbeating. A run the daemon did
        receive always leaves progress behind, including one whose terminal
        event is still retrying (the daemon stops renewing those), so a
        finished run is never relabelled as lost. The reaper records the
        terminal event that daemon would have sent.
        """
        confirmed = self._confirm_lost_dispatch(request, command_record)
        if not confirmed:
            return False
        sandbox, fresh_command = confirmed
        command = fresh_command.get("command") or {}
        event = lost_dispatch_event(command, sandbox, stopping=stopping)
        mark_terminal = self.daemon_store.mark_command_cancelled if stopping else self.daemon_store.mark_command_failed
        if not mark_terminal(request["nodeId"], event):
            return False
        logger.warning(
            "Settled a run.start its daemon never received",
            node_id=request["nodeId"],
            command_id=command["id"],
            run_id=command["runId"],
            outcome=event["type"],
        )
        self.daemon_store.mark_cancel_commands_completed(request["nodeId"], command["id"])
        self._claim_and_advance_run_request(event)
        return True

    def _confirm_lost_dispatch(
        self, request: dict[str, Any], command_record: dict[str, Any]
    ) -> tuple[dict[str, Any], dict[str, Any]] | None:
        """The live node and fresh command record when a dispatch is still lost."""
        if not self._looks_lost(request, command_record):
            return None
        self._refresh_persisted_liveness(request["nodeId"])
        sandbox = self.sandboxes.get(request["nodeId"])
        if not sandbox or not self._liveness(sandbox)["online"]:
            return None
        # Re-read after the liveness refresh: a heartbeat that landed since the
        # reaper's first read renews the lease and records progress.
        fresh_request = self.daemon_store.get_run_request(request["id"])
        fresh_command = self.daemon_store.get_command(command_record["id"])
        if (
            not fresh_request
            or not fresh_command
            or fresh_command.get("leaseExpiresAt") != command_record.get("leaseExpiresAt")
            or not self._looks_lost(fresh_request, fresh_command)
        ):
            return None
        return sandbox, fresh_command

    def _looks_lost(self, request: dict[str, Any], command_record: dict[str, Any]) -> bool:
        lease_expires_at = command_record.get("leaseExpiresAt")
        return bool(
            command_record.get("status") == "dispatched"
            and (command_record.get("command") or {}).get("type") == "run.start"
            and not request.get("currentProgressAt")
            # The daemon said it received this run; it was not lost in transit.
            and not (request.get("state") or {}).get(EXECUTION_INTERRUPTED_STATE_KEY)
            and lease_expires_at
            and self._age_ms(lease_expires_at) > config.LOST_DISPATCH_GRACE_SECONDS * 1000
        )

    def _stale_run_outcome(self, request: dict[str, Any]) -> str | None:
        """Name why a run should be reaped, or None while it is still allowed to run.

        A long agent turn is normal work, so the idle clock runs from the last
        progress the run reported and only falls back to dispatch time while it
        has reported none. The absolute cap still runs from dispatch, so a run
        that streams forever without finishing is not immortal.
        """
        current_started_at = request.get("currentStartedAt")
        if not current_started_at:
            return None
        # Idle is checked first: a quiet run is diagnosed more precisely by how
        # long it has been silent than by how long it has existed.
        idle_since = request.get("currentProgressAt") or current_started_at
        if self._age_ms(idle_since) > config.DAEMON_RUN_TIMEOUT_MS:
            return "Daemon run timed out."
        if self._age_ms(current_started_at) > config.DAEMON_RUN_MAX_DURATION_MS:
            return "Daemon run exceeded its maximum duration."
        return None
