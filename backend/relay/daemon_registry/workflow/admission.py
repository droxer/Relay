"""Atomic admission of the current frozen Workflow attempt."""
from __future__ import annotations

from collections.abc import Callable
from contextlib import ExitStack
from typing import Any

from ...core.daemon_capabilities import DAEMON_CAPABILITY_TASK_VERIFICATION, has_capability
from ...core.daemon_records import ComputerRunCapacityError
from ...core.ids import new_database_id
from ...core.task_attachments import TASK_ATTACHMENTS_STATE_KEY
from ...persistence.engine import store_transaction
from ...persistence.events import relay_event
from ...persistence.resource_lock import resource_transaction
from ...persistence.task.rules import compact_task_writes
from ..dispatch.run_state import _DeliveryRefused
from ..scheduling import node_accepts_run
from ..state import RegistryState
from .command import populate_workflow_command
from .eligibility import assert_workflow_node_compatible, assert_workflow_node_dispatchable, validate_workflow_scope
from .requests import (
    workflow_binding, workflow_gate_lock_key, workflow_node_ids, workflow_request_id, workflow_step_request_id,
)
from .tasks import assert_workflow_task_owner, sync_workflow_task


def _owner_admitted(run: dict[str, Any], attempt: dict[str, Any], owner: str) -> bool:
    """Only pause and guidance on this same attempt may follow its authorization."""
    revision = run["revision"]
    for item in reversed(run.get("recoveryDecisions", [])):
        if (item["kind"] not in ("pause", "guide") or item["assignmentId"] != attempt["assignmentId"]
                or item["expectedRevision"] != revision - 1):
            break
        revision -= 1

    def recorded(decision: dict[str, Any], kind: str, attempt_number: int) -> bool:
        return (decision.get("kind") == kind
                and decision.get("expectedRevision") == revision - 1
                and decision.get("actorUserId") == owner
                and decision.get("workflowRunId") == attempt["workflowRunId"]
                and decision.get("workflowStepId") == attempt["workflowStepId"]
                and decision.get("workflowAttempt") == attempt_number)
    return any(recorded(decision, "approve", attempt["workflowAttempt"])
               and decision.get("assignmentId") == attempt["assignmentId"]
               for decision in run["gateDecisions"]) or any(
        recorded(decision, "answer", attempt["workflowAttempt"] - 1)
        for decision in run.get("recoveryDecisions", []))


class WorkflowAdmissionMixin(RegistryState):
    def admit_workflow_first_step(
        self, session_id: str, *, validate: Callable[[dict[str, Any]], None] | None = None,
    ) -> dict[str, Any]:
        """Admit the current eligible steps from the Workflow Run ledger.

        Owner actions and workflow recovery share this boundary. Publication
        commits with its complete linkage; generic execution stays fenced.
        """
        if getattr(self.store, "engine", None) is not self.daemon_store.engine:
            raise ValueError("workflow_shared_transaction_required")
        with (
            self.dispatch_lock,
            self.dispatch_scope(workflow_node_ids(self.store.get_session_header(session_id))),
            resource_transaction(self.daemon_store.engine, workflow_gate_lock_key(session_id)),
            self.store.mutation_scope(session_id),
            compact_task_writes(),
            ExitStack() as task_scope,
        ):
            session = self.store.get_session_header(session_id)
            if session.get("deletionRequestedAt") or session.get("status") in (
                "completed", "failed", "cancelled",
            ):
                raise ValueError("workflow_session_closed")
            # A thread may hold earlier, settled runs of the same Task; only the
            # newest is the one being admitted.
            runs = session.get("workflowRuns") or []
            if not runs or session.get("activeWorkflowRunId") != runs[-1]["workflowRunId"]:
                raise ValueError("workflow_run_mismatch")
            run = runs[-1]
            index = run["currentIndex"]
            request = self.daemon_store.get_run_request(workflow_request_id(run))
            if not request or request["sessionId"] != session_id or request["assignments"] != run["assignments"]:
                raise ValueError("workflow_request_mismatch")
            if (
                request.get("nodeId") != run["assignments"][index].get("daemonNodeId")
                or request.get("taskGoal") != run.get("taskGoal", session.get("taskGoal"))
            ):
                raise ValueError("workflow_request_mismatch")
            if request.get("taskId") and self.task_store:
                task_scope.enter_context(self.task_store.task_write_scope(request["taskId"]))
            assert_workflow_task_owner(self, request, session)
            if "parallelSteps" in run:
                return self._admit_parallel_workflow(session, request, validate)
            return self._admit_sequential_workflow(session, run, request, validate)

    def _admit_sequential_workflow(
        self, session: dict[str, Any], run: dict[str, Any], request: dict[str, Any],
        validate: Callable[[dict[str, Any]], None] | None,
    ) -> dict[str, Any]:
        session_id = request["sessionId"]
        index = run["currentIndex"]
        binding = workflow_binding(run)
        stored_binding = (request.get("state") or {}).get("_relay_workflow_admission") or {}
        expected = binding if request.get("currentCommandId") else {**binding, "revision": stored_binding.get("revision")}
        if stored_binding != expected or stored_binding.get("revision") not in (run["revision"], run["revision"] - 1):
            raise ValueError("workflow_request_mismatch")
        if request.get("currentCommandId"):
            return session
        if run["status"] != "ready":
            raise ValueError("workflow_gate_closed")
        if request["status"] != "prepared" or request.get("currentIndex") != index:
            raise ValueError("workflow_request_mismatch")
        first = run["assignments"][index]
        if first["awaitApproval"] and not _owner_admitted(run, first, session["ownerUserId"]):
            raise ValueError("workflow_gate_closed")
        node_id = first["daemonNodeId"]
        sandbox = self._workflow_sandbox(session, run, first, validate)
        with self.dispatch_scope([node_id]):
            # Availability may recover after a backend restart. Do not use
            # the legacy failure side effect to classify a workflow wait.
            assert_workflow_node_dispatchable(sandbox, self._liveness(sandbox), first["executorKind"])
            active_runs = self.daemon_store.list_active_runs(node_id)
            if not self._placement_admits_run(
                request, first, sandbox, node_id=node_id, index=index,
                active_runs=active_runs, validate_logical_assignment=False,
            ):
                if not node_accepts_run(
                    sandbox, active_runs=active_runs, session_id=session_id,
                    executor_kind=first["executorKind"],
                ):
                    # Preserve the existing workflow decision response.
                    raise ComputerRunCapacityError("workflow_computer_unavailable")
                raise ValueError("workflow_computer_unavailable")
            request = self.daemon_store.update_run_request(request["id"], {
                "status": "running", "state": {**request["state"],
                    "_relay_workflow_admission": workflow_binding(run)},
            })
            try:
                command = self._prepare_run_start_command(
                    request, first, sandbox, assignments=run["assignments"],
                    index=index, node_id=node_id, run_id=new_database_id(),
                    workflow_project=run.get("projectSnapshot"),
                )
            except _DeliveryRefused as error:
                raise ValueError(error.message) from error
            populate_workflow_command(command, run, session=session, index=index, task_goal=request["taskGoal"])
            delivered = self._dispatch_run_start(request, node_id, command)
            linked = self.daemon_store.get_command(delivered.get("currentCommandId")) if delivered.get("currentCommandId") else None
            if not linked or linked.get("status") == "pending":
                raise ValueError("workflow_publication_failed")
        session = self.store.get_session_header(session_id)
        sync_workflow_task(self, delivered, session)
        return session

    def _workflow_sandbox(
        self, session: dict[str, Any], run: dict[str, Any], step: dict[str, Any],
        validate: Callable[[dict[str, Any]], None] | None,
    ) -> dict[str, Any]:
        validate_workflow_scope(session, run, step, self.project_store, validate)
        if self.logical_assignment_validator is None:
            raise ValueError("workflow_live_validator_required")
        self.logical_assignment_validator(step)
        sandbox = assert_workflow_node_compatible(self._delivery_sandbox(step["daemonNodeId"]), session)
        if any(assignment.get("verificationCheck") for assignment in run["assignments"]) and (
            sandbox.get("sandboxMode") != "boxlite" or not has_capability(sandbox, DAEMON_CAPABILITY_TASK_VERIFICATION)
        ):
            raise ValueError("workflow_verification_computer_required")
        return sandbox

    def _admit_parallel_workflow(
        self, session: dict[str, Any], parent: dict[str, Any],
        validate: Callable[[dict[str, Any]], None] | None,
    ) -> dict[str, Any]:
        sid = session["id"]
        run = session["workflowRuns"][-1]
        for index, step in enumerate(run["assignments"]):
            if run["parallelSteps"][step["workflowStepId"]] != "ready":
                continue
            attempt_id = workflow_step_request_id(step["assignmentId"])
            child = self.daemon_store.get_run_request(attempt_id)
            if child and (child["status"] != "prepared" or child.get("currentCommandId")):
                continue
            try:
                with store_transaction(self.daemon_store.engine) as connection, connection.begin_nested():
                    self._dispatch_parallel_attempt(session, parent, run, index, attempt_id, child, validate)
            except ComputerRunCapacityError:
                continue
            except ValueError as error:
                if str(error) == "workflow_computer_unavailable":
                    continue
                binding = workflow_binding(run, index)
                binding.pop("revision")
                session = self.store.append_event(sid, relay_event("workflow.admission_blocked", sid, {
                    **binding, "expectedRevision": run["revision"], "reason": str(error),
                }), hydrate_events=False)
                run = session["workflowRuns"][-1]
        session = self.store.get_session_header(sid)
        sync_workflow_task(self, parent, session)
        return session

    def _dispatch_parallel_attempt(
        self, session: dict[str, Any], parent: dict[str, Any], run: dict[str, Any],
        index: int, attempt_id: str, child: dict[str, Any] | None,
        validate: Callable[[dict[str, Any]], None] | None,
    ) -> None:
        step = run["assignments"][index]
        node_id = step["daemonNodeId"]
        sandbox = self._workflow_sandbox(session, run, step, validate)
        if sandbox.get("sandboxMode") != "boxlite" or not has_capability(sandbox, "parallel-workflow"):
            raise ValueError("workflow_parallel_computer_required")
        assert_workflow_node_dispatchable(sandbox, self._liveness(sandbox), step["executorKind"])
        if not node_accepts_run(sandbox, active_runs=self.daemon_store.list_active_runs(node_id),
                                executor_kind=step["executorKind"]):
            raise ComputerRunCapacityError("workflow_computer_unavailable")
        binding = workflow_binding(run, index)
        first_delivery = child is None
        if child is None:
            child = self.daemon_store.create_run_request({
                "id": attempt_id, "parentRequestId": parent["id"], "sessionId": session["id"], "nodeId": node_id,
                "taskGoal": parent["taskGoal"], "assignments": [step], "status": "running",
                "state": {"_relay_workflow_admission": binding, **{
                    key: value for key, value in parent["state"].items() if key == TASK_ATTACHMENTS_STATE_KEY
                }},
            })
        else:
            child = self.daemon_store.update_run_request(attempt_id, {
                "status": "running", "state": {**child["state"], "_relay_workflow_admission": binding},
            })
        try:
            command = self._prepare_run_start_command(
                {**child, **({"taskId": parent["taskId"]} if parent.get("taskId") else {})},
                step, sandbox, assignments=[step], index=0, node_id=node_id,
                run_id=attempt_id if first_delivery else new_database_id(),
                workflow_project=run.get("projectSnapshot"),
            )
        except _DeliveryRefused as error:
            raise ValueError(error.message) from error
        populate_workflow_command(command, run, session=session, index=index, task_goal=parent["taskGoal"])
        delivered = self._dispatch_run_start(child, node_id, command)
        linked = self.daemon_store.get_command(delivered["currentCommandId"]) if delivered.get("currentCommandId") else None
        if not linked or linked["status"] != "queued":
            raise ComputerRunCapacityError("workflow_computer_unavailable")

        if first_delivery:
            binding.pop("revision")
            self.store.append_event(session["id"], relay_event("workflow.step_delivery", session["id"], {
                **binding, "expectedRevision": run["revision"], "delivery": "queued",
            }), hydrate_events=False)
