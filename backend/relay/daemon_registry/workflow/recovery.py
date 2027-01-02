"""Owner retry/cancel adapters; an active reservation is never retry authority."""
from __future__ import annotations

from typing import Any

from ...collaboration.conversation.turns import stopped_chat
from ...sessions.controller import SessionController
from ..dispatch.consultation import WAVE, partial_group
from ...collaboration.workflow.events import current_workflow_run
from ...persistence.events import relay_event
from ...persistence.resource_lock import resource_transaction
from ..state import RegistryState
from .requests import workflow_binding, workflow_gate_lock_key, workflow_node_ids, workflow_request_id, workflow_request_state
from .tasks import assert_workflow_task_owner, sync_workflow_task


class WorkflowRecoveryMixin(RegistryState):
    def decide_workflow_recovery(self, sid: str, decision: dict[str, Any]) -> dict[str, Any]:
        with self.dispatch_lock, self.dispatch_scope(workflow_node_ids(self.store.get_session_header(sid))), resource_transaction(
            self.daemon_store.engine, workflow_gate_lock_key(sid),
        ), self.store.mutation_scope(sid):
            session = self.store.get_session_header(sid)
            if not session.get("workflowRuns"):
                raise ValueError("workflow_run_missing")
            run = current_workflow_run(session)
            request = self.daemon_store.get_run_request(workflow_request_id(run))
            if not request or request["sessionId"] != sid or request["assignments"] != run["assignments"]:
                raise ValueError("workflow_request_mismatch")
            if decision["kind"] in ("pause", "guide"):
                assert_workflow_task_owner(self, request, session)
                session = self.store.append_event(sid, relay_event("workflow.recovery_decided", sid, decision), hydrate_events=False)
                # Preserve the active cursor, lease, execution signal and any terminal claim.
                self.daemon_store.refresh_workflow_binding(request["id"], workflow_binding(current_workflow_run(session)))
                return session
            if "parallelSteps" in run:
                return self._decide_parallel_recovery(session, request, decision)
            if decision["kind"] != "cancel":
                assert_workflow_task_owner(self, request, session)
                # Prepared means either never delivered, or the terminal/reconcile
                # adapter atomically settled the command and cleared the cursor.
                if request["status"] != "prepared" or request.get("currentCommandId") or any(
                    item.get("status") == "running" for item in session.get("agentRuns", [])
                ) or self.daemon_store.list_active_runs(session_ids={sid}):
                    raise ValueError("workflow_exit_evidence_required")
                session = self.store.append_event(sid, relay_event("workflow.recovery_decided", sid, decision), hydrate_events=False)
                run = current_workflow_run(session)
                self.daemon_store.update_run_request(request["id"], {
                    "assignments": run["assignments"], "currentIndex": run["currentIndex"],
                    "state": workflow_request_state(run, request),
                })
                if run["status"] == "ready" and decision["kind"] != "rework":
                    return self.admit_workflow_first_step(sid)
                sync_workflow_task(self, request, session)
                if run["status"] == "ready":
                    # As on an automatic loop, preserve the handoff if admission
                    # fails. The owner can then retry the affected step.
                    self._resume_workflow_admission(sid)
                    return self.store.get_session_header(sid)
                return session
            session = self.store.append_event(sid, relay_event("workflow.recovery_decided", sid, decision), hydrate_events=False)
            reason = "Workflow cancelled by owner."
            if not self.cancel_run_request_before_delivery(request["id"], reason):
                self.cancel_active_run(request["nodeId"], sid, reason, actor_user_id=decision["actorUserId"])
            session = self.store.append_event(sid, relay_event("session.status", sid, {
                "status": "cancelled", "phase": "cancelled", "actorUserId": decision["actorUserId"],
            }), hydrate_events=False)
            sync_workflow_task(self, request, session)
            return session

    def _decide_parallel_recovery(
        self, session: dict[str, Any], parent: dict[str, Any], decision: dict[str, Any],
    ) -> dict[str, Any]:
        sid = session["id"]
        if decision["kind"] != "cancel":
            assert_workflow_task_owner(self, parent, session)
            if any(child["assignments"][0]["assignmentId"] == decision["assignmentId"]
                   for child in self.daemon_store.list_active_run_requests(session_ids={sid})
                   if child.get("parentRequestId") == parent["id"]):
                raise ValueError("workflow_exit_evidence_required")
        session = self.store.append_event(sid, relay_event("workflow.recovery_decided", sid, decision), hydrate_events=False)
        run = current_workflow_run(session)
        parent = self.daemon_store.update_run_request(parent["id"], {
            "assignments": run["assignments"], "currentIndex": run["currentIndex"],
            "state": workflow_request_state(run, parent),
        })
        if decision["kind"] != "cancel":
            return self.admit_workflow_first_step(sid)
        return self.cancel_parallel_workflow(parent, session, decision["actorUserId"], "Workflow cancelled by owner.")

    def cancel_parallel_workflow(
        self, parent: dict[str, Any], session: dict[str, Any], actor: str, reason: str,
    ) -> dict[str, Any]:
        sid = session["id"]
        with self.dispatch_lock, self.dispatch_scope([parent["nodeId"]]), resource_transaction(
            self.daemon_store.engine, workflow_gate_lock_key(sid),
        ), self.store.mutation_scope(sid):
            current = self.daemon_store.get_run_request(parent["id"])
            session = self.store.get_session_header(sid)
            if not current or current["status"] != "prepared":
                return session
            return self._cancel_parallel_workflow_locked(current, session, actor, reason)

    def _cancel_parallel_workflow_locked(
        self, parent: dict[str, Any], session: dict[str, Any], actor: str, reason: str,
    ) -> dict[str, Any]:
        sid = session["id"]
        if isinstance(parent["state"].get(WAVE), dict) and session["status"] == "running":
            session = SessionController(self.store).cancel_session(
                sid, reason, actor_user_id=actor, hydrate=False, discussion_end=stopped_chat(partial_group(self, parent)),
            )
        elif session["status"] not in ("completed", "cancelled", "failed"):
            session = self.store.append_event(sid, relay_event("session.status", sid, {
                "status": "cancelled", "phase": "cancelled", "actorUserId": actor,
            }), hydrate_events=False)
        for child in self.daemon_store.list_active_run_requests(session_ids={sid}):
            if child.get("parentRequestId") != parent["id"]:
                continue
            if not self.cancel_run_request_before_delivery(child["id"], reason):
                self.cancel_active_run(child["nodeId"], sid, reason, actor_user_id=actor,
                                       expected_run_request_id=child["id"])
        if parent["state"].get("_relay_parallel_workflow"):
            sync_workflow_task(self, parent, session)
        self._settle_parallel_workflow_parent(parent, session["status"])
        return session
