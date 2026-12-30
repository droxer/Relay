"""Finding runs a node stopped reporting on, settling lost dispatches, and pruning old records.

A mixin of ``DaemonNodeRegistry``: it shares the registry's state and locks
(declared on ``RegistryState``) and is not used on its own.
"""

from __future__ import annotations

import time
from collections.abc import Iterable, Mapping
from datetime import UTC, datetime, timedelta
from typing import Any

from loguru import logger

from ...collaboration.approvals import awaits_approval
from ...collaboration.models import (
    COLLABORATION_ADMISSION_EXPIRED_ERROR,
    COLLABORATION_ADMISSION_EXPIRED_OUTCOME,
    COLLABORATION_ADMISSION_EXPIRED_STATE_KEY,
    COLLABORATION_MANIFEST_STATE_KEY,
    COLLABORATION_NEW_SESSION_STATE_KEY,
)
from ...persistence.engine import after_store_commit
from ...sessions.controller import SessionController
from ...tasks.execution import request_execution_owner
from .. import config
from ..records import (
    TERMINAL_EVENT_STATE_KEY,
)
from .delivery_recovery import TERMINAL_COMMAND_STATUSES, DeliveryRecoveryMixin

# A run whose reaping raises is retried on every reap tick, forever: reaping
# failing is never exit evidence, so it must not release the reservation. To
# keep a poisoned run from hiding among routine warnings, consecutive failures
# are counted per run and escalated to an error log after this many in a row
# (and again at every further multiple of it). At the default liveness tick
# that is under a minute of a run failing every pass.
REAP_FAILURE_ESCALATION_THRESHOLD = 5
# The counts live in memory on the registry. A fleet only has as many failing
# runs as active runs, so this cap is generous; past it the run that failed
# least recently is forgotten (it restarts at one if it fails again).
REAP_FAILURE_TRACKING_LIMIT = 1024

TERMINAL_SESSION_STATUSES = ("completed", "failed", "cancelled")
RECOVERY_BATCH_SIZE = 100


class _LoggedReapFailure(Exception):
    """A per-run step already logged its own failure; only count it."""


def select_orphaned_runs(
    runs: Iterable[dict[str, Any]], sandboxes: Mapping[str, dict[str, Any]]
) -> list[dict[str, Any]]:
    """Active runs whose node is gone or retired."""
    orphaned: list[dict[str, Any]] = []
    for run in runs:
        node = sandboxes.get(run["nodeId"])
        if node and not node.get("retiredAt"):
            continue
        orphaned.append(run)
    return orphaned


def prepared_round_is_durable(request: dict[str, Any], session: dict[str, Any]) -> bool:
    """Whether a prepared request's collaboration round reached the session log.

    The snapshot's ``collaborationRounds`` is the reduced form of every
    ``collaboration.round.started`` event, so a header read answers this
    without replaying the log; a hydrated session answers the same way.
    """
    manifest = (request.get("state") or {}).get(COLLABORATION_MANIFEST_STATE_KEY)
    round_id = manifest.get("roundId") if isinstance(manifest, dict) else None
    if not round_id:
        return False
    return any(
        item.get("roundId") == round_id
        for item in session.get("collaborationRounds") or []
    ) or any(
        event.get("type") == "collaboration.round.started"
        and (event.get("manifest") or {}).get("roundId") == round_id
        for event in session.get("events") or []
    )


def prepared_admission_expired(request: dict[str, Any], now: datetime) -> bool:
    updated_at = datetime.fromisoformat(request["updatedAt"])
    return (now - updated_at).total_seconds() >= config.PREPARED_ADMISSION_LEASE_SECONDS


def finalization_deferred(recovery_state: dict[str, Any], now: datetime) -> bool:
    """A finalizing request awaiting a person or a scheduled retry is left alone."""
    retry_at = recovery_state.get("_relay_finalization_retry_at")
    return bool(
        recovery_state.get("_relay_recovery_required")
        or (retry_at and datetime.fromisoformat(retry_at) > now)
    )


def dispatch_claim_held(
    request: dict[str, Any], has_staged_command: bool, now: datetime
) -> bool:
    """A dispatching request whose live claim has staged nothing yet is still owned."""
    claim_expires_at = (request.get("state") or {}).get("_relay_dispatch_claim_expires_at")
    return bool(
        not has_staged_command
        and isinstance(claim_expires_at, str)
        and datetime.fromisoformat(claim_expires_at) > now
    )


class RunReaperMixin(DeliveryRecoveryMixin):
    def reap_stale_runs(self, *, force: bool = True) -> None:
        if not force and time.monotonic() - self._last_reap_at < max(
            0.001, self.liveness_timeout_ms / 1000
        ):
            return
        # Recovery never holds the fleet-wide dispatch lock. Individual
        # transitions retain their own admission locks and durable claims.
        if not self._recovery_lock.acquire(blocking=False):
            return
        try:
            self._reap_stale_runs_unlocked(force=force)
        finally:
            self._recovery_lock.release()

    # -- consecutive failure tracking -------------------------------------

    def _reap_failure_counts(self) -> dict[str, int]:
        counts = getattr(self, "_reap_failures", None)
        if counts is None:
            counts = {}
            self._reap_failures = counts
        return counts

    def _note_reap_failure(self, key: str, **context: Any) -> int:
        """Count one more consecutive failure for ``key``; escalate past the threshold."""
        counts = self._reap_failure_counts()
        # Re-inserting keeps the dict ordered by most recent failure, so the
        # first key is the one to forget when the cap is reached.
        count = counts.pop(key, 0) + 1
        while len(counts) >= REAP_FAILURE_TRACKING_LIMIT:
            counts.pop(next(iter(counts)))
        counts[key] = count
        if count % REAP_FAILURE_ESCALATION_THRESHOLD == 0:
            logger.error(
                "Run reaping keeps failing; the run stays reserved and is retried",
                reap_key=key,
                consecutive_failures=count,
                **context,
            )
        return count

    def _clear_reap_failure(self, key: str) -> None:
        counts = getattr(self, "_reap_failures", None)
        if counts:
            counts.pop(key, None)

    # -- orphaned runs ------------------------------------------------------

    def _reap_orphaned_runs_unlocked(self) -> None:
        """Fail individual run records on retired or deleted nodes.

        When a node is fenced or removed while runs are still active, the
        corresponding run-request records may have already been cleaned up,
        but individual run records can linger and block the node from being
        fully deleted via `registry.delete`. This method marks those orphaned
        runs as failed so the deletion can proceed.
        """
        runs = self.daemon_store.list_active_runs(
            limit=RECOVERY_BATCH_SIZE, after_id=getattr(self, "_orphan_after_id", None)
        )
        self._orphan_after_id = runs[-1]["runId"] if len(runs) == RECOVERY_BATCH_SIZE else None
        for run in select_orphaned_runs(runs, self.sandboxes):
            self._reap_orphaned_run(run)

    def _reap_orphaned_run(self, run: dict[str, Any]) -> None:
        command_id = run.get("commandId")
        if not command_id:
            return
        command = self.daemon_store.get_command(command_id)
        if command and command.get("status") == "dispatched":
            self.cancel_active_run(run["nodeId"], run["sessionId"], "Runtime node retired; waiting for execution to stop.")
            return
        failure_key = f"orphan:{run['runId']}"
        try:
            self.daemon_store.mark_command_failed(
                run["nodeId"],
                {
                    "type": "run.failed",
                    "commandId": command_id,
                    "runId": run["runId"],
                    "sessionId": run.get("sessionId", ""),
                    "agent": run.get("agent", "unknown"),
                    "error": "Runtime node was retired or deleted while the run was active.",
                },
            )
            logger.info(
                "Reaped orphaned run on retired node",
                run_id=run["runId"],
                command_id=command_id,
                node_id=run["nodeId"],
            )
        except Exception as error:  # noqa: BLE001 - best-effort side effect; logged, retried by the next pass
            logger.warning(
                "Failed reaping orphaned run",
                run_id=run["runId"],
                node_id=run["nodeId"],
                error=str(error),
            )
            self._note_reap_failure(failure_key, run_id=run["runId"], node_id=run["nodeId"])
            return
        self._clear_reap_failure(failure_key)

    # -- run-request recovery -----------------------------------------------

    def _reap_stale_runs_unlocked(self, *, force: bool) -> None:
        monotonic_now = time.monotonic()
        if not force and monotonic_now - self._last_reap_at < max(
            0.001, self.liveness_timeout_ms / 1000
        ):
            self._maybe_prune_terminal_records(monotonic_now)
            return
        self._last_reap_at = monotonic_now
        self._maybe_prune_terminal_records(monotonic_now)
        self._reap_orphaned_runs_unlocked()
        for request in self._next_recovery_batch():
            self._recover_run_request(request)

    def _next_recovery_batch(self) -> list[dict[str, Any]]:
        if hasattr(self.daemon_store, "claim_recovery_requests"):
            return self.daemon_store.claim_recovery_requests(limit=RECOVERY_BATCH_SIZE)
        batch = self.daemon_store.list_active_run_requests(
            limit=RECOVERY_BATCH_SIZE, after_id=getattr(self, "_recovery_after_id", None)
        )
        self._recovery_after_id = batch[-1]["id"] if len(batch) == RECOVERY_BATCH_SIZE else None
        return batch

    def _recover_run_request(self, request: dict[str, Any]) -> None:
        """Recover one run request; a failure is logged and retried next pass."""
        failure_key = f"request:{request['id']}"
        try:
            self._recover_run_request_steps(request)
        except _LoggedReapFailure:
            self._note_reap_failure(failure_key, run_request_id=request["id"])
        except Exception:  # noqa: BLE001 - best-effort side effect; logged, retried by the next pass
            logger.exception("Run recovery failed", run_request_id=request["id"])
            self._note_reap_failure(failure_key, run_request_id=request["id"])
        else:
            self._clear_reap_failure(failure_key)

    def _recover_run_request_steps(self, request: dict[str, Any]) -> None:
        status = request.get("status")
        if status == "prepared":
            self._recover_prepared_request(request)
            return
        if status == "finalizing":
            self._recover_finalizing_request(request)
            return
        if status == "running" and (request.get("state") or {}).get("_relay_stop_command_id"):
            current = self._recovery_request_for_transition(request)
            if current is None or not (current.get("state") or {}).get("_relay_stop_command_id"):
                return
            request = current
            # Replay the durable intent if the coordinator died before
            # publishing its stable-id cancel command.
            self.cancel_active_run(
                request["nodeId"], request["sessionId"], request.get("error") or "Run stopped.",
                expected_run_request_id=request["id"],
            )
        session = self.store.get_session_recovery_status(request["sessionId"])
        if session.get("status") in TERMINAL_SESSION_STATUSES:
            current = self._recovery_request_for_transition(request)
            if current is not None:
                self._settle_request_for_terminal_session(current, session)
            return
        if status == "dispatching":
            staged = self.daemon_store.pending_command_for_run_request(request["id"])
            if dispatch_claim_held(request, bool(staged), datetime.now(UTC)):
                return
        command_id = request.get("currentCommandId")
        if not command_id:
            self._recover_unlinked_request(request)
            return
        self._recover_linked_request(request, command_id)

    def _recover_prepared_request(self, request: dict[str, Any]) -> None:
        # These locks serialize local admission only. Reload after waiting:
        # admission may already have linked a command.
        with self.dispatch_lock, self.dispatch_scope([request["nodeId"]]):
            current = self.daemon_store.get_run_request(request["id"])
            if not current or current.get("status") != "prepared":
                return
            self._recover_prepared_request_unlocked(current)

    def _recover_prepared_request_unlocked(self, request: dict[str, Any]) -> None:
        try:
            session = self.store.get_session_header(request["sessionId"])
        except KeyError:
            self._settle_prepared_request_for_missing_session(request["id"])
            return
        state = request["state"]
        terminal = session.get("status") in TERMINAL_SESSION_STATUSES
        if terminal and (state.get("_relay_parallel_workflow") or state.get("_relay_parallel_discussion")):
            self._settle_parallel_workflow_parent(request, session["status"])
            return
        # Another replica reserves a follow-up before it commits the message,
        # Thread reopen and round together. Until that round exists, a terminal
        # status may belong to the previous turn. Only the admission lease
        # can time out an uncommitted follow-up.
        durable = prepared_round_is_durable(request, session)
        if terminal and (
            durable or state.get(COLLABORATION_NEW_SESSION_STATE_KEY) or state.get("_relay_workflow_admission")
        ):
            self.daemon_store.update_run_request_if_status(
                request["id"], "prepared",
                {
                    "status": session["status"],
                    "error": (
                        "Prepared collaboration was not activated because "
                        f"the session is {session['status']}."
                    ),
                },
            )
            return
        if state.get("_relay_workflow_admission"):
            # Only the frozen ledger can authorize recovery of a successor.
            if not request.get("parentRequestId"):
                self._resume_workflow_admission(request["sessionId"], recovery_request_id=request["id"])
            return
        if durable:
            self.activate_run_request(request["id"])
            return
        if prepared_admission_expired(request, datetime.now(UTC)):
            # A slow commit may have finished while recovery was reading.
            # Serialize expiry with the same Thread mutation as admission.
            with self.store.mutation_scope(request["sessionId"]):
                current = self.daemon_store.get_run_request(request["id"])
                if not current or current["status"] != "prepared":
                    return
                session = self.store.get_session_header(request["sessionId"])
                if prepared_admission_expired(current, datetime.now(UTC)) and not prepared_round_is_durable(current, session):
                    self._expire_prepared_admission(current)

    def _settle_prepared_request_for_missing_session(self, request_id: str) -> None:
        reason = "Prepared collaboration session no longer exists."
        settled = self.daemon_store.update_run_request_if_status(request_id, "prepared", {
            "status": "failed", "error": reason,
        })
        if settled is not None:
            after_store_commit(self.daemon_store.engine, lambda: logger.info(
                reason, request_id=request_id, session_id=settled["sessionId"],
            ))

    def _expire_prepared_admission(self, request: dict[str, Any]) -> None:
        state = {
            **(request.get("state") or {}),
            COLLABORATION_ADMISSION_EXPIRED_STATE_KEY: True,
        }
        expired = self.daemon_store.update_run_request_if_status(
            request["id"], "prepared",
            {
                "status": "failed",
                "error": COLLABORATION_ADMISSION_EXPIRED_ERROR,
                "state": state,
            },
        )
        if expired and state.get(COLLABORATION_NEW_SESSION_STATE_KEY):
            SessionController(
                self.store,
                task_store=self.task_store,
                task_id=request.get("taskId"),
                task_execution_owner=request_execution_owner(request),
            ).fail_session(
                request["sessionId"],
                COLLABORATION_ADMISSION_EXPIRED_OUTCOME,
                hydrate=False,
            )

    def _recover_finalizing_request(self, request: dict[str, Any]) -> None:
        recovery_state = request.get("state") or {}
        if finalization_deferred(recovery_state, datetime.now(UTC)):
            return
        terminal_event = recovery_state.get(TERMINAL_EVENT_STATE_KEY)
        if not isinstance(terminal_event, dict):
            command = self.daemon_store.get_command(request.get("currentCommandId")) if request.get("currentCommandId") else None
            terminal_event = ((command or {}).get("command") or {}).get("_terminalEvent")
        if not isinstance(terminal_event, dict):
            self.daemon_store.update_run_request_if_status(request["id"], "finalizing", {
                "state": {**recovery_state, "_relay_recovery_required": True,
                          "_relay_recovery_reason": "missing_terminal_evidence"},
            })
            return
        # Reaping runs inside monitor_nodes(), which most routes call, so one
        # request that cannot be finalized must not take the rest of the API
        # down with it. Log and move on; the claim lease brings it back on the
        # next pass.
        try:
            self._claim_and_advance_run_request(terminal_event)
        except Exception as error:  # noqa: BLE001 - best-effort side effect; logged, retried by the next pass
            logger.exception(
                "Failed finalizing a stale run request",
                run_request_id=request.get("id"),
                node_id=request.get("nodeId"),
                error=str(error),
            )
            raise _LoggedReapFailure from error

    def _settle_request_for_terminal_session(
        self, request: dict[str, Any], session: dict[str, Any]
    ) -> None:
        if (
            session["status"] == "completed"
            and not request.get("currentCommandId")
            and (
                request.get("currentIndex", 0) >= len(request["assignments"])
                or awaits_approval(request)
            )
        ):
            # Closeout may have persisted the session before its task write
            # failed, or an approval park may have closed the thread before
            # recording its resume index. Replay that closeout rather than
            # suppressing the held step; repair_completion fences newer human
            # decisions.
            if not self._follow_up_backing_off(request):
                self._follow_up_run_request(request)
            return
        if session["status"] == "failed":
            SessionController(
                self.store, task_store=self.task_store, task_id=request.get("taskId"),
                task_execution_owner=request_execution_owner(request),
            ).fail_session(session["id"], session.get("finalOutcome") or "Execution failed.", hydrate=False)
        command_record = self.daemon_store.get_command(request.get("currentCommandId")) if request.get("currentCommandId") else None
        terminal_event = ((command_record or {}).get("command") or {}).get("_terminalEvent")
        if command_record and command_record.get("status") in TERMINAL_COMMAND_STATUSES and isinstance(terminal_event, dict):
            self._claim_and_advance_run_request(terminal_event)
            return
        if command_record and self._settle_lost_dispatch(request, command_record, stopping=True):
            return
        self._suppress_delivery_for_terminal_session(request, session, command_record)

    def _suppress_delivery_for_terminal_session(
        self,
        request: dict[str, Any],
        session: dict[str, Any],
        command_record: dict[str, Any] | None,
    ) -> None:
        staged = command_record or self.daemon_store.pending_command_for_run_request(request["id"])
        reason = f"Collaboration delivery was suppressed because the session is {session['status']}."
        patch: dict[str, Any] = {"status": session["status"], "error": reason}
        event = None
        if staged:
            command = staged["command"]
            event = {
                "type": "run.cancelled", "commandId": command["id"],
                "sessionId": command["sessionId"], "runId": command["runId"],
                "agent": command["agent"], "reason": reason,
            }
            # Fence delivery and retain the evidence before closing the
            # projection. A crash can replay normal finalization instead of
            # stranding a terminal request with a running agent.
            patch = {
                **patch,
                "status": "finalizing", "currentCommandId": command["id"],
                "currentRunId": command["runId"], "currentAgent": command["agent"],
                "state": {**request.get("state", {}), TERMINAL_EVENT_STATE_KEY: event},
            }
        terminalized = self.daemon_store.update_run_request_if_status(
            request["id"], request["status"], patch, require_undelivered=True,
        )
        if terminalized and event:
            self.daemon_store.mark_command_cancelled(request["nodeId"], event)
            self._claim_and_advance_run_request(event)

    def _maybe_prune_terminal_records(self, monotonic_now: float) -> None:
        if not hasattr(self.daemon_store, "prune_terminal_records"):
            return
        if monotonic_now - self._last_prune_at < config.DAEMON_RECORD_PRUNE_INTERVAL_SECONDS:
            return
        self._last_prune_at = monotonic_now
        self.daemon_store.prune_terminal_records(
            retention_seconds=config.DAEMON_COMMAND_RETENTION_SECONDS,
            per_node_limit=config.DAEMON_TERMINAL_RECORD_LIMIT,
            run_request_retention_seconds=config.DAEMON_RUN_REQUEST_RETENTION_SECONDS,
        )
        self._maybe_compact_session_output()

    def _maybe_compact_session_output(self) -> None:
        """Read the current admin override on each maintenance tick."""
        compact = getattr(self.store, "compact_completed_run_output", None)
        if compact is None:
            return
        try:
            override = getattr(self.store, "output_retention_days", lambda: None)()
            days = config.SESSION_OUTPUT_RETENTION_DAYS if override is None else override
            if days <= 0:
                return
            older_than = datetime.now(UTC) - timedelta(days=days)
            redacted = compact(older_than=older_than)
        except Exception:  # noqa: BLE001 - maintenance must not break reaping
            logger.exception("Session output compaction sweep failed")
            return
        if redacted:
            logger.info("Compacted streamed run output", events=redacted)
