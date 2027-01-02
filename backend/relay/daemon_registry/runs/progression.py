"""Moving a round forward after a turn ends: claiming the terminal event and finalizing the turn.

A mixin of ``DaemonNodeRegistry``: it shares the registry's state and locks
(declared on ``RegistryState``) and is not used on its own.

Finalizing a turn is split into a pure *decide* step (``decide_turn_finalization``
and ``decide_completed_turn`` in ``finalization.py`` return a frozen description
from the request, daemon event, and recorded completion) and an *apply* step on the
mixin that persists it. Collaboration policy itself stays in
``collaboration.policy``/``work``; ``transitions.py`` applies its decisions and
``failure.py`` fails a request.
"""

from __future__ import annotations

from dataclasses import replace
from datetime import datetime, UTC
import time
from typing import Any

from loguru import logger

from ...collaboration.goals import GOAL_STATUS_DRIVERS
from ...collaboration.goals.policy import goal_transition, read_decision
from ...collaboration.conversation.bot_routing import bot_consultation, consultation_result
from ...collaboration.work import (
    QUESTION_ID,
    QUESTION_LOG,
    QUESTION_RESUME,
    is_answer_turn,
    record_work_result,
    resolve_question_entry,
)
from ...collaboration.policy import (
    ROUND_RESULT_REJECTED_STATE_KEY,
    ROUND_RESULT_STATE_KEY,
    without_report_reminder,
    is_question,
    result_requires_attention,
)
from ...core.ids import new_relay_id
from ...core.task_verification import CHECK_REVISION_FIELD, CHECK_STATE_KEY, RESULT_FIELD, recorded_check_result
from ...persistence.events import relay_event
from ...collaboration.conversation.turns import MAX_TEXT, advance, stopped_chat
from ..dispatch.consultation import is_peer, resume_group
from ...collaboration.deliberation import HISTORY, advance_discussion
from ...collaboration.models import COLLABORATION_MANIFEST_STATE_KEY
from ...sessions.bridge import extract_last_assistant_text
from ...sessions.agent_state import merge_agent_state
from .run_cursor import advanced_run_cursor
from .. import config
from ...core.next_steps import sanitize_next_steps
from ..records import (
    NEXT_STEPS_STATE_KEY,
    TERMINAL_CLAIM_ID_STATE_KEY,
    capacity_refused_start,
)
from ..state import RegistryState
from ..workflow.guard import assert_workflow_runtime_supported
from ..workflow.requests import is_final_workflow_step
from .finalization import (
    FINALIZATION_ATTEMPTS_STATE_KEY,
    FINALIZATION_RETRY_AT_STATE_KEY,
    FINALIZATION_ESCALATION_ATTEMPTS,
    _TERMINAL_CLAIM_STATE_KEYS,
    finalization_retry_state,
    _without_keys,
    _agent_label,
    _turn_state_patch,
    _agent_completed_payload,
    session_already_terminal,
    TurnFinalization,
    decide_turn_finalization,
    CompletedTurn,
    decide_completed_turn,
)


class RunProgressionMixin(RegistryState):
    def _claim_and_advance_run_request(self, event: dict[str, Any]) -> bool:
        run_request = self.daemon_store.claim_terminal_run_request(
            event["commandId"],
            event,
            new_relay_id("claim"),
            config.TERMINAL_CLAIM_LEASE_SECONDS,
        )
        if not run_request:
            return False
        try:
            self._advance_run_request(run_request, event)
        except Exception:
            state = finalization_retry_state(dict(run_request.get("state") or {}), datetime.now(UTC))
            attempts = state[FINALIZATION_ATTEMPTS_STATE_KEY]
            if attempts >= FINALIZATION_ESCALATION_ATTEMPTS:
                # Keep retrying (the reservation stays held), but make a
                # finalization that keeps failing impossible to miss.
                logger.opt(exception=True).error(
                    "Run finalization keeps failing; still retrying",
                    request_id=run_request.get("id"),
                    command_id=event.get("commandId"),
                    attempts=attempts,
                    retry_at=state[FINALIZATION_RETRY_AT_STATE_KEY],
                )
            self.daemon_store.update_run_request_if_claimed(
                run_request["id"], TERMINAL_CLAIM_ID_STATE_KEY,
                state[TERMINAL_CLAIM_ID_STATE_KEY], {"state": state},
            )
            raise
        return True

    def _close_terminal_session_agent(self, event: dict[str, Any]) -> None:
        """Project confirmed exit/suppressed delivery without changing thread outcome.

        Call only while owning the request transition, after terminal command
        evidence has been persisted. A failed session alone is not exit evidence.
        """
        session = self.store.get_session_header(event["sessionId"])
        run = next(
            (run for run in session.get("agentRuns", [])
             if run["id"] == event["runId"] and run.get("status") == "running"),
            None,
        )
        if not run:
            return
        outcome = "cancelled" if event["type"] == "run.cancelled" else (
            "completed" if event["type"] == "run.completed" and event.get("exitCode") == 0 else "failed")
        payload = {
            "runId": run["id"], "agent": run["agent"], "status": outcome,
            "exitCode": event.get("exitCode", 130 if outcome == "cancelled" else 1),
            "agentLog": event.get("agentLog", run.get("agentLog", "")),
        }
        if "nextSteps" in event:
            payload["nextSteps"] = sanitize_next_steps(event["nextSteps"])
        if event.get("tokenUsage"):
            payload["tokenUsage"] = event["tokenUsage"]
        if event.get("runtimeSessionId"):
            payload["runtimeSessionId"] = event["runtimeSessionId"]
        if event.get("runtimeInputUnconfirmed"):
            payload["runtimeInputUnconfirmed"] = True
        self.store.append_event(
            session["id"], relay_event("agent.completed", session["id"], payload),
            hydrate_events=False,
        )

    def _rewind_refused_start(self, event: dict[str, Any]) -> None:
        self._close_terminal_session_agent({**event, "type": "run.cancelled"})
        session_id = event["sessionId"]
        self.store.append_event(session_id, relay_event("agent.stream.rewound", session_id, {
            "runId": event["runId"], "reason": "admission_deferred",
        }), hydrate_events=False)

    def _advance_run_request(
        self, run_request: dict[str, Any], event: dict[str, Any]
    ) -> None:
        terminal_claim_id = (run_request.get("state") or {}).get(
            TERMINAL_CLAIM_ID_STATE_KEY
        )
        if not terminal_claim_id:
            return
        fenced_request = self.daemon_store.update_run_request_if_claimed(
            run_request["id"],
            TERMINAL_CLAIM_ID_STATE_KEY,
            terminal_claim_id,
            {},
        )
        if not fenced_request:
            return
        run_request = fenced_request
        sandbox = self._finalization_sandbox(run_request["nodeId"])
        controller = self._controller_for_sandbox(sandbox, run_request.get("taskId"), run_request)
        workflow = (run_request.get("state") or {}).get("_relay_workflow_admission")
        session_id = run_request["sessionId"]
        try:
            if workflow:
                session_before, already_recorded = self.store.get_session_header(session_id), False
            else:
                session_before, already_recorded = self.store.get_session_for_finalization(session_id, event["runId"])
        except KeyError:
            self._finalize_vanished_session(run_request, event, terminal_claim_id)
            return
        if workflow and "nextSteps" in event:
            # Older commands may still report suggestions. Filter before both
            # agent.completed and workflow.step_finished record the result.
            run = next((item for item in session_before.get("workflowRuns", [])
                        if item["workflowRunId"] == workflow["workflowRunId"]), None)
            if not run or not is_final_workflow_step(run, workflow["workflowStepId"]):
                event = _without_keys(event, ("nextSteps",))
        if session_already_terminal(session_before):
            self._finalize_for_terminal_session(
                run_request, event, terminal_claim_id, session_before, controller
            )
            return
        if workflow:
            self._finalize_workflow_step(run_request, event, terminal_claim_id)
            return
        assert_workflow_runtime_supported(run_request)
        turn = decide_turn_finalization(run_request, event, already_recorded=already_recorded)
        if capacity_refused_start(turn.event):
            # The authenticated daemon attests it never admitted this command.
            # Keep the assignment and Task owner; retry with a fresh command id.
            self._rewind_refused_start(event)
            state = turn.state
            self.daemon_store.update_run_request_if_claimed(
                run_request["id"], TERMINAL_CLAIM_ID_STATE_KEY, terminal_claim_id,
                advanced_run_cursor(run_request.get("currentIndex", 0), state),
            )
            logger.info(
                "Daemon admission deferred; assignment remains queued",
                request_id=run_request["id"], reason=event["admissionRejected"],
            )
            return
        config = (turn.state.get(COLLABORATION_MANIFEST_STATE_KEY) or {}).get("deliberation")
        if config and (turn.event["type"] in ("run.completed", "run.failed") or is_peer(run_request)):
            self._finish_discussion_turn(run_request, turn, terminal_claim_id, controller, config)
            return
        if not turn.already_recorded:
            self._record_project_setup_result(run_request, turn.event)
        if turn.event["type"] == "run.failed":
            # A lost delivery or a successful process whose output transport
            # failed does not call for another Agent to repeat the work.
            target = None
            if not turn.event.get("_deliveryLost") and not turn.event.get("_requireUndelivered") and not (
                turn.event.get("error") or ""
            ).startswith("Daemon lost agent output:"):
                target = self._runtime_handoff_target(run_request, turn.assignment, sandbox, session_before)
            self._finalize_failed_turn(
                run_request, turn, terminal_claim_id, sandbox, controller, session_before, target,
            )
        elif turn.event["type"] == "run.cancelled":
            self._finalize_cancelled_turn(
                run_request, turn, terminal_claim_id, controller, session_before
            )
        else:
            self._finalize_completed_turn(
                run_request, turn, terminal_claim_id, sandbox, controller, session_before
            )

    def _finalization_sandbox(self, node_id: str) -> dict[str, Any]:
        sandbox = self.sandboxes.get(node_id)
        if not sandbox:
            self._hydrate_node(node_id)
            sandbox = self.sandboxes.get(node_id)
        if not sandbox:
            raise ValueError("Runtime node unavailable during finalization.")
        return sandbox

    def _finalize_vanished_session(
        self, run_request: dict[str, Any], event: dict[str, Any], terminal_claim_id: str
    ) -> None:
        outcome = f"Session {run_request['sessionId']} disappeared before run finalization."
        state = _without_keys(dict(run_request.get("state") or {}), _TERMINAL_CLAIM_STATE_KEYS)
        self.daemon_store.mark_cancel_commands_completed(
            run_request["nodeId"], event["commandId"]
        )
        self.daemon_store.update_run_request_if_claimed(
            run_request["id"],
            TERMINAL_CLAIM_ID_STATE_KEY,
            terminal_claim_id,
            {"status": "failed", "state": state, "error": outcome},
        )
        self.update_status(
            run_request["nodeId"], {"status": "ready", "lastError": outcome}
        )

    def _finalize_for_terminal_session(
        self,
        run_request: dict[str, Any],
        event: dict[str, Any],
        terminal_claim_id: str,
        session_before: dict[str, Any],
        controller: Any,
    ) -> None:
        # The human/session terminal decision wins over a late daemon
        # result. The command already retains the acknowledged result;
        # finish the agent projection and request bookkeeping, never reopen work or dispatch
        # another assignment during crash recovery. A stopped setup round
        # still closes its draft so the project is not left waiting.
        self._record_project_setup_result(run_request, event)
        if session_before.get("status") == "failed":
            controller.fail_session(session_before["id"], session_before.get("finalOutcome") or "Execution failed.", hydrate=False)
        self._close_terminal_session_agent(event)
        self.daemon_store.mark_cancel_commands_completed(run_request["nodeId"], event["commandId"])
        status = "cancelled" if session_before.get("deletionRequestedAt") else session_before["status"]
        self.daemon_store.update_run_request_if_claimed(
            run_request["id"], TERMINAL_CLAIM_ID_STATE_KEY, terminal_claim_id,
            {"status": status, "error": session_before.get("finalOutcome")},
        )
        if run_request.get("parentRequestId"):
            parent = self.daemon_store.get_run_request(run_request["parentRequestId"])
            if parent:
                self._settle_parallel_workflow_parent(parent, status)

    def _finalize_failed_turn(
        self,
        run_request: dict[str, Any],
        turn: TurnFinalization,
        terminal_claim_id: str,
        sandbox: dict[str, Any],
        controller: Any,
        session_before: dict[str, Any],
        handoff_target: dict[str, Any] | None,
    ) -> None:
        event = turn.event
        agent_log = event.get("agentLog") or self.output_for_run(event["sessionId"], event["runId"]) or event["error"]
        exit_code = event.get("exitCode", 1)
        next_state = (
            merge_agent_state(turn.state, _turn_state_patch(event, agent_log, exit_code))
            if turn.already_recorded
            else controller.record_agent_completed(
                run_request["sessionId"],
                turn.state,
                _agent_completed_payload(
                    event, turn.assignment, status="failed", exit_code=exit_code, agent_log=agent_log
                ),
                fail_task=handoff_target is None and not bool(turn.assignment.get("delegatedByAgentId")),
            )
        )
        # Preserve deliverables when the agent process succeeded but the
        # daemon could not deliver every live output event. Failed events
        # without an explicit report retain the historical no-artifact
        # behavior, including legacy daemons and genuine agent failures.
        if isinstance(event.get("generatedFiles"), list):
            self._record_generated_workspace_artifacts(
                sandbox, run_request, event, turn.artifact_snapshot, turn.assignment
            )
        if handoff_target and self._handoff_after_runtime_failure(
            run_request, terminal_claim_id, next_state, turn.assignment, handoff_target, event, controller,
        ):
            return
        self._fail_after_turn(
            run_request, terminal_claim_id, next_state, event["error"],
            turn.assignment, controller, session_before,
        )

    def _finalize_cancelled_turn(
        self,
        run_request: dict[str, Any],
        turn: TurnFinalization,
        terminal_claim_id: str,
        controller: Any,
        session_before: dict[str, Any],
    ) -> None:
        event = turn.event
        agent_log = event.get("agentLog") or self.output_for_run(event["sessionId"], event["runId"])
        if not turn.already_recorded:
            controller.record_agent_completed(
                run_request["sessionId"],
                turn.state,
                _agent_completed_payload(
                    event, turn.assignment, status="cancelled", exit_code=130, agent_log=agent_log
                ),
            )
        if session_before.get("status") != "cancelled":
            controller.cancel_session(
                run_request["sessionId"], event["reason"], discussion_end=stopped_chat(run_request),
                actor_user_id=turn.state.get("_relay_stop_actor_user_id"), hydrate=False,
            )
        self.daemon_store.update_run_request_if_claimed(
            run_request["id"],
            TERMINAL_CLAIM_ID_STATE_KEY,
            terminal_claim_id,
            {"status": "cancelled", "error": event["reason"]},
        )
        self.update_status(
            run_request["nodeId"], {"status": "ready", "lastError": event["reason"]}
        )

    def _finish_discussion_turn(
        self, request: dict[str, Any], turn: TurnFinalization, claim: str,
        controller: Any, config: dict[str, Any],
    ) -> None:
        event = turn.event
        log = event.get("agentLog") or self.output_for_run(event["sessionId"], event["runId"]) or ""
        success = event["type"] == "run.completed" and event.get("exitCode") == 0
        reply = ""
        if success and not event.get("outputTruncated"):
            # Only the legacy ballot parser accepts a bare JSON log.
            reply = extract_last_assistant_text(log) or ("" if config.get("conversational") else log)
        if is_peer(request):
            index, history, verdict = len(request["assignments"]), turn.state[HISTORY], None
        elif config.get("conversational"):
            index, history, verdict = advance(request, reply)
        else:
            index, history, verdict = advance_discussion(request, config, reply)
        if not turn.already_recorded:
            controller.record_agent_completed(
                request["sessionId"], turn.state,
                _agent_completed_payload(
                    event, turn.assignment, status="cancelled" if event["type"] == "run.cancelled" else "completed" if success else "failed",
                    exit_code=event.get("exitCode", 1), agent_log=log or event.get("error", ""),
                ),
            )
        state = {**turn.state, HISTORY: history}
        if is_peer(request):
            state["_relay_peer_result"] = {"text": reply.strip()[:MAX_TEXT], "runId": event["runId"]}
        if verdict:
            state[ROUND_RESULT_STATE_KEY] = verdict
        updated = self.daemon_store.update_run_request_if_claimed(
            request["id"], TERMINAL_CLAIM_ID_STATE_KEY, claim, {
                **advanced_run_cursor(index, state),
                **({"status": "completed"} if request.get("parentRequestId") else {}),
            },
        )
        if updated and is_peer(request):
            with self.dispatch_lock, self.dispatch_scope([request["nodeId"]]):
                parent = self.daemon_store.get_run_request(request["parentRequestId"])
                if parent:
                    resume_group(self, parent)
        elif updated and request.get("parentRequestId"):
            self.activate_run_request(request["parentRequestId"])
        elif updated:
            self._follow_up_run_request(updated)

    def _finalize_completed_turn(
        self,
        run_request: dict[str, Any],
        turn: TurnFinalization,
        terminal_claim_id: str,
        sandbox: dict[str, Any],
        controller: Any,
        session_before: dict[str, Any],
    ) -> None:
        reports_round_result = self._assignment_reports_round_result(
            run_request["assignments"], run_request.get("currentIndex", 0)
        )
        decision = decide_completed_turn(
            run_request,
            turn.event,
            reports_round_result=reports_round_result,
            reported_round_result=self._round_result(turn.event),
        )
        if bot_consultation(turn.assignment, turn.state.get(COLLABORATION_MANIFEST_STATE_KEY) or {}):
            log = turn.event.get("agentLog") or self.output_for_run(turn.event["sessionId"], turn.event["runId"])
            answer = consultation_result(turn.assignment, extract_last_assistant_text(log)) if decision.succeeded else None
            decision = replace(decision, work_result=answer, round_result=None)
        if not decision.succeeded:
            target = self._runtime_handoff_target(run_request, turn.assignment, sandbox, session_before)
            if target:
                outcome = f"{_agent_label(turn.assignment)} failed with exit code {turn.event['exitCode']}."
                self._finalize_failed_turn(
                    run_request, replace(turn, event={**turn.event, "error": outcome}),
                    terminal_claim_id, sandbox, controller, session_before, target,
                )
                return
        check_result = None
        check = (run_request.get("state") or {}).get(CHECK_STATE_KEY)
        if check and decision.succeeded and (decision.round_result or {}).get("status") != "blocked":
            check_result = {
                **recorded_check_result(turn.event.get(RESULT_FIELD), check["check"]),
                CHECK_REVISION_FIELD: check["revision"],
            }
        goal = (turn.state.get(COLLABORATION_MANIFEST_STATE_KEY) or {}).get("goalMode")
        if goal and reports_round_result and decision.succeeded and not decision.rejected_reason:
            verdict = read_decision(goal, turn.event, decision.work_result)
            if verdict:
                work = decision.work_result or {"status": "done"}
                if verdict["source"] in GOAL_STATUS_DRIVERS and not work.get("evidence"):
                    runtime = GOAL_STATUS_DRIVERS[verdict["source"]]
                    work = {**work, "evidence": [f"{runtime} reported goal completion."]}
                decision = replace(decision, work_result={**work, "goalDecision": verdict})
            elif goal["driver"] in GOAL_STATUS_DRIVERS and not decision.round_result:
                status = turn.event.get("nativeGoalStatus")
                if status in ("blocked", "paused", "budgetLimited"):
                    reason = "Usage limit reached." if status == "budgetLimited" else f"Goal {status}."
                    decision = replace(decision, round_result={
                        "status": "blocked", "note": f"{reason} Check the work before continuing.",
                    })
        effective = _with_verification(decision, check_result, run_request["assignments"])
        next_state = self._record_completed_turn(
            run_request, turn, decision, sandbox, controller, effective, check_result
        )
        if not decision.succeeded:
            outcome = f"{_agent_label(turn.assignment)} failed with exit code {turn.event['exitCode']}."
            self._fail_after_turn(
                run_request, terminal_claim_id, next_state, outcome,
                turn.assignment, controller, session_before,
            )
            return
        self._advance_after_completed_turn(
            run_request, terminal_claim_id, controller, turn.assignment, effective, next_state
        )

    def _record_completed_turn(
        self,
        run_request: dict[str, Any],
        turn: TurnFinalization,
        decision: CompletedTurn,
        sandbox: dict[str, Any],
        controller: Any,
        effective: CompletedTurn,
        check_result: dict[str, Any] | None,
    ) -> dict[str, Any]:
        """Record the turn's completion and fold its report into the round state."""
        event = turn.event
        agent_log = event.get("agentLog") or self.output_for_run(event["sessionId"], event["runId"])
        details = {
            **({"workResult": decision.work_result} if decision.work_result else {}),
            **({RESULT_FIELD: check_result} if check_result else {}),
            **({"outputTruncated": True} if event.get("outputTruncated") else {}),
        }
        next_state = (
            merge_agent_state(turn.state, _turn_state_patch(event, agent_log, event["exitCode"]))
            if turn.already_recorded
            else controller.record_agent_completed(
                run_request["sessionId"],
                turn.state,
                _agent_completed_payload(
                    event, turn.assignment,
                    status="completed" if event["exitCode"] == 0 else "failed",
                    exit_code=event["exitCode"], agent_log=agent_log, details=details,
                ),
                fail_task=not decision.succeeded and not bool(turn.assignment.get("delegatedByAgentId")),
            )
        )
        if decision.succeeded:
            self._record_generated_workspace_artifacts(
                sandbox, run_request, event, turn.artifact_snapshot, turn.assignment
            )
        if verdict := (effective.work_result or {}).get("goalDecision"):
            next_state["_relay_goal_decision"] = verdict
        if effective.round_result:
            next_state = {**next_state, ROUND_RESULT_STATE_KEY: effective.round_result}
        next_state = _with_next_steps(next_state, event, decision.succeeded)
        reason = decision.rejected_reason
        if reason is not None:
            next_state = {**next_state, ROUND_RESULT_REJECTED_STATE_KEY: reason}
        if decision.succeeded and not decision.rejected_reason and not turn.already_recorded:
            self._record_context_suggestions(run_request, event, turn.assignment)
        if decision.uses_work_protocol:
            prior_state = run_request.get("state") or {}
            current_index = run_request.get("currentIndex", 0)
            intra_answer = is_answer_turn(prior_state, current_index)
            direct_answer = bool(
                turn.assignment.get("consultation") and turn.assignment.get("delegatedByAgentId")
            )
            requester = None
            if direct_answer:
                requester = turn.assignment.get("consultationRequesterWorkItemId")
            elif intra_answer:
                resume_idx = prior_state.get(QUESTION_RESUME)
                if isinstance(resume_idx, int) and 0 <= resume_idx < len(run_request["assignments"]):
                    target = run_request["assignments"][resume_idx]
                    requester = target.get("workItemId") or target["assignmentId"]
            question_id = (
                turn.assignment.get("consultationQuestionId")
                or (prior_state.get(QUESTION_ID) if intra_answer else None)
            )
            next_state = record_work_result(
                next_state,
                turn.assignment,
                effective.work_result,
                completed=decision.succeeded and not result_requires_attention(run_request, reason),
                answering=intra_answer or direct_answer,
                requester=requester,
                question_id=question_id,
            )
        return next_state

    def _fail_after_turn(
        self,
        run_request: dict[str, Any],
        terminal_claim_id: str,
        next_state: dict[str, Any],
        outcome: str,
        assignment: dict[str, Any],
        controller: Any,
        session_before: dict[str, Any],
    ) -> None:
        """Repair, continue past, or fail the round after a member's turn failed."""
        agent_label = _agent_label(assignment)
        if self._send_back_for_repair(
            run_request, terminal_claim_id, next_state, outcome, agent_label
        ):
            return
        if self._continue_after_non_action_failure(
            run_request, terminal_claim_id, next_state, outcome, agent_label,
            assignment.get("mode") or "action",
        ):
            return
        if session_before.get("status") != "failed":
            controller.fail_session(run_request["sessionId"], outcome, hydrate=False)
        self.daemon_store.update_run_request_if_claimed(
            run_request["id"],
            TERMINAL_CLAIM_ID_STATE_KEY,
            terminal_claim_id,
            {"status": "failed", "state": next_state, "error": outcome},
        )
        self.update_status(
            run_request["nodeId"], {"status": "ready", "lastError": outcome}
        )

    def _advance_after_completed_turn(
        self,
        run_request: dict[str, Any],
        terminal_claim_id: str,
        controller: Any,
        assignment: dict[str, Any],
        decision: CompletedTurn,
        next_state: dict[str, Any],
    ) -> None:
        if decision.uses_work_protocol:
            prior_state = run_request.get("state") or {}
            open_qid = assignment.get("consultationQuestionId") or prior_state.get(QUESTION_ID)
            assignments, next_index, next_state = self._apply_work_transition(
                run_request, controller, assignment, decision.work_result, next_state
            )
            if (
                open_qid
                and (assignment.get("consultation") or is_answer_turn(prior_state, run_request.get("currentIndex", 0)))
                and any(
                    isinstance(entry, dict)
                    and entry.get("questionId") == open_qid
                    and entry.get("status") == "answered"
                    and not entry.get("answerRunId")
                    for entry in (next_state.get(QUESTION_LOG) or [])
                )
            ):
                next_state = resolve_question_entry(
                    next_state,
                    open_qid,
                    status="answered",
                    answer_run_id=run_request.get("currentRunId"),
                )
        else:
            assignments = run_request["assignments"]
            next_index, next_state = self._next_index_after_success(
                run_request, without_report_reminder(next_state)
            )
        if next_index >= len(assignments) and (next_state.get(COLLABORATION_MANIFEST_STATE_KEY) or {}).get("goalMode"):
            assignments, next_index, next_state = goal_transition(
                assignments, next_state, int(time.time() * 1000)
            )
            if next_index == 0:
                controller.record_collaboration_round_started(
                    run_request["sessionId"], next_state[COLLABORATION_MANIFEST_STATE_KEY], hydrate=False
                )
        updated = self.daemon_store.update_run_request_if_claimed(
            run_request["id"],
            TERMINAL_CLAIM_ID_STATE_KEY,
            terminal_claim_id,
            {**advanced_run_cursor(next_index, next_state), "assignments": assignments},
        )
        if not updated:
            return
        self._follow_up_run_request(updated)


def _with_verification(
    decision: CompletedTurn, result: dict[str, Any] | None, assignments: list[dict[str, Any]],
) -> CompletedTurn:
    if result is None or result["status"] == "passed" or is_question(decision.round_result):
        return decision
    if result["status"] == "failed":
        target = assignments[0]
        note = f"Required check failed for {result['candidateCommit']}. {result['output']}"[:1000]
        work = {"status": "continue", "evidence": [note], "note": note, "findings": [
            {"workItemId": target.get("workItemId") or target["assignmentId"], "note": note, "verificationFailure": True},
            *(decision.work_result or {}).get("findings", []),
        ]}
    else:
        note = f"Required check could not run. {result['output']}"[:1000]
        work = {"status": "blocked", "evidence": [note], "note": note}
    return replace(decision, uses_work_protocol=True, work_result=work,
                   round_result={"status": "blocked", "note": note})


def _with_next_steps(
    state: dict[str, Any], event: dict[str, Any], succeeded: bool
) -> dict[str, Any]:
    """Keep only the latest successful turn's suggestions: an earlier member's
    next step is stale once a later one has spoken."""
    steps = sanitize_next_steps(event.get("nextSteps")) if succeeded else []
    if steps:
        return {**state, NEXT_STEPS_STATE_KEY: steps}
    return {key: value for key, value in state.items() if key != NEXT_STEPS_STATE_KEY}
