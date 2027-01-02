"""Workflow terminal projection: durable evidence, no legacy repair policy."""
from __future__ import annotations

from contextlib import ExitStack
from typing import Any

from ...collaboration.workflow.events import current_workflow_run
from ...collaboration.workflow.parallel import parallel_attempt_index
from ...persistence.engine import store_transaction
from ...persistence.events import relay_event
from ...persistence.resource_lock import resource_transaction
from ..records import TERMINAL_CLAIM_ID_STATE_KEY, capacity_refused_start
from ..runs.run_cursor import CLEARED_RUN_CURSOR
from ..state import RegistryState
from .requests import (
    workflow_binding, workflow_execution_key, workflow_gate_lock_key, workflow_node_ids, workflow_request_id,
    workflow_request_state,
)
from .tasks import sync_workflow_task


def _observed_exit(event: dict[str, Any]) -> bool:
    return (
        event["type"] in ("run.completed", "run.failed")
        and not (event.get("_deliveryLost") or event.get("_requireUndelivered") or event.get("runtimeInputUnconfirmed"))
        and not str(event.get("error", "")).startswith("Daemon lost agent output:")
    )


def _terminal_fields(run: dict[str, Any], event: dict[str, Any]) -> dict[str, Any]:
    return {
        "expectedRevision": run["revision"], "terminalEvent": event,
        "reportDiagnostics": True, "optionalReport": True,
    }


def _completion(run: dict[str, Any]) -> dict[str, str]:
    if run.get("needsHumanReview"):
        return {"outcome": "AI acceptance requires human review.", "workOutcome": "needs_review"}
    succeeded = [item for item in run["attemptResults"] if item["status"] == "succeeded"]
    supported = bool(succeeded) and all(item.get("evidence") for item in succeeded)
    return {
        "outcome": "Workflow completed with all required recorded outputs.",
        "workOutcome": "reported_done" if supported else "unverified",
    }


class WorkflowProgressionMixin(RegistryState):
    def _finalize_workflow_step(self, request: dict[str, Any], event: dict[str, Any], claim: str) -> None:
        sid = request["sessionId"]
        with self.dispatch_scope(workflow_node_ids(self.store.get_session_header(sid))), resource_transaction(self.daemon_store.engine, workflow_gate_lock_key(sid)), self.store.mutation_scope(sid):
            request = self.daemon_store.update_run_request_if_claimed(
                request["id"], TERMINAL_CLAIM_ID_STATE_KEY, claim, {},
            )
            if not request:
                return
            session = self.store.get_session_header(sid)
            if session.get("status") in ("cancelled", "failed", "completed") or session.get("deletionRequestedAt"):
                # The caller's terminal-session branch owns these cases.
                raise ValueError("workflow_session_closed")
            run = current_workflow_run(session)
            if request.get("parentRequestId"):
                self._finish_parallel_attempt(request, event, claim, session, run)
                return
            if request["assignments"] != run["assignments"] or request["currentIndex"] != run["currentIndex"] or (
                request["currentRunId"] != event["runId"] or request["currentCommandId"] != event["commandId"]
                or request["state"].get("_relay_workflow_admission") != workflow_binding(run)
            ):
                raise ValueError("workflow_request_mismatch")
            if request["state"].get("_relay_stop_command_id"):
                event = {**event, "type": "run.cancelled"}
            if capacity_refused_start(event):
                self._defer_workflow_delivery(request, event, claim, run)
                return
            # A preflight/runtime failure can report exit before run.executing.
            # Matched terminal evidence still needs a recorded attempt to close.
            if not any(item["id"] == event["runId"] for item in session.get("agentRuns", [])):
                command = self.daemon_store.get_command(event["commandId"])
                if not command:
                    raise ValueError("workflow_command_missing")
                self._ensure_agent_started_for_command(request, {**command["command"], "_nodeId": request["nodeId"]})
            self._close_terminal_session_agent(event)
            payload = {**workflow_binding(run), **_terminal_fields(run, event)}
            payload.pop("revision")
            if request["state"].get(workflow_execution_key(event["commandId"])) and _observed_exit(event):
                payload["observedExit"] = True
            session = self.store.append_event(sid, relay_event("workflow.step_finished", sid, payload), hydrate_events=False)
            run = current_workflow_run(session)
            owner_stopped = request["state"].get("_relay_stop_actor_user_id") == session.get("ownerUserId")
            status = "cancelled" if owner_stopped else "completed" if run["status"] == "completed" else "prepared"
            if owner_stopped:
                session = self.store.append_event(sid, relay_event("session.status", sid, {
                    "status": "cancelled", "phase": "cancelled", "actorUserId": session["ownerUserId"],
                }), hydrate_events=False)
                run = current_workflow_run(session)
            self.daemon_store.update_run_request_if_claimed(
                request["id"], TERMINAL_CLAIM_ID_STATE_KEY, claim,
                {"status": status, "currentIndex": run["currentIndex"], **CLEARED_RUN_CURSOR,
                 **({"assignments": run["assignments"]} if request["assignments"] != run["assignments"] else {}),
                 "state": workflow_request_state(run, request)},
            )
            if status == "completed":
                session = self.store.append_event(sid, relay_event("session.completed", sid, _completion(run)), hydrate_events=False)
            sync_workflow_task(self, request, session)
            self.daemon_store.mark_cancel_commands_completed(request["nodeId"], event["commandId"])
        if run["status"] == "ready":
            self._resume_workflow_admission(sid)

    def _finish_parallel_attempt(
        self, request: dict[str, Any], event: dict[str, Any], claim: str,
        session: dict[str, Any], run: dict[str, Any],
    ) -> None:
        sid = session["id"]
        parent = self.daemon_store.get_run_request(request["parentRequestId"])
        if not parent or parent["id"] != workflow_request_id(run) or parent["status"] != "prepared":
            raise ValueError("workflow_request_mismatch")
        binding = dict(request["state"]["_relay_workflow_admission"])
        if binding.get("workflowRunId") != run["workflowRunId"] or (
            request["currentRunId"] != event["runId"] or request["currentCommandId"] != event["commandId"]
        ):
            raise ValueError("workflow_request_mismatch")
        parallel_attempt_index(run, binding)
        binding.pop("revision")
        if request["state"].get("_relay_stop_command_id"):
            event = {**event, "type": "run.cancelled"}
        if capacity_refused_start(event):
            self._defer_workflow_delivery(request, event, claim, run)
            return
        if not any(item["id"] == event["runId"] for item in session.get("agentRuns", [])):
            command = self.daemon_store.get_command(event["commandId"])
            if not command:
                raise ValueError("workflow_command_missing")
            self._ensure_agent_started_for_command(request, {**command["command"], "_nodeId": request["nodeId"]})
        self._close_terminal_session_agent(event)
        session = self.store.append_event(sid, relay_event("workflow.step_finished", sid, {
            **binding, **_terminal_fields(run, event),
            # A preflight rejection also emits run.failed. Only run.executing
            # advances this assignment's delivery from queued to running.
            "observedExit": (
                run.get("parallelDelivery", {}).get(binding["assignmentId"]) == "running"
                and _observed_exit(event)
            ),
        }), hydrate_events=False)
        self.daemon_store.update_run_request_if_claimed(
            request["id"], TERMINAL_CLAIM_ID_STATE_KEY, claim, {"status": "completed", **CLEARED_RUN_CURSOR},
        )
        run = current_workflow_run(session)
        parent = self.daemon_store.update_run_request(parent["id"], {
            "status": "completed" if run["status"] == "completed" else "prepared",
            "currentIndex": run["currentIndex"], "state": workflow_request_state(run, parent),
            **({"assignments": run["assignments"]} if parent["assignments"] != run["assignments"] else {}),
        })
        if run["status"] == "completed":
            session = self.store.append_event(sid, relay_event("session.completed", sid, _completion(run)), hydrate_events=False)
        sync_workflow_task(self, parent, session)
        self.daemon_store.mark_cancel_commands_completed(request["nodeId"], event["commandId"])
        if run["status"] != "completed":
            self._resume_workflow_admission(sid)

    def _defer_workflow_delivery(
        self, request: dict[str, Any], event: dict[str, Any], claim: str, run: dict[str, Any],
    ) -> None:
        """Release a refused delivery and leave the approved attempt ready."""
        self._rewind_refused_start(event)
        state = workflow_request_state(run, request)
        state["_relay_workflow_admission"] = request["state"]["_relay_workflow_admission"]
        self.daemon_store.update_run_request_if_claimed(
            request["id"], TERMINAL_CLAIM_ID_STATE_KEY, claim,
            {"status": "prepared", "state": state, **CLEARED_RUN_CURSOR},
        )

    def _settle_parallel_workflow_parent(self, parent: dict[str, Any], status: str) -> None:
        if any(item.get("parentRequestId") == parent["id"] for item in
               self.daemon_store.list_active_run_requests(session_ids={parent["sessionId"]})):
            return
        self.daemon_store.update_run_request_if_status(parent["id"], "prepared", {"status": status})

    def _resume_workflow_admission(self, sid: str, *, recovery_request_id: str | None = None) -> None:
        """Resume only ledger-authorized work, never repair a failed attempt."""
        try:
            # Report ingestion may already own a transaction. A savepoint is
            # required before catching admission errors, or a partial stage/link
            # could commit with the preceding result after publication failed.
            with self.dispatch_lock, self.dispatch_scope(workflow_node_ids(self.store.get_session_header(sid))), store_transaction(self.daemon_store.engine) as connection, connection.begin_nested():
                self.admit_workflow_first_step(sid)
        except ValueError as error:
            if str(error) == "workflow_computer_unavailable":
                return  # Capacity/liveness wait; no attempt has executed or failed.
            # Failed admission rolled back command publication. Persist the
            # blocker separately: recovery must not silently repair an attempt.
            with resource_transaction(self.daemon_store.engine, workflow_gate_lock_key(sid)), ExitStack() as scopes:
                try:
                    scopes.enter_context(self.store.mutation_scope(sid))
                except KeyError:
                    if recovery_request_id is None:
                        raise
                    self._settle_prepared_request_for_missing_session(recovery_request_id)
                    return
                session = self.store.get_session_header(sid)
                run = current_workflow_run(session)
                request = self.daemon_store.get_run_request(workflow_request_id(run))
                if run["status"] != "ready" or session["status"] in ("completed", "failed", "cancelled") or not request or request.get("currentCommandId"):
                    return
                binding = workflow_binding(run)
                session = self.store.append_event(sid, relay_event("workflow.admission_blocked", sid, {
                    **{key: value for key, value in binding.items() if key != "revision"},
                    "expectedRevision": run["revision"], "reason": str(error),
                }), hydrate_events=False)
                self.daemon_store.update_run_request(request["id"], {
                    "state": workflow_request_state(current_workflow_run(session), request),
                })
                sync_workflow_task(self, request, session)
