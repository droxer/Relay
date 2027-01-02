"""Delivering a round's current assignment to its node as a ``run.start`` command.

A mixin of ``DaemonNodeRegistry``: it shares the registry's state and locks
(declared on ``RegistryState``) and is not used on its own.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any

from loguru import logger

from ...collaboration.models import (
    COLLABORATION_MANIFEST_STATE_KEY,
    RUNTIME_FAILURE_HANDOFF,
    project_id_for_task_handoff,
)
from ...core.ids import new_database_id, new_relay_id, now_iso
from ...core.models import AGENT_NAMES
from ...collaboration.conversation.bot_routing import bot_consultation, bot_delegate_turn, is_bot_turn, task_advice
from ...core.project_roles import private_bot, project_bot_id, project_member_ids
from ...core.runtime_status import executor_not_ready_message
from ...core.task_verification import CHECK_FIELD, CHECK_STATE_KEY
from ...core.workspace_scheduling import session_workspace_key, workspace_is_contended
from ...persistence.engine import store_transaction
from ...sessions.controller import SessionController
from ...tasks.execution import request_execution_owner
from .. import config
from ..records import (
    ARTIFACT_SNAPSHOT_STATE_KEY,
)
from ..scheduling import (
    effective_role_for_assignment,
    node_accepts_run,
)
from ..state import RegistryState
from ..workflow.guard import assert_workflow_runtime_supported
from .discussion import skip_unavailable_speaker
from .run_start import (
    _agent_started_payload,
)
from .run_state import (
    _DeliveryRefused,
)


# Allow one default five-minute registration refresh plus probe and delivery time.
_RETURN_HEALTH_GRACE = timedelta(minutes=6)


class AssignmentDeliveryMixin(RegistryState):
    def _enqueue_current_assignment(
        self,
        run_request: dict[str, Any],
        *,
        active_runs: list[dict[str, Any]] | None = None,
        validate_logical_assignment: bool = True,
    ) -> dict[str, Any]:
        assert_workflow_runtime_supported(run_request)
        session = self.store.get_session_workspace(run_request["sessionId"])
        if session.get("deletionRequestedAt"):
            self.cancel_run_request_before_delivery(run_request["id"], "Thread deletion requested.")
            return self.daemon_store.get_run_request(run_request["id"]) or run_request
        stale = self._reject_stale_task_owner(run_request)
        if stale is not None:
            return stale
        assignments = run_request["assignments"]
        index = run_request.get("currentIndex", 0)
        if index >= len(assignments):
            self._complete_run_request(run_request, "Assignments completed.")
            return run_request
        assignment = assignments[index]
        node_id = assignment.get("daemonNodeId") or run_request["nodeId"]
        if node_id != run_request["nodeId"]:
            run_request = self.daemon_store.update_run_request(
                run_request["id"], {"nodeId": node_id}
            )
        run_id = new_database_id()
        sandbox = self._delivery_sandbox(node_id)
        if not sandbox:
            self._fail_run_request(
                run_request,
                f"Sandbox {run_request['nodeId']} was removed before the run could start.",
            )
            return run_request
        if not self._placement_admits_run(
            run_request,
            assignment,
            sandbox,
            node_id=node_id,
            index=index,
            active_runs=active_runs,
            validate_logical_assignment=validate_logical_assignment,
        ):
            return run_request
        try:
            command = self._prepare_run_start_command(
                run_request,
                assignment,
                sandbox,
                assignments=assignments,
                index=index,
                node_id=node_id,
                run_id=run_id,
            )
        except _DeliveryRefused as refusal:
            self._fail_run_request(run_request, refusal.message)
            return run_request
        return self._dispatch_run_start(run_request, node_id, command)

    def _reject_stale_task_owner(self, run_request: dict[str, Any]) -> dict[str, Any] | None:
        """Reject a request whose task now belongs to another execution; None to proceed."""
        task_id = run_request.get("taskId")
        if not (task_id and self.task_store):
            return None
        task_owner = self.task_store.get_task_record(task_id).get("executionOwner")
        if not task_owner or task_owner == request_execution_owner(run_request):
            return None
        # Do not fail the session: it may already belong to a newer
        # round. Reject only this stale execution request.
        rejected = self.daemon_store.update_run_request_if_status(
            run_request["id"],
            run_request["status"],
            {
                "status": "failed",
                "error": "task_ownership_changed: task execution owner changed",
            },
        )
        if rejected:
            self._close_superseded_thread(run_request["sessionId"])
        return rejected or run_request

    def _delivery_sandbox(self, node_id: str) -> dict[str, Any] | None:
        # This can run on a replica that never saw the node's heartbeats (the
        # reaper runs everywhere), so read durable liveness before judging it.
        self._hydrate_node(node_id)
        sandbox = self.sandboxes.get(node_id)
        if sandbox and not self._liveness(sandbox)["online"]:
            self._refresh_persisted_liveness(node_id)
            sandbox = self.sandboxes.get(node_id)
        return sandbox

    def _placement_admits_run(
        self,
        run_request: dict[str, Any],
        assignment: dict[str, Any],
        sandbox: dict[str, Any],
        *,
        node_id: str,
        index: int,
        active_runs: list[dict[str, Any]] | None,
        validate_logical_assignment: bool,
    ) -> bool:
        """Whether delivery may proceed; fails an ineligible placement or notes a capacity wait."""
        try:
            if (
                validate_logical_assignment
                and self.logical_assignment_validator
                and assignment.get("agentId")
            ):
                self.logical_assignment_validator({**assignment, "_sessionId": run_request["sessionId"]})
            liveness = self._liveness(sandbox)
            if not liveness["online"]:
                raise ValueError("Runtime node heartbeat is not live.")
            if not liveness["dispatchable"]:
                raise ValueError("Runtime node is online but not taking commands.")
            if assignment["executorKind"] in set(sandbox.get("disabledAgents") or []):
                raise ValueError(
                    f"Executor {assignment['executorKind']} is disabled on this runtime node."
                )
            executor_status = (sandbox.get("agents") or {}).get(assignment["executorKind"])
            if assignment["executorKind"] not in AGENT_NAMES or executor_status != "ready":
                if self._await_return_runtime(run_request, assignment, sandbox, executor_status):
                    return False
                raise ValueError(
                    executor_not_ready_message(
                        assignment["executorKind"], executor_status, prefix="Executor "
                    )
                )
            node_runs = (
                active_runs
                if active_runs is not None
                else self.daemon_store.list_active_runs(node_id)
            )
            if self._workspace_contended(run_request, node_id, node_runs):
                # The run would only wait on the daemon's workspace gate while
                # holding a slot an independent workspace could use. Leave it
                # undelivered and unreserved; recovery retries it in order.
                self._note_capacity_wait(run_request, index, node_runs, reason="workspace-busy")
                return False
            if not node_accepts_run(
                sandbox, active_runs=node_runs,
                session_id=None if run_request.get("parentRequestId") else run_request["sessionId"],
                executor_kind=assignment["executorKind"]
            ):
                # Preserve the admitted request and assignment index. Recovery
                # retries this undelivered assignment when a slot is available.
                self._note_capacity_wait(run_request, index, node_runs)
                return False
        except (KeyError, ValueError) as error:
            if skip_unavailable_speaker(self, run_request):
                return False
            self._fail_run_request(
                run_request, f"Agent placement is no longer eligible: {error}"
            )
            return False
        return True

    def _await_return_runtime(
        self, request: dict[str, Any], assignment: dict[str, Any], sandbox: dict[str, Any],
        status: str | None,
    ) -> bool:
        """Keep the delegate's result while its requester recovers, without starting a command."""
        identity = assignment.get("delegationReturnId")
        if not identity or status not in ("failed", "unresponsive"):
            return False
        kind = assignment["executorKind"]
        reason = ((sandbox.get("agentDetails") or {}).get(kind) or {}).get("failureReason")
        if reason not in (None, "network_error", "provider_unavailable", "rate_limited"):
            return False

        # The reaper revisits unlinked requests. Mark the first observation
        # atomically so concurrent recovery passes cannot reset the clock or
        # overwrite other request state. This marker is not carried into a run.
        key = f"_relay_return_health_wait_at_{identity}"
        started = request["state"].get(key)
        if started:
            return datetime.now(UTC) - datetime.fromisoformat(started) < _RETURN_HEALTH_GRACE
        if self.daemon_store.mark_run_request_state(request["id"], key):
            logger.info(
                "Delegation return waiting for runtime health",
                session_id=request["sessionId"], run_request_id=request["id"], executor_kind=kind,
            )
        return True

    def _workspace_contended(
        self,
        run_request: dict[str, Any],
        node_id: str,
        node_runs: list[dict[str, Any]],
    ) -> bool:
        """Whether another thread holds, is receiving, or is queued ahead for
        this run's workspace on the node."""
        session = self.store.get_session_workspace(run_request["sessionId"])
        if session.get("workspaceLayout") == "project":
            return False
        keys: dict[str, str] = {}

        def key_of_session(session_id: str) -> str | None:
            if session_id not in keys:
                try:
                    keys[session_id] = session_workspace_key(
                        self.store.get_session_workspace(session_id)
                    )
                except KeyError:
                    return None
            return keys[session_id]

        return workspace_is_contended(
            key=session_workspace_key(session),
            session_id=run_request["sessionId"],
            request_id=run_request["id"],
            created_order=(run_request.get("createdAt") or "", run_request["id"]),
            active_runs=node_runs,
            node_requests=self.daemon_store.list_workspace_run_requests(node_id),
            key_of_session=key_of_session,
            preferred_session_id=self.daemon_store.preferred_workspace_session(node_id, session),
        )

    def _dispatch_run_start(
        self, run_request: dict[str, Any], node_id: str, command: dict[str, Any]
    ) -> dict[str, Any]:
        """Claim, stage, link, and publish the command; return the latest request."""
        dispatch_claim_id = new_relay_id("claim")
        plan = run_request["state"].get(COLLABORATION_MANIFEST_STATE_KEY) or {}
        coordinated = (plan.get("deliberation") or {}).get("coordinatorAgentId")
        claimed_request = self.daemon_store.claim_run_request_dispatch(
            run_request["id"],
            dispatch_claim_id,
            config.DISPATCH_CLAIM_LEASE_SECONDS,
            **({"observed_turn": run_request} if coordinated or plan.get("goalMode") else {}),
        )
        if not claimed_request:
            return self.daemon_store.get_run_request(run_request["id"]) or run_request
        run_request = claimed_request
        command = {**command, "_dispatchClaimId": dispatch_claim_id}
        staged = self.daemon_store.stage_command(
            node_id,
            command,
            request_id=run_request["id"],
            claim_id=dispatch_claim_id,
        )
        if not staged:
            return self.daemon_store.get_run_request(run_request["id"]) or run_request
        if not (
            run_request.get("taskId") and command.get("reportExecutionStarted")
        ):
            self._ensure_agent_started_for_command(run_request, command)
        updated = self.daemon_store.update_run_request_if_claimed(
            run_request["id"],
            "_relay_dispatch_claim_id",
            dispatch_claim_id,
            self._run_request_command_link(command),
        )
        if not updated:
            return self.daemon_store.get_run_request(run_request["id"]) or run_request
        # A staged command is not claimable. Publish it only after its durable
        # run-request link exists; reaping can safely publish after a crash.
        published = self._publish_run_start(updated, command)
        if not published:
            return self.daemon_store.get_run_request(updated["id"]) or updated
        self._record_queued_delivery(command)
        return updated

    def _publish_run_start(
        self, request: dict[str, Any], command: dict[str, Any]
    ) -> dict[str, Any] | None:
        command_id = command["id"]
        assignment = request["assignments"][request.get("currentIndex", 0)]
        requester_id = assignment.get("delegatedByAgentId")
        agent_id = command.get("logicalAgentId")
        manifest = (request.get("state") or {}).get(COLLABORATION_MANIFEST_STATE_KEY) or {}
        context = manifest.get("handoffContext") or {}
        runtime_handoff = manifest.get("source") == RUNTIME_FAILURE_HANDOFF
        if runtime_handoff:
            requester_id = context["sourceAgentId"]
        snapshot = assignment.get("projectSnapshot") or {}
        if requester_id and not snapshot:
            snapshot = manifest.get("projectSnapshot") or {}
        task_id = request.get("taskId")
        task_handoff = (
            project_id_for_task_handoff(manifest, task_id)
            if context and context.get("assignmentId") == assignment.get("assignmentId") else None
        )
        project_id = task_handoff or (
            snapshot.get("projectId") if requester_id or snapshot.get("workflowKind") == "predefined"
            or (task_id and not manifest.get("projectSetup")) else None
        )
        coordinator = (manifest.get("deliberation") or {}).get("coordinatorAgentId")
        if manifest.get("goalMode"):
            project_id = (manifest.get("projectSnapshot") or {}).get("projectId") or project_id
        if coordinator:
            project_id = manifest["projectSnapshot"]["projectId"]
        # Pre-upgrade room plans could schedule workers after the bot even
        # without a delegation receipt. Refuse their pending execution turns.
        mixed_work = (not task_id and manifest.get("purpose") == "accomplish"
                      and manifest.get("projectManager") and not is_bot_turn(assignment, manifest)
                      and assignment.get("mode", "action") == "action")
        if not (project_id or requester_id or mixed_work):
            return self.daemon_store.publish_command(command_id, request_id=request["id"])

        # Publication and staged-command recovery share this check. Keep the
        # rows that govern permission locked until the command is claimable.
        # Refusing a staged turn can immediately admit the next speaker.
        # Recovery enters without the global lock and admission may refresh liveness.
        with self.dispatch_lock, self.dispatch_scope([request["nodeId"]]), store_transaction(self.daemon_store.engine):
            consultation = (not runtime_handoff and bot_consultation(assignment, manifest)
                            and (command.get("state") or {}).get("automation_report") is True)
            bot_delegate = bool(project_id and not task_id and bot_delegate_turn(assignment, manifest))
            refusal = self._publication_refusal(
                project_id, agent_id, requester_id, task_id=task_id, coordinator=coordinator,
                consultation=consultation, bot_delegate=bot_delegate,
                advising=bool(project_id and consultation and task_id and task_advice(assignment, manifest)
                              and manifest["workScope"].get("taskId") == task_id),
                invited_guest=bool(coordinator and agent_id not in project_member_ids(manifest["projectSnapshot"])),
            )
            pinned_bot = requester_id and is_bot_turn(assignment, manifest, requester_id=requester_id)
            if not refusal and not bot_delegate and (mixed_work or (pinned_bot and not consultation)):
                refusal = "project_bot_task_required"
            if not (task_handoff or runtime_handoff):
                if refusal:
                    staged = self.daemon_store.get_command(command_id)
                    if staged and staged["status"] == "pending":
                        self._fail_run_request(request, refusal)
                    return None
                return self.daemon_store.publish_command(command_id, request_id=request["id"])
            session_id = request["sessionId"]
            with self.store.mutation_scope(session_id):
                if refusal is None and isinstance(agent_id, str):
                    published = self.daemon_store.publish_command(command_id, request_id=request["id"])
                    if published and published["status"] == "queued":
                        session = self.store.get_session_header(session_id)
                        actor = next((d.get("actorUserId") for d in session.get("decisions", [])
                                      if d.get("id") == context.get("decisionId")), None)
                        SessionController(self.store).record_participants_joined(session_id, [agent_id], actor, hydrate=False)
                    return published
                staged = self.daemon_store.get_command(command_id)
                if refusal and staged and staged["status"] == "pending":
                    cancelled = self.cancel_run_request_before_delivery(request["id"], refusal)
                    if cancelled:
                        SessionController(
                            self.store, task_store=self.task_store, task_id=task_id,
                            task_execution_owner=request_execution_owner(cancelled),
                        ).fail_session(session_id, refusal)
                return None

    def _publication_refusal(
        self, project_id: str | None, agent_id: str | None, requester_id: str | None, *, task_id: str | None,
        coordinator: str | None = None, invited_guest: bool = False, consultation: bool = False,
        advising: bool = False, bot_delegate: bool = False,
    ) -> str | None:
        project = None
        if project_id:
            project = self.project_store.get_project(project_id, for_update=True) if self.project_store else None
            if not project or project.get("archivedAt") or not project.get("enabled", True):
                return "project_unavailable"
            if coordinator and project_bot_id(project) != coordinator:
                return "project_bot_changed"
            if bot_delegate and requester_id != project_bot_id(project):
                return "project_bot_changed"
            if requester_id and requester_id == project.get("botAgentId") and not (consultation or bot_delegate):
                return "project_bot_task_required"
            if advising and (not private_bot(project, agent_id) or project.get("taskRecoveryMode") == "notify"):
                return "project_bot_changed"
            if task_id and agent_id == project.get("botAgentId") and not advising:
                return "project_bot_cannot_take_tasks"
            members = project_member_ids(project)
            if (agent_id not in members and not invited_guest) or (requester_id and requester_id not in members):
                return "project_agent_not_member"
        if requester_id:
            if not self.delegation_publication_validator or not agent_id:
                return "Delegation requires logical agent validation."
            try:
                bot = private_bot(project, agent_id if advising else requester_id) if consultation or bot_delegate else None
                self.delegation_publication_validator(requester_id, agent_id, bot)
            except ValueError as error:
                return str(error)
        return None

    def _ensure_agent_started_for_command(
        self, run_request: dict[str, Any], command: dict[str, Any]
    ) -> None:
        if self.store.session_has_agent_run(run_request["sessionId"], command["runId"]):
            return
        assignment = run_request["assignments"][run_request.get("currentIndex", 0)]
        sandbox = self.sandboxes[command["_nodeId"]]
        controller = self._controller_for_sandbox(sandbox, run_request.get("taskId"), run_request)
        # The command already carries the role the agent was told to play; the
        # thread must record that one, not a second resolution of it.
        role = command.get("role") or effective_role_for_assignment(sandbox, assignment)
        controller.record_agent_started(
            run_request["sessionId"],
            _agent_started_payload(command, assignment, sandbox, role),
            hydrate=False,
        )

    def _run_request_command_link(self, command: dict[str, Any]) -> dict[str, Any]:
        state = dict(command.get("state") or {})
        artifact_snapshot = command.get("_artifactSnapshot")
        if artifact_snapshot is not None:
            state[ARTIFACT_SNAPSHOT_STATE_KEY] = artifact_snapshot
        state.update(command.get("_carriedState") or {})
        if "_verificationCheckRevision" in command and (check := command.get(CHECK_FIELD)):
            state[CHECK_STATE_KEY] = {"check": check, "revision": command["_verificationCheckRevision"]}
        return {
            "status": "running",
            "nodeId": command["_nodeId"],
            "currentCommandId": command["id"],
            "currentRunId": command["runId"],
            "currentAgent": command["agent"],
            "currentStartedAt": now_iso(),
            "currentProgressAt": None,
            "state": state,
        }

    def _note_capacity_wait(
        self, run_request: dict[str, Any], index: int, node_runs: list[dict[str, Any]],
        *, reason: str = "execution-capacity",
    ) -> None:
        """Log once which runs hold the slots a waiting assignment needs.

        The wait has no deadline (a busy computer is normal), so this is what
        tells a long one apart from a slot that is never released.
        """
        key = (run_request["id"], index)
        if key in self._logged_capacity_waits:
            return
        if len(self._logged_capacity_waits) >= config.LOGGED_CAPACITY_WAITS_MAX:
            self._logged_capacity_waits.clear()
        self._logged_capacity_waits.add(key)
        logger.info(
            "Next assignment is waiting for a run slot",
            run_request_id=run_request["id"],
            session_id=run_request["sessionId"],
            node_id=run_request["nodeId"],
            current_index=index,
            wait_reason=reason,
            executor_kind=(run_request["assignments"][index].get("executorKind")
                           or run_request["assignments"][index].get("agent")),
            blocking_run_ids=[run.get("runId") for run in node_runs],
            same_session=[
                run.get("runId") for run in node_runs
                if run.get("sessionId") == run_request["sessionId"]
            ],
        )
