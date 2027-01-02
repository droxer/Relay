"""Build run.start commands with workspace, conversation and skill context."""

from __future__ import annotations

import time
from typing import Any

from loguru import logger

from ...collaboration.deliberation import discussion_prompt
from ...collaboration.policy import is_direct_task
from ...collaboration.models import (
    COLLABORATION_MANIFEST_STATE_KEY,
)
from ...core.daemon_capabilities import (
    DAEMON_CAPABILITY_AGENT_CONTINUE,
    DAEMON_CAPABILITY_AGENT_RESUME,
    DAEMON_CAPABILITY_ROUND_RESULT,
    connection_runtime_error,
    has_capability,
)
from ...core.models import AGENT_ROLE_LEVELS, ROLE_SDLC_STAGE
from ...core.next_steps import NEXT_STEPS_RELATIVE_PATH
from ...skills.rules import skill_commands
from ...core.workspace_layout import workspace_artifacts_dir
from ...sessions.bridge import run_marker
from ...sessions.conversation import compute_conversation_history, compute_conversation_since
from ...sessions.handoff import compute_prior_handoff_note
from ...sessions.handoff_files import handoff_file
from ...tasks.workspace import task_workspace_subpath
from ..records import (
    ROUND_RESULT_RELATIVE_PATH,
    continuable_run,
    runtime_context_run,
)
from ..scheduling import (
    effective_role_for_assignment,
)
from ..state import RegistryState
from .run_start import (
    _delivery_command_fields,
    _run_start_command,
    _required_skill_refusal,
    _skill_command_fields,
)
from .run_state import (
    _agent_identity_state,
    _check_workspace_support,
    _DeliveryRefused,
    _handoff_context_state,
    _persisted_agent_state,
    _project_state,
    _work_item_state,
    _work_protocol_state,
    run_follow_up,
    thread_records_dir,
)


class RunPreparationMixin(RegistryState):
    def _linked_workspace_path(self, session: dict[str, Any]) -> str | None:
        """A linked project's directory lives outside the node root; the
        project records where, so its artifacts name the real path."""
        project_id = session.get("projectId")
        if not project_id or self.project_store is None:
            return None
        project = self.project_store.get_project(project_id)
        if not project or project.get("workspaceSubpath") != session["workspaceSubpath"]:
            return None
        return project.get("workspaceHostPath")

    def _prepare_run_start_command(
        self,
        run_request: dict[str, Any],
        assignment: dict[str, Any],
        sandbox: dict[str, Any],
        *,
        assignments: list[dict[str, Any]],
        index: int,
        node_id: str,
        run_id: str,
        workflow_project: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Build the full ``run.start`` command; raises ``_DeliveryRefused``."""
        state = _persisted_agent_state(run_request["state"])
        session_snapshot = self.store.get_session_for_dispatch(run_request["sessionId"])
        workspace_layout = session_snapshot.get("workspaceLayout") or "node-root"
        _check_workspace_support(sandbox, workspace_layout, session_snapshot.get("workspaceSubpath"))
        manifest = (run_request.get("state") or {}).get(COLLABORATION_MANIFEST_STATE_KEY) or {}
        context = manifest.get("handoffContext")
        if context and (
            index != 0
            or any(
                run.get("assignmentId") == assignment["assignmentId"] and run.get("status") != "running"
                for run in session_snapshot.get("agentRuns", [])
            )
        ):
            context = None
        workspace_task = self._workspace_task(run_request, session_snapshot)
        handoff_validation = None
        if manifest.get("deliberation"):
            state = {"agent_logs": [], "agent_failures": {}, "last_exit_code": 0}
        elif context:
            state, handoff_validation = _handoff_context_state(
                state,
                context,
                sandbox,
                assignment,
                workspace_layout,
                session_snapshot.get("workspaceSubpath"),
            )
        else:
            state = self._conversation_prelude_state(
                state,
                run_request,
                assignment,
                session_snapshot,
                workspace_layout,
                sandbox,
                task=workspace_task if run_request.get("taskId") else None,
            )
        request_state = run_request["state"] or {}
        state = _agent_identity_state(state, assignment, sandbox, session_snapshot)
        if manifest.get("deliberation"):
            state["task_goal"] = discussion_prompt(run_request, assignment, manifest["deliberation"])
        elif not context and (manifest.get("goalMode") or {}).get("driver") in (None, "relay"):
            state = self._continued_conversation_state(state, assignment, sandbox, session_snapshot)
        project_context = {"projectSnapshot": workflow_project} if workflow_project else manifest
        state = _project_state(state, project_context, assignment, assignments, sandbox, run_id)
        state = _work_item_state(state, assignment)
        if not state.get("automation_report"):
            state = _work_protocol_state(state, sandbox, request_state, assignments, index)
        # Offer a control channel for unfinished work only where the daemon reads it.
        if (
            run_request.get("taskId")
            and self._assignment_reports_round_result(assignments, index)
            and has_capability(sandbox, DAEMON_CAPABILITY_ROUND_RESULT)
        ):
            state = {**state, "round_result_file": ROUND_RESULT_RELATIVE_PATH}
        if state.get("round_result_file"):
            state = {**state, "optional_completion_report": True, "task_decision_only": is_direct_task(run_request)}
        # The member that speaks for the round may suggest what its person asks
        # next, in a thread as in a task. An older daemon never reads the file
        # and its prompt never asks for it, so this needs no capability.
        if not state.get("automation_report") and self._assignment_reports_round_result(assignments, index):
            state = {**state, "next_steps_file": NEXT_STEPS_RELATIVE_PATH}
        # The role was recorded on the thread but never reached the agent, so a
        # team of specialists all received the same prompt. Carry it in the run
        # state the way the display name and instructions travel.
        role = effective_role_for_assignment(sandbox, assignment)
        if role:
            state = {**state, "agent_role": role}
            if stage := ROLE_SDLC_STAGE.get(role):
                state["agent_sdlc_stage"] = stage
        role_level = assignment.get("roleLevel")
        if role_level in AGENT_ROLE_LEVELS:
            state = {**state, "agent_role_level": role_level}
        task_yolo = False
        thread_owner = session_snapshot.get("ownerUserId")
        if thread_owner and run_request.get("taskId"):
            task_yolo = bool(
                workspace_task
                and workspace_task.get("ownerUserId") == thread_owner
                and workspace_task.get("permissionMode") == "yolo"
            )
        elif thread_owner and self.task_store:
            task_yolo = (
                self.task_store.thread_permission_mode(
                    thread_owner, session_snapshot["id"], project_id=session_snapshot.get("projectId")
                )
                == "yolo"
            )
        if goal := manifest.get("goalMode"):
            if (not has_capability(sandbox, "goal-mode-v1")
                    or goal["driver"] != "relay" and not has_capability(sandbox, f"{goal['driver']}-goal-v1")):
                raise _DeliveryRefused("This computer cannot run the selected goal mode.")
            if time.time() * 1000 >= goal["deadlineMs"]:
                raise _DeliveryRefused("Goal time limit reached.")
            if goal["driver"] != "codex":
                state.pop("optional_completion_report", None)
            state["goal_mode"] = {**goal, "evaluate": self._assignment_reports_round_result(assignments, index)}
        command = _run_start_command(
            run_request=run_request,
            assignment=assignment,
            sandbox=sandbox,
            session_snapshot=session_snapshot,
            node_id=node_id,
            run_id=run_id,
            state=state,
            role=role,
            workspace_layout=workspace_layout,
            artifacts_dir=self._artifacts_dir(run_request, workspace_layout, session_snapshot, workspace_task),
            context=context,
            handoff_validation=handoff_validation,
            task_snapshot=workspace_task,
            task_yolo=task_yolo,
        )
        if not state.get("automation_report"):
            requested = set()
            if manifest.get("source") != "task":
                names = (item.get("agentDisplayName") for item in run_request["assignments"])
                requested.update(skill_commands(run_request["taskGoal"], names))
            if run_request.get("taskId") and workspace_task and not workspace_task.get("externalSource"):
                requested.update(skill_commands(workspace_task.get("description") or ""))
            command = self._with_skill_bundle(command, sandbox, session_snapshot.get("projectId"), requested)
        elif run_request.get("parentRequestId") and manifest.get("deliberation"):
            command["discussionOpening"] = True
        if self.connection_grant_resolver and not state.get("automation_report"):
            try:
                connection_grants = self.connection_grant_resolver(session_snapshot, run_request)
            except ValueError as error:
                raise _DeliveryRefused(str(error)) from error
            if connection_grants:
                reason = connection_runtime_error(sandbox, assignment["executorKind"])
                if reason:
                    raise _DeliveryRefused(reason)
                command["connections"] = connection_grants
        if (index > 0 and run_request.get("taskId") and workspace_task and workspace_task.get("supervision")
                and not state.get("automation_report") and assignment.get("agentId") == workspace_task.get("assignedAgentId")):
            command["_resumeGuidanceTaskId"] = run_request["taskId"]
        follow_up = run_follow_up(request_state, assignment, state)
        return {
            **command,
            **_delivery_command_fields(request_state, assignment, run_id),
            # Backend-only (underscore keys never reach the daemon): the thread
            # records it on `agent.started`.
            **({"_followUp": follow_up} if follow_up else {}),
        }

    def _workspace_task(self, run_request: dict[str, Any], session: dict[str, Any]) -> dict[str, Any] | None:
        """Directory ownership survives conversational rounds without Task execution.

        A historical link alone is insufficient: the stored Task must also
        name the exact directory this Thread already occupies.
        """
        if not self.task_store:
            return None
        if run_request.get("taskId"):
            return self.task_store.get_task_record(run_request["taskId"])
        if session.get("workspaceLayout") != "task":
            return None
        return next(
            (
                task
                for task in self.task_store.list_tasks_for_session(session["id"])
                if not task.get("deletedAt")
                and not task.get("isRoutine")
                and session.get("workspaceSubpath")
                in (
                    task_workspace_subpath(task),
                    task_workspace_subpath(task, shared_automation=False),
                )
            ),
            None,
        )

    def _artifacts_dir(
        self,
        run_request: dict[str, Any],
        workspace_layout: str,
        session_snapshot: dict[str, Any],
        task_snapshot: dict[str, Any] | None = None,
    ) -> str | None:
        """Where this run's deliverables go; an occurrence needs its task to know."""
        task = task_snapshot
        task_id = run_request.get("taskId")
        if task is None and task_id and self.task_store and workspace_layout == "task":
            try:
                task = self.task_store.get_task_record(task_id)
            except KeyError, FileNotFoundError:
                # Without the task an occurrence cannot be told from a backlog
                # task, so its run falls back to the shared `artifacts/`.
                logger.warning(
                    "run.start task lookup failed; deliverables fall back to artifacts/",
                    task_id=task_id,
                    session_id=run_request.get("sessionId"),
                )
        return workspace_artifacts_dir(workspace_layout, session_snapshot.get("workspaceSubpath"), task=task)

    def _conversation_prelude_state(
        self,
        state: dict[str, Any],
        run_request: dict[str, Any],
        assignment: dict[str, Any],
        session_snapshot: dict[str, Any],
        workspace_layout: str,
        sandbox: dict[str, Any],
        *,
        task: dict[str, Any] | None,
    ) -> dict[str, Any]:
        """Progress file, conversation, and handoff note for a run without handoff context."""
        # Chat can grow into substantial work too. Provide a stable path on
        # every run; the prompt asks agents to consult it when earlier progress matters.
        progress_file = handoff_file(
            run_request["sessionId"],
            workspace_layout,
            records_dir=thread_records_dir(sandbox),
            task=task,
        )
        next_state = {**state, "progress_file": progress_file}
        # Workflow steps already have scoped instructions, outputs and review feedback.
        if assignment.get("workflowStepId"):
            return next_state
        conversation = compute_conversation_history(session_snapshot, self.store, progress_file=progress_file, include_current=True)
        if conversation:
            next_state["prior_conversation"] = conversation
        handoff_note = compute_prior_handoff_note(
            session_snapshot,
            assignment["executorKind"],
            assignment.get("agentId"),
        )
        if handoff_note:
            next_state["prior_handoff_note"] = handoff_note
        return next_state

    def _continued_conversation_state(
        self,
        state: dict[str, Any],
        assignment: dict[str, Any],
        sandbox: dict[str, Any],
        session_snapshot: dict[str, Any],
    ) -> dict[str, Any]:
        """Let the agent's next turn in this thread continue its own conversation.

        A follow-up message, a task's next round, and an automation's next
        round all land here. The runtime then keeps everything the agent
        thought and did, and reads only what happened since its last turn.
        The full transcript stays in the state too: a conversation the runtime
        can no longer find makes the daemon start fresh, and that run needs it.
        An explicit retry already resumes as `interrupted`; a handoff context
        carries its own transcript, so neither is touched.
        """
        if state.get("resume_session_id"):
            return state
        if not (
            has_capability(sandbox, DAEMON_CAPABILITY_AGENT_RESUME)
            and has_capability(sandbox, DAEMON_CAPABILITY_AGENT_CONTINUE)
        ):
            return state
        run = continuable_run(session_snapshot, assignment)
        if run is None:
            return state
        context_run = runtime_context_run(session_snapshot, run)
        since = compute_conversation_since(
            session_snapshot,
            self.store,
            run_marker(session_snapshot, context_run) if context_run else ("", -1),
            progress_file=state.get("progress_file"),
        )
        return {
            **state,
            "resume_session_id": run["runtimeSessionId"],
            "resume_mode": "continue",
            **({"resume_prior_conversation": since} if since else {}),
        }

    def _with_skill_bundle(
        self, command: dict[str, Any], sandbox: dict[str, Any], project_id: str | None,
        requested: set[str],
    ) -> dict[str, Any]:
        logical_agent_id = command.get("logicalAgentId")
        if not (logical_agent_id and self.logical_skill_bundle_resolver):
            if requested:
                raise _required_skill_refusal({"slug": min(requested)}, "agent-unavailable")
            return command
        skill_bundle, resolution_skips = self.logical_skill_bundle_resolver(logical_agent_id, project_id, requested)
        missing = requested - {item["slug"] for item in (skill_bundle or {}).get("skills", [])}
        if missing:
            raise _required_skill_refusal({"slug": min(missing)}, "not-assigned-or-unavailable")
        return {
            **command,
            **_skill_command_fields(skill_bundle, resolution_skips, sandbox),
        }
