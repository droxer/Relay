"""Execution truth and durable stop-and-delete recovery.

Task/session outcomes are projections, not proof that a remote process exited.
Only terminal command evidence releases a delivered execution reservation.
"""
from __future__ import annotations

import asyncio
import os
from contextlib import nullcontext
from datetime import datetime, UTC
from typing import Any

from loguru import logger

from ..collaboration.workflow.parallel import parallel_attempt_index
from ..collaboration.workflow_events import current_workflow_run

from ..daemon_registry.dispatch.workflow_admission import workflow_binding, workflow_request_state
from ..daemon_registry.dispatch.workflow_tasks import sync_workflow_task
from ..daemon_registry.runs.run_cursor import CLEARED_RUN_CURSOR
from ..core.daemon_records import (
    EXECUTION_INTERRUPTED_STATE_KEY,
    EXIT_UNCONFIRMED_STATE_KEY,
    RUNTIME_STARTED_COMMAND_STATE_KEY,
    STOP_ACK_LOST_STATE_KEY,
    STOP_ACK_GRACE_SECONDS,
    TERMINAL_CLAIM_EXPIRES_STATE_KEY,
    TERMINAL_CLAIM_ID_STATE_KEY,
    TERMINAL_EVENT_STATE_KEY,
)
from ..core.permission_requests import effective_permission_mode
from ..persistence.events import relay_event
from ..sessions.controller import SessionController
from ..sessions.task_scope import thread_task_scope

TERMINAL = {"completed", "failed", "cancelled"}
# How long a requested stop may go unconfirmed before Relay gives up on it.
STOP_GRACE_SECONDS = STOP_ACK_GRACE_SECONDS
QUEUE_STARTUP_GRACE_SECONDS = 10
RECONCILED_ERROR = (
    "Execution reported gone by an operator; the computer never sent exit evidence."
)
# How long a delivered run's lease may stay dead on an offline computer before
# Relay gives up waiting and lets a person report the agent gone. Nothing is
# released automatically: liveness loss is never exit evidence on its own.
UNRESPONSIVE_RECOVERY_SECONDS = float(
    os.environ.get("RELAY_EXECUTION_UNRESPONSIVE_RECOVERY_SECONDS", "600")
)


def _parse_time(value: str) -> datetime:
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def _queue_wait_confirmed(queued_at: object, now: datetime) -> bool:
    """Only a fresh execution read can confirm a wait past the startup grace."""
    if isinstance(queued_at, str):
        try:
            return (now - _parse_time(queued_at)).total_seconds() >= QUEUE_STARTUP_GRACE_SECONDS
        except (TypeError, ValueError):
            pass
    # Older requests without an admission time have no startup grace.
    return True


def _parked_workflow_reason(session: dict[str, Any]) -> str | None:
    runs = session.get("workflowRuns") or []
    status = session.get("workflowStatus") or (runs[-1].get("status") if runs else None)
    if status == "blocked":
        return "workflow_blocked"
    if status in ("awaiting_approval", "awaiting_input"):
        return "workflow_waiting_for_human"
    return None


def _parse_lease_window(command: dict[str, Any] | None, now: datetime) -> tuple[bool, float | None]:
    lease = (command or {}).get("leaseExpiresAt")
    if not lease:
        return False, None
    try:
        expires = _parse_time(lease)
        return expires > now, (now - expires).total_seconds()
    except (ValueError, TypeError):
        return False, None


def _has_running_agent(session: dict[str, Any]) -> bool:
    return bool(session.get("hasRunningAgent")) or any(
        run.get("status") == "running" for run in session.get("agentRuns", [])
    )


def _dispatched_command_phase(
    session: dict[str, Any],
    state: dict[str, Any],
    command: dict[str, Any],
    *,
    live: bool,
    computer_online: bool | None,
) -> tuple[str, str, bool]:
    command_payload = command.get("command") or {}
    if state.get(EXECUTION_INTERRUPTED_STATE_KEY):
        # The daemon restarted and said it will not resume this run;
        # the lease it was handed before the crash proves nothing.
        return "recovery_required", "execution_interrupted", False
    if state.get(EXIT_UNCONFIRMED_STATE_KEY):
        # The daemon itself says it cannot verify the stopped process
        # exited; waiting longer will not produce that evidence.
        return "recovery_required", "termination_unconfirmed", live
    if state.get(STOP_ACK_LOST_STATE_KEY):
        return "recovery_required", "execution_lost", live
    if (state.get("_relay_stop_command_id") or session.get("deletionRequestedAt")) and (
        live or computer_online is True
    ):
        # A daemon stops renewing a run's lease once it holds the
        # exit report, so a stop in flight on a reachable computer is
        # still stopping. The stop grace below bounds that wait.
        return "stopping", "awaiting_termination", live
    if not live:
        return "unresponsive", "execution_unconfirmed", live
    if (
        command_payload.get("reportRuntimeStartup")
        and state.get(RUNTIME_STARTED_COMMAND_STATE_KEY) != command["id"]
    ):
        return "starting", "runtime_starting", live
    return "running", "execution_active", live


def _request_phase(
    session: dict[str, Any],
    request: dict[str, Any],
    command: dict[str, Any] | None,
    *,
    live: bool,
    computer_online: bool | None,
) -> tuple[str, str | None, bool, str | None]:
    state = request.get("state") or {}
    if state.get("_relay_recovery_required"):
        return "recovery_required", state.get("_relay_recovery_reason") or "finalization_failed", False, None
    if request.get("status") == "finalizing" or (command or {}).get("status") in TERMINAL:
        return "finalizing", "saving_results", False, None
    if command and command.get("status") == "dispatched":
        phase, reason, confirmed = _dispatched_command_phase(
            session, state, command, live=live, computer_online=computer_online
        )
        return phase, reason, confirmed, None
    if (
        request.get("status") == "prepared"
        and state.get("_relay_workflow_admission")
        and not request.get("currentCommandId")
        and not command
        and not _has_running_agent(session)
    ):
        parked_workflow = _parked_workflow_reason(session)
        if parked_workflow:
            return "terminal", parked_workflow, False, parked_workflow
    return "queued", "awaiting_dispatch", False, None


def _terminal_event_outcome(event: dict[str, Any]) -> str:
    if event["type"] == "run.cancelled":
        return "cancelled"
    if event["type"] == "run.completed" and event.get("exitCode") == 0:
        return "completed"
    return "failed"


def execution_status(session: dict[str, Any], request: dict[str, Any] | None,
                     command: dict[str, Any] | None, *, now: datetime | None = None,
                     computer_online: bool | None = None) -> dict[str, Any]:
    now = now or datetime.now(UTC)
    state = (request or {}).get("state") or {}
    command_payload = (command or {}).get("command") or {}
    live, lease_dead_for = _parse_lease_window(command, now)
    phase: str = "terminal"
    reason: str | None = None
    confirmed = False
    parked_workflow: str | None = None
    if request:
        phase, reason, confirmed, parked_workflow = _request_phase(
            session, request, command, live=live, computer_online=computer_online
        )
    elif _has_running_agent(session) and session.get("status") != "cancelled":
        # Legacy records without durable ownership need reconciliation, not a
        # guess based on a completed/failed session label.
        phase, reason = "recovery_required", "orphaned_run"
    # A daemon that died mid-run also stops renewing its lease, so a stopped
    # run can read unresponsive instead of stopping; the grace applies to both.
    if phase in ("stopping", "unresponsive") and _stop_grace_elapsed(session, state, now):
        phase, reason = "recovery_required", "termination_unconfirmed"
    if (
        phase == "unresponsive"
        and computer_online is not True
        and lease_dead_for is not None
        and lease_dead_for >= UNRESPONSIVE_RECOVERY_SECONDS
    ):
        phase, reason = "recovery_required", "execution_lost"
    # A late report can restore evidence while the durable recovery flag still
    # says it is missing. Protect that result and offer saving it again.
    if reason == "missing_terminal_evidence" and (
        isinstance(state.get(TERMINAL_EVENT_STATE_KEY), dict)
        or isinstance(command_payload.get("_terminalEvent"), dict)
    ):
        reason = "finalization_failed"
    # Lost evidence has nothing to save, so retrying the save only re-marks it.
    evidence_lost = reason == "missing_terminal_evidence"
    # A finalizing request or a terminal command holds a result the daemon did
    # report; asserting the run gone would discard it. Without a request there
    # is nothing left to finalize it into.
    retained_result = request is not None and not evidence_lost and (
        request.get("status") == "finalizing" or (command or {}).get("status") in TERMINAL
    )
    queued_at = None
    if phase == "queued":
        # A Workflow can reuse its request across steps and approval gates.
        queued_at = (command or {}).get("createdAt") or (request or {}).get("createdAt")
    return {
        "phase": phase, "executionConfirmed": confirmed,
        "computerOnline": computer_online,
        "deletionRequested": bool(session.get("deletionRequestedAt")),
        # A parked workflow still owns its prepared request. Stop and delete
        # must cancel it through the usual path even though no agent is live.
        "canDelete": phase == "terminal" and not parked_workflow, "blockingReason": reason,
        "canRetrySave": phase == "recovery_required" and request is not None and not evidence_lost
        and request.get("status") == "finalizing" and bool(state.get(TERMINAL_CLAIM_ID_STATE_KEY)),
        "canReportGone": phase == "recovery_required" and reason != "finalization_failed"
        and not retained_result,
        "lastConfirmedAt": (request or {}).get("currentProgressAt"),
        "queuedAt": queued_at,
        **({"startingRunId": command_payload.get("runId")} if phase == "starting" else {}),
        **({"queueWaitConfirmed": _queue_wait_confirmed(queued_at, now)} if phase == "queued" else {}),
        "nextRecoveryAt": state.get("_relay_finalization_retry_at"),
        **(
            {"permissionMode": effective_permission_mode(session, command.get("command") or {})}
            if request and command and command.get("status") not in TERMINAL
            else {}
        ),
    }


def _stop_grace_elapsed(session: dict[str, Any], state: dict[str, Any], now: datetime) -> bool:
    """Whether the earliest stop intent has gone unconfirmed past the grace.

    The deletion is itself a stop intent: the run-request stop marker is only
    written for a running request, so a delete that could not record one must
    still start the clock, or the thread waits forever.
    """
    marks = [state.get("_relay_stop_requested_at"), session.get("deletionRequestedAt")]
    marks = [mark for mark in marks if mark]
    if not marks:
        return False
    try:
        asked_at = min(
            datetime.fromisoformat(str(mark).replace("Z", "+00:00")) for mark in marks
        )
        return (now - asked_at).total_seconds() >= STOP_GRACE_SECONDS
    except (ValueError, TypeError):
        return True  # An unreadable mark must not hold the thread hostage.


class ExecutionLifecycleService:
    def __init__(self, registry: Any, chat_store: Any, *, interval_seconds: float = 5.0):
        self.registry = registry
        self.chat_store = chat_store
        self.interval_seconds = interval_seconds
        self.clock = lambda: datetime.now(UTC)
        self._task: asyncio.Task | None = None
        self._stop = asyncio.Event()
        self._deletion_cursor: tuple[datetime, str] | None = None

    @staticmethod
    def _parallel_requests(
        requests: list[dict[str, Any]], parent: dict[str, Any],
    ) -> list[dict[str, Any]]:
        return [item for item in requests if item.get("parentRequestId") == parent["id"]]

    def _parallel_statuses(
        self, session: dict[str, Any], requests: list[dict[str, Any]],
        commands: dict[str, Any], online: bool | None, now: datetime,
    ) -> list[tuple[dict[str, Any], dict[str, Any]]]:
        priorities = {"recovery_required": 0, "stopping": 1, "running": 2, "starting": 3,
                      "finalizing": 4, "unresponsive": 5, "queued": 6, "terminal": 7}
        statuses = [(item, execution_status(session, item, commands.get(item.get("currentCommandId", "")),
                                             now=now, computer_online=online)) for item in requests]
        return sorted(statuses, key=lambda pair: priorities[pair[1]["phase"]])

    def status(self, session: dict[str, Any]) -> dict[str, Any]:
        store = self.registry.daemon_store
        request = store.active_run_request_for_session_any_node(session["id"])
        command = store.get_command(request["currentCommandId"]) if request and request.get("currentCommandId") else None
        if not request:
            # Preserve protection for old commands that predate run requests.
            runs = store.list_active_runs(session_ids={session["id"]})
            if runs:
                command = store.get_command(runs[0]["commandId"])
                if command and command.get("status") not in TERMINAL:
                    request = {"status": "running", "state": {}}
        node_id = (request or {}).get("nodeId") or (command or {}).get("nodeId")
        node = store.get_node(node_id) if node_id else None
        online = self.registry._liveness(node)["online"] if node else None
        if request and request["state"].get("_relay_parallel_workflow"):
            statuses = self._read_parallel_statuses(session, request, online)
            if statuses:
                return statuses[0][1]
        return execution_status(session, request, command, now=self.clock(), computer_online=online)

    def _read_parallel_statuses(
        self, session: dict[str, Any], parent: dict[str, Any], online: bool | None,
    ) -> list[tuple[dict[str, Any], dict[str, Any]]]:
        store = self.registry.daemon_store
        children = self._parallel_requests(store.list_active_run_requests(session_ids={session["id"]}), parent)
        commands = store.get_commands({item["currentCommandId"] for item in children if item.get("currentCommandId")})
        return self._parallel_statuses(session, children, commands, online, self.clock())

    def annotate(self, sessions: list[dict[str, Any]]) -> list[dict[str, Any]]:
        store = self.registry.daemon_store
        if not sessions:
            return []
        session_ids = {s["id"] for s in sessions}
        all_requests = store.list_active_run_requests(session_ids=session_ids)
        requests = {item["sessionId"]: item for item in all_requests if not item.get("parentRequestId")}
        children: dict[str, list[dict[str, Any]]] = {}
        for item in all_requests:
            if parent_id := item.get("parentRequestId"):
                children.setdefault(parent_id, []).append(item)
        legacy = {
            r["sessionId"]: r for r in store.list_active_runs(session_ids=session_ids)
        }
        command_ids = {
            r["currentCommandId"]
            for r in all_requests
            if r.get("currentCommandId")
        }
        command_ids.update(
            r["commandId"] for r in legacy.values() if r.get("commandId")
        )
        commands = store.get_commands(command_ids)
        node_ids = {r.get("nodeId") for r in [*requests.values(), *legacy.values()] if r.get("nodeId")}
        nodes = store.get_node_liveness(node_ids) if node_ids else {}
        result = []
        now = self.clock()
        for session in sessions:
            request = requests.get(session["id"])
            command_id = (request or {}).get("currentCommandId") or (legacy.get(session["id"]) or {}).get("commandId")
            command = commands.get(command_id) if command_id else None
            if not request and command and command.get("status") not in TERMINAL:
                request = {"status": "running", "state": {}}
            node_id = (request or {}).get("nodeId") or (legacy.get(session["id"]) or {}).get("nodeId")
            node = nodes.get(node_id) if node_id else None
            online = self.registry._liveness(node)["online"] if node else None
            parallel_statuses = self._parallel_statuses(session, children.get(request["id"], []), commands, online, now) if request and request.get("id") in children else []
            status = parallel_statuses[0][1] if parallel_statuses else execution_status(session, request, command, now=now, computer_online=online)
            result.append({**session, "execution": status})
        return result

    def admission_scope(self):
        # File-backed command admission uses the same interprocess lock. The
        # database store instead locks the session row during admission/delete.
        return getattr(self.registry.daemon_store, "_run_request_claim_lock", nullcontext)()

    def reconcile(self, session_id: str, user_id: str) -> dict[str, Any] | None:
        """Record a person's assertion that a blocked execution is really gone.

        Exit evidence only ever arrives from the daemon, so a computer that
        never comes back holds its reservation forever: the thread cannot be
        deleted, and the node cannot be deleted either because the stuck
        request still counts as active work. This is the one path that releases
        a reservation without that evidence. It is therefore confined to an
        execution Relay has already given up on, and the assertion is written
        to the log with its actor so the record never reads as observed exit.

        Returns None when the execution does not qualify; the caller refuses.
        """
        with self.registry.dispatch_lock, self.admission_scope():
            session = self.registry.store.get_session(session_id)
            status = self.status(session)
            if not status["canReportGone"]:
                return None
            return self._reconcile_locked(session, user_id)

    def _reconcile_locked(
        self, session: dict[str, Any], user_id: str
    ) -> dict[str, Any] | None:
        """Recheck and settle under the same durable thread lock as admission.

        The first eligibility observation may predate a replacement admitted
        on another replica. Never apply that old assertion to the replacement.
        """
        with self.registry.store.mutation_scope(session["id"]):
            session = self.registry.store.get_session(session["id"])
            status = self.status(session)
            if not status["canReportGone"]:
                return None
            return self._reconcile_execution(session, user_id, status["blockingReason"])

    def _reconcile_execution(
        self, session: dict[str, Any], user_id: str, blocking_reason: str | None
    ) -> dict[str, Any]:
        """Apply the assertion while the thread's admission lock is held."""
        session_id = session["id"]
        request = self.registry.daemon_store.active_run_request_for_session_any_node(session_id)
        if request and request["state"].get("_relay_parallel_workflow"):
            return self._reconcile_parallel_workflow(session, request, user_id)
        session = self.registry.store.append_event(session_id, relay_event(
            "session.execution_reconciled", session_id,
            {"actorUserId": user_id, "blockingReason": blocking_reason},
        ))
        # The delivered command keeps its own liveness, so closing only the
        # request would leave the legacy active-run fallback reporting the
        # execution as live. Record the same terminal transition the
        # daemon's own run.cancelled would have produced.
        daemon_store = self.registry.daemon_store
        for active in daemon_store.list_active_runs(session_ids={session_id}):
            daemon_store.mark_command_cancelled(active["nodeId"], {
                "commandId": active["commandId"], "sessionId": session_id,
                "runId": active["runId"], "agent": active.get("agent"),
                "reason": RECONCILED_ERROR,
            })
            daemon_store.retire_run_stops(active["nodeId"], active["commandId"], RECONCILED_ERROR)
            self.registry.clear_run_output(active["runId"])
            self.registry.active_commands.pop(active["commandId"], None)
        if request:
            state = dict(request.get("state") or {})
            # Drop the retry/claim bookkeeping too, or finalization keeps
            # waking up for a run nobody is going to report on.
            for key in (TERMINAL_CLAIM_ID_STATE_KEY, TERMINAL_CLAIM_EXPIRES_STATE_KEY,
                        "_relay_recovery_required", "_relay_finalization_retry_at",
                        EXECUTION_INTERRUPTED_STATE_KEY, EXIT_UNCONFIRMED_STATE_KEY):
                state.pop(key, None)
            self.registry.daemon_store.update_run_request(request["id"], {
                "status": "cancelled", "state": state,
                "error": RECONCILED_ERROR,
            })
        for run in session.get("agentRuns", []):
            if run.get("status") != "running":
                continue
            session = self.registry.store.append_event(session_id, relay_event(
                "agent.completed", session_id, {
                    "runId": run["id"], "agent": run["agent"], "status": "cancelled",
                    "exitCode": 130, "agentLog": run.get("agentLog", ""),
                },
            ))
        if (
            request and session.get("workflowRuns") and session.get("status") not in TERMINAL
            and not session.get("deletionRequestedAt")
            and not (request.get("state") or {}).get("_relay_stop_actor_user_id")
        ):
            # Preserve the workflow for an explicit retry after the human's
            # recorded assertion. Reconciliation itself never re-admits work.
            run = current_workflow_run(session)
            binding = workflow_binding(run)
            session = self.registry.store.append_event(session_id, relay_event(
                "workflow.interrupted", session_id,
                {**{key: value for key, value in binding.items() if key != "revision"},
                 "expectedRevision": run["revision"], "actorUserId": user_id,
                 "commandId": request.get("currentCommandId"), "runId": request.get("currentRunId")},
            ))
            self.registry.daemon_store.update_run_request(request["id"], {
                "status": "prepared", **CLEARED_RUN_CURSOR,
                "state": workflow_request_state(current_workflow_run(session), request),
            })
            sync_workflow_task(self.registry, request, session)
            return self.status(session)
        if session.get("status") not in TERMINAL:
            # Same seam deletion uses, so task execution bookkeeping is
            # released exactly once and in one place.
            task_id, task_owner = thread_task_scope(
                session, request, self.registry.task_store, self.registry.daemon_store
            )
            controller = SessionController(
                self.registry.store, task_store=self.registry.task_store,
                task_id=task_id, task_execution_owner=task_owner,
            )
            session = controller.cancel_session(session_id, RECONCILED_ERROR)
        logger.info("Execution reconciled by assertion", session_id=session_id,
                    user_id=user_id, blocking_reason=blocking_reason)
        return self.status(session)

    def _reconcile_parallel_workflow(
        self, session: dict[str, Any], parent: dict[str, Any], user_id: str,
    ) -> dict[str, Any]:
        sid = session["id"]
        store = self.registry.daemon_store
        node = store.get_node(parent["nodeId"])
        online = self.registry._liveness(node)["online"] if node else None
        for attempt, status in self._read_parallel_statuses(session, parent, online):
            if not status["canReportGone"]:
                continue
            command_id = attempt["currentCommandId"]
            run_id = attempt["currentRunId"]
            session = self.registry.store.append_event(sid, relay_event("session.execution_reconciled", sid, {
                "actorUserId": user_id, "blockingReason": status["blockingReason"], "runId": run_id, "commandId": command_id,
            }))
            store.mark_command_cancelled(attempt["nodeId"], {
                "commandId": command_id, "sessionId": sid, "runId": run_id,
                "agent": attempt.get("currentAgent"), "reason": RECONCILED_ERROR,
            })
            store.retire_run_stops(attempt["nodeId"], command_id, RECONCILED_ERROR)
            self.registry.clear_run_output(run_id)
            self.registry.active_commands.pop(command_id, None)
            self.registry._close_terminal_session_agent({
                "type": "run.cancelled", "runId": run_id, "sessionId": sid,
                "agent": attempt.get("currentAgent"), "reason": RECONCILED_ERROR, "exitCode": 130,
            })
            store.update_run_request(attempt["id"], {
                "status": "cancelled", "state": {}, "error": RECONCILED_ERROR, **CLEARED_RUN_CURSOR,
            })
            if session["status"] not in TERMINAL and not session.get("deletionRequestedAt"):
                run = current_workflow_run(session)
                binding = workflow_binding(run, parallel_attempt_index(run, attempt["state"]["_relay_workflow_admission"]))
                binding.pop("revision")
                session = self.registry.store.append_event(sid, relay_event("workflow.interrupted", sid, {
                    **binding, "expectedRevision": run["revision"], "actorUserId": user_id,
                    "commandId": command_id, "runId": run_id,
                }))
        session = self.registry.store.get_session_header(sid)
        if session["status"] in TERMINAL:
            self.registry._settle_parallel_workflow_parent(parent, session["status"])
        else:
            sync_workflow_task(self.registry, parent, session)
        return self.status(session)

    def request_delete(self, session_id: str, user_id: str) -> dict[str, Any] | None:
        with self.registry.dispatch_lock, self.admission_scope():
            session = self.registry.store.get_session(session_id)
            if not session.get("deletionRequestedAt"):
                session = self.registry.store.append_event(session_id, relay_event(
                    "session.deletion_requested", session_id, {"requestedBy": user_id},
                ))
            return self.finish_delete(session_id)

    def finish_delete(self, session_id: str) -> dict[str, Any] | None:
        with self.registry.dispatch_lock, self.admission_scope():
            session = self.registry.store.get_session(session_id)
            if not session.get("deletionRequestedAt"):
                return self.status(session)
            request = self.registry.daemon_store.active_run_request_for_session_any_node(session_id)
            task_id, task_owner = thread_task_scope(
                session, request, self.registry.task_store, self.registry.daemon_store
            )
            controller = SessionController(self.registry.store, task_store=self.registry.task_store,
                                           task_id=task_id, task_execution_owner=task_owner)
            if request and request["state"].get("_relay_parallel_workflow"):
                session = self.registry.cancel_parallel_workflow(
                    request, session, session.get("deletionRequestedBy") or session["ownerUserId"],
                    "Thread deletion requested.",
                )
            elif request:
                if request.get("status") != "finalizing":
                    cancelled = self.registry.cancel_run_request_before_delivery(request["id"], "Thread deletion requested.")
                    if not cancelled:
                        self.registry.cancel_active_run(request["nodeId"], session_id, "Thread deletion requested.")
                # Persist the human stop decision too; a racing terminal event
                # may complete bookkeeping but must not start another assignment.
                if session.get("status") not in TERMINAL:
                    session = controller.cancel_session(session_id, "Thread deletion requested.")
            if not request:
                for run in self.registry.daemon_store.list_active_runs(session_ids={session_id}):
                    self.registry.cancel_active_run(run["nodeId"], session_id, "Thread deletion requested.")
            session, status = self.settle_for_deletion(
                session, session.get("deletionRequestedBy") or "unknown"
            )
            if not status["canDelete"]:
                return status
            # Clear external bindings first. Repeating this after a crash is safe.
            self.chat_store.clear_conversation_sessions(session_id)
            controller.delete_session(session_id, snapshot=session,
                                      deleted_by=session.get("deletionRequestedBy"))
            return None

    def settle_for_deletion(
        self, session: dict[str, Any], user_id: str
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        """Bring a thread about to be deleted to its true state. Caller holds the locks.

        Returns the settled session and its status; the caller deletes only
        when `canDelete` holds. Never stops live work: a thread whose run is
        still reachable stays blocked.
        """
        session_id = session["id"]
        # Old finalizers preserved an already-terminal session verbatim,
        # including stale running agent projections. Repair those records
        # from retained daemon exit evidence, never from session status.
        if not self.registry.daemon_store.active_run_request_for_session_any_node(session_id):
            running = {run["id"] for run in session.get("agentRuns", []) if run.get("status") == "running"}
            if running:
                for event in self.registry.daemon_store.terminal_events_for_session(session_id):
                    if event.get("runId") not in running:
                        continue
                    outcome = _terminal_event_outcome(event)
                    session = self.registry.store.append_event(session_id, relay_event("agent.completed", session_id, {
                        "runId": event["runId"], "agent": event["agent"], "status": outcome,
                        "exitCode": event.get("exitCode", 130 if outcome == "cancelled" else 1),
                        "agentLog": event.get("agentLog", ""),
                    }))
                    running.remove(event["runId"])
        status = self.status(session)
        if not status["canDelete"] and status["canReportGone"]:
            # The execution is one Relay has already given up on: its
            # computer will never report exit, so without an assertion the
            # deletion pends forever. The person's delete IS that
            # assertion — apply the same transitions the reconcile
            # endpoint records instead of making them find a second button.
            reconciled = self._reconcile_locked(session, user_id)
            # The reconcile appended events; the tombstone and the in-flight
            # guard must see the settled record, not the stale one.
            session = self.registry.store.get_session(session_id)
            status = reconciled if reconciled is not None else self.status(session)
        return session, status

    def tick(self) -> None:
        try:
            self.registry.reap_stale_runs()
        except Exception:  # noqa: BLE001 - recovery loop supervisor: logs and retries next tick
            logger.exception("Execution reconciliation failed; deletion recovery continues")
        limit = 100
        pending = self.registry.store.list_pending_deletion_ids(limit=limit, after=self._deletion_cursor)
        self._deletion_cursor = pending[-1] if len(pending) == limit else None
        for _, session_id in pending:
            try:
                self.finish_delete(session_id)
            except KeyError:
                pass  # Another replica completed deletion.
            except Exception:  # noqa: BLE001 - recovery loop supervisor: logs and retries next tick
                logger.exception("Thread deletion recovery failed", session_id=session_id)

    def start(self) -> None:
        if self._task and not self._task.done():
            return
        self._stop.clear()
        self._task = asyncio.create_task(self._run(), name="relay-execution-recovery")

    async def _run(self) -> None:
        while not self._stop.is_set():
            try:
                await asyncio.to_thread(self.tick)
            except Exception:  # noqa: BLE001 - recovery loop supervisor: logs and retries next tick
                logger.exception("Execution recovery tick failed; retrying")
            try:
                await asyncio.wait_for(self._stop.wait(), self.interval_seconds)
            except TimeoutError:
                pass

    async def stop(self) -> None:
        self._stop.set()
        if self._task:
            await self._task  # Don't abandon a thread still mutating stores.
            self._task = None
