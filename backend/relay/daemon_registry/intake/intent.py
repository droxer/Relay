"""Recording a run's intent: its session controller and thread, the user message or decision, and the prepared run request.
"""

from __future__ import annotations

import builtins
from typing import Any


from ...sessions.discussion_context import discussion_context
from ...collaboration.models import (
    COLLABORATION_FINGERPRINT_STATE_KEY,
    COLLABORATION_MANIFEST_STATE_KEY,
    COLLABORATION_MESSAGE_RECEIPT_STATE_KEY,
    COLLABORATION_NEW_SESSION_STATE_KEY,
)
from ...core.computer_identity import computer_id
from ...core.task_attachments import TASK_ATTACHMENTS_STATE_KEY, TaskAttachment, require_task_attachment_support
from ...core.validation import valid_agent
from ...sessions.agent_state import initial_agent_state
from ...sessions.controller import SessionController
from ...sessions.bridge import latest_user_turn_marker, latest_user_turn_text
from .state import NodeBackendState


class RunIntentMixin(NodeBackendState):
    def _run_controller(
        self,
        sandbox_id: str,
        sandbox: dict[str, Any],
        request: dict[str, Any],
        owner_user_id: str | None,
        owner_agent_id: str | None,
    ) -> SessionController:
        if sandbox["status"] in ("stopped", "failed", "provisioning"):
            raise ValueError(f"Sandbox {sandbox_id} daemon node is not ready.")
        task_id = request.get("taskId")
        if not isinstance(task_id, str) or not task_id:
            task_id = None
        team_id = request.get("teamId")
        if not isinstance(team_id, str) or not team_id:
            team_id = None
        project_id = request.get("projectId")
        if not isinstance(project_id, str) or not project_id:
            project_id = None
        workspace_layout = request.get("workspaceLayout")
        if workspace_layout not in ("thread", "project", "task"):
            workspace_layout = None
        workspace_subpath = request.get("workspaceSubpath")
        if not isinstance(workspace_subpath, str) or not workspace_subpath:
            workspace_subpath = None
        return SessionController(
            self.registry.store,
            task_store=self.registry.task_store,
            task_id=task_id,
            workspace_path=sandbox.get("workspacePath") or "/workspace",
            owner_user_id=owner_user_id,
            owner_agent_id=owner_agent_id,
            team_id=team_id,
            project_id=project_id,
            workspace_layout=workspace_layout,
            workspace_subpath=workspace_subpath,
            daemon_node_id=sandbox_id,
            managed_node_id=sandbox.get("managedNodeId"),
            computer_id=computer_id(sandbox),
        )

    @staticmethod
    def _run_session_id(
        controller: SessionController,
        request: dict[str, Any],
        *,
        run_request_id: str | None = None,
    ) -> str:
        existing_session_id = request.get("sessionId")
        if existing_session_id:
            return existing_session_id
        participants = [
            "human",
            *dict.fromkeys(
                assignment["executorKind"] for assignment in request["assignments"]
            ),
        ]
        return controller.create_session(
            request["taskGoal"],
            participants,
            session_id=run_request_id,
            attachments=request.get("messageAttachments"),
        )["id"]

    def _record_run_intent(
        self,
        controller: SessionController,
        session_id: str,
        existing_session: dict[str, Any] | None,
        request: dict[str, Any],
        actor_user_id: str | None,
    ) -> str:
        collaboration = request.get("collaboration")
        manifest = (
            collaboration.get("manifest")
            if isinstance(collaboration, dict)
            and isinstance(collaboration.get("manifest"), dict)
            else None
        )
        round_id = manifest.get("roundId") if manifest else None
        images = request.get("messageAttachments") or []
        if images:
            self.registry.store.bind_attachments([image["id"] for image in images], session_id, actor_user_id or "")
        current_session = self.registry.store.get_session_with_events(
            session_id, ("session.created", "user.message"),
        )
        continues_task = (
            existing_session is not None
            and manifest is not None
            and manifest.get("source") == "task"
        )
        dispatch_task_goal = request["taskGoal"]
        if continues_task and not request.get("_taskAttachments"):
            # Task dispatch can resume a Thread without a new human turn.
            dispatch_task_goal = latest_user_turn_text(
                current_session, fallback_goal=dispatch_task_goal,
            ) or dispatch_task_goal
        if round_id and any(item.get("roundId") == round_id for item in current_session.get("collaborationRounds") or []):
            return (
                latest_user_turn_text(current_session)
                if request.get("decision")
                else dispatch_task_goal
            )
        # The Thread lock also fences admission expiry and cancellation on
        # other replicas. A late writer must not reopen the Thread or leave a
        # send receipt after losing its reservation.
        if existing_session and (request_id := request.get("_admissionId")):
            reservation = self.registry.daemon_store.get_run_request_delivery(request_id)
            if not reservation or reservation["status"] != "prepared":
                raise ValueError("Thread admission ended before the new round was recorded.")
        decision = (
            request.get("decision")
            if isinstance(request.get("decision"), dict)
            else None
        )
        decision_kind = decision.get("kind") if decision else None
        prior_decision_kind = (
            _latest_decision_kind_after_latest_user(existing_session)
            if existing_session
            else None
        )
        is_decision_dispatch = decision_kind in ("rerun", "handoff") or (
            decision is None
            and prior_decision_kind in ("rerun", "handoff")
            and existing_session is not None
            and request["taskGoal"] == existing_session.get("taskGoal")
        )
        if continues_task:
            controller.continue_session(session_id, hydrate=False)
        elif existing_session and is_decision_dispatch:
            dispatch_task_goal = latest_user_turn_text(existing_session) or request["taskGoal"]
        elif existing_session and request.get("_resumedPreparedNewThread") is not True:
            stable_event_id = request.get("_admissionId") or round_id
            message_id = request.get("userMessageId") or (
                f"evt_{stable_event_id}" if stable_event_id else None
            )
            message_exists = bool(
                message_id
                and any(
                    event.get("type") == "user.message"
                    and event.get("id") == message_id
                    for event in current_session.get("events", [])
                )
            )
            if not message_exists:
                controller.record_user_message(
                    session_id,
                    request["taskGoal"],
                    actor_user_id=actor_user_id,
                    message_id=message_id,
                    message_run_request_id=request.get("_admissionId") if request.get("messageReceipt") else None,
                    attachments=images,
                    hydrate=False,
                )
            controller.continue_session(session_id, hydrate=False)
        if decision:
            self._record_run_decision(
                controller,
                session_id,
                decision,
                request["assignments"],
                round_id=(round_id if manifest and manifest.get("handoffContext") else request.get("_admissionId") or round_id),
                actor_user_id=actor_user_id,
            )
        if manifest:
            receipt = None
            if request.get("messageReceipt") and request.get("_admissionId"):
                receipt = {**request["messageReceipt"], "runRequestId": request["_admissionId"]}
            controller.record_collaboration_round_started(
                session_id, manifest, hydrate=False, message_receipt=receipt,
            )
        return dispatch_task_goal

    @staticmethod
    def _record_run_decision(
        controller: SessionController,
        session_id: str,
        decision: dict[str, Any],
        assignments: builtins.list[dict[str, Any]],
        *,
        round_id: str | None = None,
        actor_user_id: str | None = None,
    ) -> None:
        kind = decision.get("kind")
        note = decision.get("note") if isinstance(decision.get("note"), str) else None
        target_agent = valid_agent(decision.get("targetAgent"))
        decision_id = f"dec_{round_id}" if round_id else None
        if kind == "rerun":
            controller.record_decision(
                session_id,
                "rerun",
                note,
                target_agent,
                decision_id=decision_id,
                actor_user_id=actor_user_id,
                hydrate=False,
            )
        elif kind == "handoff" and target_agent:
            controller.handoff_session(
                session_id,
                target_agent,
                assignments,
                note,
                decision.get("targetAgentId"),
                decision_id=decision_id,
                actor_user_id=actor_user_id,
                hydrate=False,
            )

    def _prepare_run_request(
        self,
        sandbox_id: str,
        session_id: str,
        task_goal: str,
        request: dict[str, Any],
        active_runs_by_node: dict[str, builtins.list[dict[str, Any]]],
        run_request_id: str | None,
    ) -> dict[str, Any]:
        task_id = request.get("taskId")
        if not isinstance(task_id, str) or not task_id:
            task_id = None
        node_id = sandbox_id
        if request["assignments"]:
            node_id = request["assignments"][0].get("daemonNodeId") or sandbox_id
        state = initial_agent_state(task_goal)
        if not request.get("sessionId"):
            state[COLLABORATION_NEW_SESSION_STATE_KEY] = True
        collaboration = request.get("collaboration")
        if isinstance(collaboration, dict) and isinstance(
            collaboration.get("manifest"), dict
        ):
            state[COLLABORATION_MANIFEST_STATE_KEY] = collaboration["manifest"]
            if collaboration["manifest"].get("goalMode"):
                state["_relay_goal_assignments"] = request["assignments"]
            if collaboration["manifest"].get("deliberation") and request.get("sessionId"):
                store = self.registry.store
                discussion = collaboration["manifest"]["deliberation"]
                source = discussion.get("summaryOfRoundId")
                state["_relay_discussion_context"] = discussion_context(
                    store.get_session_for_handoff(session_id), store, summary_of=source,
                    archive=store.discussion_messages(session_id, source)
                    if source and discussion.get("retryCoordinatorId") else None,
                )
        fingerprint = request.get("idempotencyFingerprint")
        if isinstance(fingerprint, str) and fingerprint:
            state[COLLABORATION_FINGERPRINT_STATE_KEY] = fingerprint
        # Set only by the conductor when an approval resumes a parked round
        # (ADR-023): the work so far, and the turn to pick up at.
        resume = request.get("_resume") or {}
        state.update(resume.get("state") or {})
        if request.get("messageReceipt"):
            state[COLLABORATION_MESSAGE_RECEIPT_STATE_KEY] = request["messageReceipt"]
        if request.get("attachments"):
            state["input_attachments"] = request["attachments"]
        if task_id:
            state[TASK_ATTACHMENTS_STATE_KEY] = request.get("_taskAttachments", [])
        return self.registry.prepare_run_request(
            sandbox_id,
            session_id,
            task_goal,
            request["assignments"],
            state,
            task_id,
            active_runs=active_runs_by_node[node_id],
            request_id=run_request_id,
            start_index=resume.get("index", 0),
        )

    def _with_task_attachments(
        self, request: dict[str, Any], node: dict[str, Any], prepared: dict[str, Any] | None,
    ) -> dict[str, Any]:
        task_id = request.get("taskId")
        if not isinstance(task_id, str) or not task_id:
            return request
        goal = request["taskGoal"]
        if prepared is None:
            files, goal = self._task_attachment_inputs(task_id, request.get("sessionId"), request, goal)
        else:
            files = (prepared.get("state") or {}).get(TASK_ATTACHMENTS_STATE_KEY, [])
        require_task_attachment_support(files, node)
        return {**request, "_taskAttachments": files, "taskGoal": goal}

    def _task_attachment_inputs(
        self, task_id: str, session_id: str | None, request: dict[str, Any], goal: str,
    ) -> tuple[builtins.list[TaskAttachment], str]:
        automatic_continuation = request.get("_continueTaskAttachments")
        if "_taskAttachments" in request and not automatic_continuation:
            return request["_taskAttachments"], goal
        task_store = self.registry.task_store
        if task_store is None:
            return [], goal
        task = task_store.get_task_record(task_id)
        previous_id = (task.get("executionOwner") or {}).get("requestId")
        previous = self.registry.daemon_store.get_run_request(previous_id) if previous_id else None
        if previous and previous.get("sessionId") == session_id and previous.get("taskId") == task_id:
            files = (previous.get("state") or {}).get(TASK_ATTACHMENTS_STATE_KEY, [])
            return files, previous["taskGoal"] if files and automatic_continuation else goal
        return task.get("attachments", []), goal


def _latest_decision_kind_after_latest_user(session: dict[str, Any]) -> str | None:
    latest_user = latest_user_turn_marker(session)
    latest: tuple[tuple[str, int], str] | None = None
    for index, event in enumerate(session.get("events", [])):
        if event.get("type") != "human.decision":
            continue
        marker = (event.get("timestamp") or "", index)
        if latest_user and marker <= latest_user:
            continue
        decision = event.get("decision") or {}
        kind = decision.get("kind")
        if not isinstance(kind, str):
            continue
        if latest is None or marker > latest[0]:
            latest = (marker, kind)
    return latest[1] if latest else None
