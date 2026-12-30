"""Failing a run request: choosing the run it fails through and terminalizing an undelivered command.

A mixin of ``DaemonNodeRegistry``: it shares the registry's state and locks
(declared on ``RegistryState``) and is not used on its own.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any
from ...collaboration.conversation.turns import failed_chat
from ...collaboration.models import COLLABORATION_MANIFEST_STATE_KEY
from ...collaboration.policy import ROUND_RESULT_STATE_KEY
from ...collaboration.work import QUESTION_ID, QUESTION_NOTE, WORK_RESULTS, resolve_question_entry
from ...tasks.execution import request_execution_owner
from ...sessions.agent_state import initial_agent_state
from ...sessions.controller import SessionController
from ..dispatch.discussion import skip_unavailable_speaker
from ..dispatch.consultation import is_peer
from ..state import RegistryState
from .run_cursor import advanced_run_cursor


@dataclass(frozen=True)
class FailingRunTarget:
    """The run and command a failing request must terminalize."""

    run_request: dict[str, Any]
    run_id: str | None
    command_id: str | None
    command: dict[str, Any] | None


def undelivered_failure_event(
    run_request: dict[str, Any],
    outcome: str,
    run_id: str | None,
    command_id: str,
    command: dict[str, Any] | None,
) -> dict[str, Any]:
    command_payload = (command or {}).get("command") or {}
    return {
        "type": "run.failed",
        "commandId": command_id,
        "sessionId": run_request["sessionId"],
        "runId": run_id or command_payload.get("runId", ""),
        "agent": run_request.get("currentAgent") or command_payload.get("agent", "codex"),
        "error": outcome,
        "exitCode": 1,
        # A concurrent publisher/poll must not turn a locally observed
        # pending command into permission to release a delivered run.
        **({"_requireUndelivered": True} if command and command.get("status") in ("pending", "queued") else {}),
    }



class RunFailureMixin(RegistryState):
    def _fail_run_request(self, run_request: dict[str, Any], outcome: str, *, delivery_never_sent: bool = False) -> None:
        target = self._failing_run_target(run_request)
        run_request, run_id, command_id, command = (
            target.run_request, target.run_id, target.command_id, target.command
        )
        if command and command.get("status") == "dispatched" and not delivery_never_sent:
            # Timeout, loss of liveness, and retirement are not exit evidence.
            # Keep both reservations until the daemon acknowledges termination.
            self._cancel_active_run_unlocked(run_request["nodeId"], run_request["sessionId"], outcome)
            return
        if command_id and not self._terminalize_failed_command(
            run_request, outcome, run_id, command_id, command
        ):
            return
        controller = self._controller_for_failed_request(run_request)
        index = run_request.get("currentIndex", 0)
        assignment = run_request["assignments"][index] if index < len(run_request["assignments"]) else {}
        if run_id and run_request.get("currentAgent"):
            controller.record_agent_completed(
                run_request["sessionId"],
                run_request.get("state", initial_agent_state(run_request["taskGoal"])),
                {
                    "runId": run_id,
                    "agent": run_request["currentAgent"],
                    "status": "failed",
                    "exitCode": 1,
                    "agentLog": outcome,
                },
                fail_task=not bool(assignment.get("delegatedByAgentId")),
            )
        if is_peer(run_request):
            skip_unavailable_speaker(self, run_request, terminalized=True)
            return
        if (command and command.get("status") == "pending"
                and outcome in ("project_agent_not_member", "project_bot_changed", "project_unavailable")
                and skip_unavailable_speaker(
                    self, run_request, bot_unavailable=outcome != "project_agent_not_member", terminalized=True,
                )):
            return
        if assignment.get("delegatedByAgentId") and self.store.session_status(run_request["sessionId"]) == "running":
            # The dispatched case returned above and terminalization proved
            # any staged command undelivered. Returning to A cannot overlap B.
            state = {
                key: value
                for key, value in (run_request.get("state") or {}).items()
                if key not in (ROUND_RESULT_STATE_KEY, QUESTION_ID, QUESTION_NOTE)
            }
            if assignment.get("consultation"):
                state = resolve_question_entry(
                    state,
                    assignment.get("consultationQuestionId"),
                    status="failed",
                    reason=outcome,
                )
            state[WORK_RESULTS] = {
                **state.get(WORK_RESULTS, {}),
                assignment["assignmentId"]: {"status": "blocked", "evidence": [], "note": outcome},
            }
            manifest = state.get(COLLABORATION_MANIFEST_STATE_KEY) or {}
            if (manifest.get("taskAdvisor") or {}).get("agentId") == assignment["agentId"]:
                manifest = {key: value for key, value in manifest.items() if key != "taskAdvisor"}
            state[COLLABORATION_MANIFEST_STATE_KEY] = {
                **manifest,
                "delegationCandidates": [
                    candidate for candidate in manifest.get("delegationCandidates") or []
                    if candidate["agentId"] != assignment["agentId"]
                ],
            }
            updated = self.daemon_store.update_run_request_if_status(
                run_request["id"], run_request["status"], advanced_run_cursor(index + 1, state)
            )
            if updated:
                self._follow_up_run_request(updated)
            return
        controller.fail_session(
            run_request["sessionId"], outcome, hydrate=False, discussion_end=failed_chat(run_request),
        )
        self.daemon_store.update_run_request(
            run_request["id"], {"status": "failed", "error": outcome}
        )
        # No terminal daemon event follows an undelivered request. Close its
        # setup here, after the request and session are definitively failed.
        self._record_project_setup_result(run_request, {"type": "run.failed", "exitCode": 1})
        self.update_status(
            run_request["nodeId"], {"status": "failed", "lastError": outcome}
        )

    def _failing_run_target(self, run_request: dict[str, Any]) -> FailingRunTarget:
        run_id = run_request.get("currentRunId")
        command_id = run_request.get("currentCommandId")
        if command_id:
            return FailingRunTarget(
                run_request, run_id, command_id, self.daemon_store.get_command(command_id)
            )
        command = self.daemon_store.pending_command_for_run_request(run_request["id"])
        if not command:
            return FailingRunTarget(run_request, run_id, command_id, command)
        # A dispatch can fail between staging and linking. Terminalize
        # its undelivered command too, without inventing a started run.
        staged_run_id = command["command"]["runId"]
        session_runs = self.store.get_session_header(run_request["sessionId"]).get("agentRuns", [])
        if any(run["id"] == staged_run_id for run in session_runs):
            run_id = staged_run_id
            run_request = {**run_request, "currentAgent": command["command"]["agent"]}
        return FailingRunTarget(run_request, run_id, command["command"]["id"], command)

    def _terminalize_failed_command(
        self,
        run_request: dict[str, Any],
        outcome: str,
        run_id: str | None,
        command_id: str,
        command: dict[str, Any] | None,
    ) -> bool:
        """Fail the request's command. False when another replica owns its evidence."""
        event = undelivered_failure_event(run_request, outcome, run_id, command_id, command)
        accepted = self.daemon_store.mark_command_failed(run_request["nodeId"], event)
        if not accepted:
            command_record = self.daemon_store.get_command(command_id)
            if command_record:
                # Another replica delivered or terminalized this command.
                # Keep its reservation; its evidence owns the next update.
                return False
        self.daemon_store.mark_cancel_commands_completed(
            run_request["nodeId"], command_id
        )
        return True

    def _controller_for_failed_request(self, run_request: dict[str, Any]) -> Any:
        sandbox = self.sandboxes.get(run_request["nodeId"])
        if sandbox:
            return self._controller_for_sandbox(sandbox, run_request.get("taskId"), run_request)
        return SessionController(
            self.store,
            task_store=self.task_store,
            task_id=run_request.get("taskId"),
            task_execution_owner=request_execution_owner(run_request),
        )
