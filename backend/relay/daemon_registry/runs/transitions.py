"""Applying collaboration policy after a turn: work transitions, lead plans, context suggestions, project setup results, and repairs.

A mixin of ``DaemonNodeRegistry``: it shares the registry's state and locks
(declared on ``RegistryState``) and is not used on its own.
"""

from __future__ import annotations

from dataclasses import replace
from typing import Any
from loguru import logger
from ...collaboration.models import (
    COLLABORATION_MANIFEST_STATE_KEY,
    RUNTIME_FAILURE_HANDOFF,
)
from ...collaboration.work import (
    MAX_CONSULTATIONS,
    PLAN_OMISSIONS,
    QUESTION_COUNT,
    QUESTION_ID,
    QUESTION_NOTE,
    QUESTION_REFUSAL,
    WORK_PLAN_ERROR,
    compile_proposed_plan,
    consultation_prompt,
    question_id_for,
    record_question_entry,
)
from ...collaboration.policy import (
    REPAIR_COUNT_STATE_KEY,
    ROUND_RESULT_REJECTED_STATE_KEY,
    ROUND_RESULT_STATE_KEY,
    advance_after_success,
    allows_runtime_failure_handoff,
    select_handoff_target,
    decide_failure,
    next_work_transition,
    refused_plan_state,
)
from ...core.ids import now_iso
from ...core.model_policy import supports_assignment_effort
from ...core.role_charters import role_charter
from ...projects.context import (
    context_suggestions_from_run,
    merge_context_suggestions,
)
from ...collaboration.manifest import compile_assignment_work_graph, create_round_manifest
from ...collaboration.delegation import DELEGATION_REFUSAL, compile_consultation, compile_delegation
from ...core.daemon_capabilities import (
    DAEMON_CAPABILITY_AGENT_MODEL,
    DAEMON_CAPABILITY_REASONING_EFFORT,
    DAEMON_CAPABILITY_HANDOFF_VALIDATION,
    DAEMON_CAPABILITY_RELAY_THREAD_RECORDS,
    has_capability,
)
from ...core.project_roles import project_member_ids
from ...core.thread_attachments import IMAGE_ATTACHMENT_AGENTS
from ...projects.setup_result import completed_setup
from ...sessions.controller import SessionController
from ...sessions.handoff_context import capture_handoff_context
from .run_cursor import advanced_run_cursor
from .finalization import session_already_terminal
from .. import config
from ..records import (
    TERMINAL_CLAIM_ID_STATE_KEY,
    is_human_started_round,
)
from ..state import RegistryState


class RunTransitionMixin(RegistryState):
    def _runtime_handoff_target(
        self, run_request: dict[str, Any], assignment: dict[str, Any],
        sandbox: dict[str, Any], session: dict[str, Any],
    ) -> dict[str, Any] | None:
        if (
            (run_request["state"].get(COLLABORATION_MANIFEST_STATE_KEY) or {}).get("goalMode")
            or not self.runtime_handoff_candidates
            or not allows_runtime_failure_handoff(run_request, session)
            or not session.get("ownerUserId")
            or not has_capability(sandbox, DAEMON_CAPABILITY_HANDOFF_VALIDATION)
            or not has_capability(sandbox, DAEMON_CAPABILITY_RELAY_THREAD_RECORDS)
        ):
            return None
        state = run_request.get("state") or {}
        manifest = state.get(COLLABORATION_MANIFEST_STATE_KEY) or {}
        project = manifest.get("projectSnapshot") or assignment.get("projectSnapshot")
        project_id = (project or {}).get("projectId")
        if session.get("projectId") and session["projectId"] != project_id:
            return None
        candidates = self.runtime_handoff_candidates(
            {**assignment, "daemonNodeId": run_request["nodeId"]}, session["ownerUserId"], project_id,
        )
        if project:
            members = project_member_ids(project)
            if run_request.get("taskId") and project.get("botAgentId"):
                members.discard(project["botAgentId"])
            candidates = [target for target in candidates if target["agentId"] in members]
        if state.get("input_attachments"):
            candidates = [target for target in candidates if target["executorKind"] in IMAGE_ATTACHMENT_AGENTS]
        if not has_capability(sandbox, DAEMON_CAPABILITY_AGENT_MODEL):
            candidates = [target for target in candidates if not target.get("agentModel")]
        if not has_capability(sandbox, DAEMON_CAPABILITY_REASONING_EFFORT):
            candidates = [target for target in candidates if not target.get("agentReasoningEffort")]
        else:
            candidates = [target for target in candidates if supports_assignment_effort(sandbox, target)]
        return select_handoff_target(assignment, candidates)

    def _handoff_after_runtime_failure(
        self, run_request: dict[str, Any], terminal_claim_id: str, state: dict[str, Any],
        source: dict[str, Any], target: dict[str, Any], event: dict[str, Any], controller: SessionController,
    ) -> bool:
        """Commit the successor assignment and its handoff together before delivery."""
        session_id = run_request["sessionId"]
        parent = state.get(COLLABORATION_MANIFEST_STATE_KEY) or {}
        project = parent.get("projectSnapshot") or source.get("projectSnapshot")
        round_id = f"round_handoff_{run_request['currentRunId']}"
        # A standalone assignment can carry a narrower brief than the thread goal.
        # Project instructions belong to the original member and must stay there.
        objective = source.get("workObjective")
        if not project and objective and objective != role_charter(source.get("role"), source.get("roleLevel")):
            target = {**target, "brief": f"{target['brief']}\n\n{objective}"}
        target = {
            **target,
            **{key: source[key] for key in ("acceptanceCriteria", "expectedOutputs") if key in source},
            "assignmentId": f"{round_id}_1",
        }
        assignments = compile_assignment_work_graph([target], purpose="accomplish", team_snapshot=None)
        task_id = run_request.get("taskId")
        with self.store.mutation_scope(session_id):
            session = self.store.get_session_for_handoff(session_id)
            if session_already_terminal(session):
                self._finalize_for_terminal_session(
                    run_request, event, terminal_claim_id, session, controller,
                )
                return True
            task = self.task_store.get_task_record(task_id) if task_id and self.task_store else None
            try:
                context = capture_handoff_context(
                    session, assignments[0],
                    "The previous Agent's run failed. Check the shared workspace and continue the original request.",
                    self.store, task=task, request_objective=run_request["taskGoal"],
                )
            except ValueError as error:
                logger.info("Could not capture automatic handoff context", session_id=session_id, reason=str(error))
                return False
            manifest = create_round_manifest(
                source=RUNTIME_FAILURE_HANDOFF, purpose="accomplish",
                address={"kind": "members", "agentIds": [target["agentId"]]}, assignments=assignments,
                team_snapshot=None, project_snapshot=project, collaboration_id=parent.get("collaborationId"),
                round_id=round_id,
            )
            manifest.update({
                "parentRoundId": parent.get("roundId"),
                "humanStarted": is_human_started_round(parent),
                "workScope": {"kind": "task", "taskId": task_id} if task_id else {"kind": "thread"},
                "handoffContext": {**context, "sourceAgentId": source["agentId"]},
            })
            state = {key: value for key, value in state.items()
                     if key not in (ROUND_RESULT_STATE_KEY, ROUND_RESULT_REJECTED_STATE_KEY, DELEGATION_REFUSAL)}
            state[COLLABORATION_MANIFEST_STATE_KEY] = manifest
            updated = self.daemon_store.update_run_request_if_claimed(
                run_request["id"], TERMINAL_CLAIM_ID_STATE_KEY, terminal_claim_id,
                {**advanced_run_cursor(0, state), "assignments": assignments},
            )
            if updated:
                controller.record_collaboration_round_started(session_id, manifest, hydrate=False)
                if run_request.get("currentRunId"):
                    controller.record_agent_stream_rewound(
                        session_id,
                        run_request["currentRunId"],
                        reason="runtime_handoff",
                    )
        if updated:
            self._follow_up_run_request(updated)
        return True

    def _apply_work_transition(
        self,
        run_request: dict[str, Any],
        controller: Any,
        assignment: dict[str, Any],
        work_result: Any,
        next_state: dict[str, Any],
    ) -> tuple[list[dict[str, Any]], int, dict[str, Any]]:
        """Apply the work protocol's transition, adopting a lead plan if it carries one."""
        assignments = run_request["assignments"]
        if work_result and work_result.get("delegation") and not assignment.get("delegatedByAgentId"):
            return self._adopt_direct_delegation(run_request, controller, work_result["delegation"], next_state)
        direct_question = _direct_consultation_question(assignment, work_result, next_state)
        if direct_question is not None:
            return self._adopt_direct_consultation(run_request, controller, direct_question, next_state)
        transition = next_work_transition(run_request, assignment, work_result, next_state)
        next_state = transition.state
        if transition.plan is not None:
            assignments, next_state = self._adopt_lead_plan(
                run_request, controller, assignments, transition.plan, next_state
            )
            if WORK_PLAN_ERROR in next_state:
                transition = replace(transition, next_index=None)
            elif PLAN_OMISSIONS in next_state:
                transition = replace(transition, next_index=0)
        next_index = (
            len(assignments) if transition.next_index is None else transition.next_index
        )
        return assignments, next_index, next_state

    def _adopt_direct_delegation(
        self, run_request: dict[str, Any], controller: Any, proposal: Any, state: dict[str, Any],
    ) -> tuple[list[dict[str, Any]], int, dict[str, Any]]:
        assignments = run_request["assignments"]
        index = run_request.get("currentIndex", 0)
        parent = state.get(COLLABORATION_MANIFEST_STATE_KEY) or {}
        try:
            if state.get(DELEGATION_REFUSAL) and parent.get("botDirectDelegation"):
                raise ValueError(state[DELEGATION_REFUSAL])
            planned, receipt = compile_delegation(assignments, index, proposal, parent.get("delegationCandidates") or [], manifest=parent)
            if not self.logical_assignment_validator:
                raise ValueError("Delegation requires logical agent validation.")
            self.logical_assignment_validator(planned[index + 1])
        except ValueError as error:
            if not state.get(DELEGATION_REFUSAL):
                retry = {key: value for key, value in state.items() if key != ROUND_RESULT_STATE_KEY}
                return assignments, index, {**retry, DELEGATION_REFUSAL: str(error)}
            return assignments, len(assignments), {**state, WORK_PLAN_ERROR: str(error)}
        planned = compile_assignment_work_graph(planned, purpose="accomplish", team_snapshot=None)
        manifest = {
            **create_round_manifest(
                source="direct_delegation", purpose="accomplish", address=parent.get("address") or {"kind": "room"},
                assignments=planned, team_snapshot=None, project_snapshot=parent.get("projectSnapshot"),
                collaboration_id=parent.get("collaborationId"), round_id=f"round_{receipt['id']}",
            ),
            "parentRoundId": parent.get("roundId"), "workScope": parent.get("workScope", {"kind": "thread"}),
            "humanStarted": is_human_started_round(parent), "delegation": receipt,
            **({"botDirectDelegation": True} if parent.get("botDirectDelegation") else {}),
            **({"taskAdvisor": parent["taskAdvisor"]} if parent.get("taskAdvisor") else {}),
            "delegationCandidates": parent.get("delegationCandidates") or [],
        }
        if parent.get("goalMode"):
            manifest["goalMode"] = parent["goalMode"]
        controller.record_collaboration_round_started(run_request["sessionId"], manifest)
        next_state = {key: value for key, value in state.items() if key != ROUND_RESULT_STATE_KEY}
        return planned, index + 1, {**next_state, COLLABORATION_MANIFEST_STATE_KEY: manifest}

    def _adopt_direct_consultation(
        self, run_request: dict[str, Any], controller: Any, message: dict[str, Any], state: dict[str, Any],
    ) -> tuple[list[dict[str, Any]], int, dict[str, Any]]:
        assignments = run_request["assignments"]
        index = run_request.get("currentIndex", 0)
        assignment = assignments[index]
        parent = state.get(COLLABORATION_MANIFEST_STATE_KEY) or {}
        requester_work_item = assignment.get("workItemId") or assignment["assignmentId"]
        target_agent_id = message.get("toAgentId") or ""
        question_count = int(state.get(QUESTION_COUNT) or 0)
        question_id = message.get("questionId") or question_id_for(
            assignment["assignmentId"], question_count + 1, target_agent_id, message["text"]
        )
        base_entry = {
            "questionId": question_id,
            "fromWorkItemId": requester_work_item,
            "fromAgentId": assignment.get("agentId"),
            "toWorkItemId": None,
            "toAgentId": target_agent_id or None,
            "question": message["text"][:500],
        }
        if question_count >= MAX_CONSULTATIONS:
            refused = record_question_entry(
                state, {**base_entry, "status": "refused", "reason": "consultation_limit_exceeded"}
            )
            return assignments, len(assignments), {
                **refused,
                WORK_PLAN_ERROR: (
                    f"Consultation limit reached ({MAX_CONSULTATIONS} of {MAX_CONSULTATIONS}). "
                    "Resolve the question directly or request human input."
                ),
            }
        if state.get(QUESTION_REFUSAL):
            refused = record_question_entry(
                state, {**base_entry, "status": "refused", "reason": "consultation_already_refused"}
            )
            return assignments, len(assignments), {**refused, WORK_PLAN_ERROR: state[QUESTION_REFUSAL]}
        try:
            candidates = list(parent.get("delegationCandidates") or [])
            if run_request.get("taskId") and parent.get("taskAdvisor"):
                candidates.append(parent["taskAdvisor"])
            planned, receipt = compile_consultation(
                assignments,
                index,
                message,
                candidates,
                question_id=question_id,
                question_count=question_count,
                max_consultations=MAX_CONSULTATIONS,
            )
            if not self.logical_assignment_validator:
                raise ValueError("Consultation requires logical agent validation.")
            self.logical_assignment_validator({**planned[index + 1], "_sessionId": run_request["sessionId"]})
        except ValueError as error:
            refused = record_question_entry(
                state, {**base_entry, "status": "refused", "reason": str(error)[:500]}
            )
            retry = {key: value for key, value in refused.items() if key != ROUND_RESULT_STATE_KEY}
            return assignments, index, {**retry, QUESTION_REFUSAL: str(error)}
        planned = compile_assignment_work_graph(planned, purpose="accomplish", team_snapshot=None)
        manifest = {
            **create_round_manifest(
                source="direct_consultation",
                purpose="accomplish",
                address=parent.get("address") or {"kind": "room"},
                assignments=planned,
                team_snapshot=None,
                project_snapshot=parent.get("projectSnapshot"),
                collaboration_id=parent.get("collaborationId"),
                round_id=f"round_{receipt['id']}",
            ),
            "parentRoundId": parent.get("roundId"),
            "workScope": parent.get("workScope", {"kind": "thread"}),
            "humanStarted": is_human_started_round(parent),
            "consultation": receipt,
            **({"botDirectDelegation": True} if parent.get("botDirectDelegation") else {}),
            **({"taskAdvisor": parent["taskAdvisor"]} if parent.get("taskAdvisor") else {}),
            "delegationCandidates": parent.get("delegationCandidates") or [],
        }
        if parent.get("goalMode"):
            manifest["goalMode"] = parent["goalMode"]
        controller.record_collaboration_round_started(run_request["sessionId"], manifest)
        next_state = {key: value for key, value in state.items() if key != ROUND_RESULT_STATE_KEY}
        next_state = record_question_entry(
            next_state,
            {
                **base_entry,
                "toWorkItemId": receipt["childAssignmentId"],
                "toAgentId": receipt["targetAgentId"],
                "status": "open",
            },
        )
        return planned, index + 1, {
            **next_state,
            COLLABORATION_MANIFEST_STATE_KEY: manifest,
            QUESTION_COUNT: question_count + 1,
            QUESTION_ID: question_id,
            QUESTION_NOTE: consultation_prompt(requester_work_item, question_id, message["text"]),
        }

    @staticmethod
    def _adopt_lead_plan(
        run_request: dict[str, Any],
        controller: Any,
        assignments: list[dict[str, Any]],
        plan: list[Any],
        next_state: dict[str, Any],
    ) -> tuple[list[dict[str, Any]], dict[str, Any]]:
        """Compile the coordinator's plan into the round, or record why it was refused."""

        parent = next_state.get(COLLABORATION_MANIFEST_STATE_KEY) or {}
        parent_round_id = parent.get("roundId") or run_request["id"]
        try:
            planned = compile_assignment_work_graph(
                compile_proposed_plan(assignments, plan, parent_round_id),
                purpose="accomplish",
                team_snapshot=parent.get("teamSnapshot"),
            )
        except ValueError as error:
            return assignments, refused_plan_state(next_state, error)
        next_state = {key: value for key, value in next_state.items() if key != PLAN_OMISSIONS}
        manifest = {
            **create_round_manifest(
                source="lead_plan",
                purpose="accomplish",
                address=parent.get("address") or {"kind": "room"},
                assignments=planned,
                team_snapshot=parent.get("teamSnapshot"),
                project_snapshot=parent.get("projectSnapshot"),
                collaboration_id=parent.get("collaborationId"),
                round_id=f"{parent_round_id}_plan",
            ),
            "parentRoundId": parent.get("roundId"),
            "workScope": parent.get("workScope", {"kind": "thread"}),
            # The plan replaces the manifest; keep who started the round, or a
            # person's round would spend the unattended continuation budget.
            "humanStarted": is_human_started_round(parent),
        }
        if parent.get("goalMode"):
            manifest["goalMode"] = parent["goalMode"]
        controller.record_collaboration_round_started(run_request["sessionId"], manifest)
        return planned, {**next_state, COLLABORATION_MANIFEST_STATE_KEY: manifest}

    def _record_context_suggestions(
        self,
        run_request: dict[str, Any],
        event: dict[str, Any],
        assignment: dict[str, Any],
    ) -> None:
        """Keep the context lines a project run proposed for its owner to review."""
        reported = (event.get("roundResult") or {}).get("contextSuggestions")
        manifest = (run_request.get("state") or {}).get(
            COLLABORATION_MANIFEST_STATE_KEY
        ) or {}
        project_id = (manifest.get("projectSnapshot") or {}).get("projectId")
        if not reported or not project_id or manifest.get("projectSetup") or not self.project_store:
            return
        incoming = context_suggestions_from_run(
            reported,
            thread_id=run_request["sessionId"],
            run_id=event["runId"],
            agent_id=assignment.get("agentId"),
            created_at=now_iso(),
        )
        if not incoming:
            return
        try:
            self.project_store.add_context_suggestions(
                project_id,
                lambda latest: merge_context_suggestions(
                    latest.get("contextSuggestions"), incoming, latest.get("context") or ""
                ),
            )
        except Exception:  # noqa: BLE001 - best-effort side effect; logged, retried by the next pass
            # Advice is optional; the run's completion must not depend on it.
            logger.exception(
                "Could not record project context suggestions",
                project_id=project_id,
                run_id=event.get("runId"),
            )

    def _record_project_setup_result(
        self, run_request: dict[str, Any], event: dict[str, Any]
    ) -> None:
        """Fold a finished setup round's proposal into its project.

        Recorded for every terminal outcome so a failed or stopped draft
        never leaves the project waiting on a setup that will not come.
        """
        manifest = (run_request.get("state") or {}).get(
            COLLABORATION_MANIFEST_STATE_KEY
        ) or {}
        project_id = (manifest.get("projectSnapshot") or {}).get("projectId")
        if not manifest.get("projectSetup") or not project_id or not self.project_store:
            return

        exit_code = (
            event.get("exitCode", 0)
            if event["type"] == "run.completed"
            else event.get("exitCode") or 1
        )

        def change(project: dict[str, Any]) -> dict[str, Any] | None:
            current = project.get("setup") or {}
            draft_id = manifest["projectSetup"].get("draftId")
            if current.get("draftId") != draft_id:
                return None
            if current.get("threadId") not in (None, run_request["sessionId"]):
                return None
            updated = completed_setup(
                current, event.get("projectSetup"), exit_code=exit_code
            )
            return {**updated, "threadId": run_request["sessionId"]} if updated else None

        try:
            self.project_store.mutate_setup(project_id, change)
        except Exception:  # noqa: BLE001 - best-effort side effect; logged, retried by the next pass
            # The run's own completion must not fail because its project
            # moved on; the setup panel still reads the thread's status.
            logger.exception(
                "Could not record project setup result",
                project_id=project_id,
                run_id=event.get("runId"),
            )

    def _send_back_for_repair(
        self,
        run_request: dict[str, Any],
        terminal_claim_id: str,
        next_state: dict[str, Any],
        outcome: str,
        agent_label: str,
    ) -> bool:
        """Give the lead a turn to fix a teammate's failure. True if it was sent.

        A failed member used to end the whole run, discarding the work every
        earlier member already committed to the shared workspace. The lead owns
        the task, so it gets a bounded chance to repair. Every member then
        revalidates its contribution against the repaired workspace.
        """
        decision = decide_failure(
            run_request,
            next_state,
            outcome=outcome,
            agent_label=agent_label,
            mode=(
                run_request["assignments"][run_request.get("currentIndex", 0)].get(
                    "mode"
                )
                or "action"
            ),
            max_runtime_repairs=config.DAEMON_RUN_MAX_REPAIRS,
        )
        if decision.kind != "repair" or decision.next_index is None:
            return False
        updated = self.daemon_store.update_run_request_if_claimed(
            run_request["id"],
            TERMINAL_CLAIM_ID_STATE_KEY,
            terminal_claim_id,
            advanced_run_cursor(decision.next_index, decision.state),
        )
        if not updated:
            return False
        logger.info(
            "Sending the lead back to repair a failed teammate",
            request_id=run_request["id"],
            session_id=run_request["sessionId"],
            failed_index=run_request.get("currentIndex", 0),
            repair=decision.state[REPAIR_COUNT_STATE_KEY],
        )
        self._follow_up_run_request(updated)
        return True

    def _next_index_after_success(
        self, run_request: dict[str, Any], next_state: dict[str, Any]
    ) -> tuple[int, dict[str, Any]]:
        """Advance one step, or resume at the member whose failure was repaired."""
        return advance_after_success(run_request, next_state)

    def _continue_after_non_action_failure(
        self,
        run_request: dict[str, Any],
        terminal_claim_id: str,
        next_state: dict[str, Any],
        outcome: str,
        agent_label: str,
        mode: str,
    ) -> bool:
        """Keep collecting discussion/review results after one member fails."""
        decision = decide_failure(
            run_request,
            next_state,
            outcome=outcome,
            agent_label=agent_label,
            mode=mode,
            max_runtime_repairs=config.DAEMON_RUN_MAX_REPAIRS,
        )
        if decision.kind != "continue" or decision.next_index is None:
            return False
        updated = self.daemon_store.update_run_request_if_claimed(
            run_request["id"],
            TERMINAL_CLAIM_ID_STATE_KEY,
            terminal_claim_id,
            advanced_run_cursor(decision.next_index, decision.state),
        )
        if not updated:
            return False
        self._follow_up_run_request(
            updated, "The round completed with one or more participant failures."
        )
        return True


def _direct_consultation_question(
    assignment: dict[str, Any], work_result: Any, state: dict[str, Any],
) -> dict[str, Any] | None:
    if (
        not isinstance(work_result, dict)
        or work_result.get("status") not in ("continue", "blocked")
        or assignment.get("delegatedByAgentId")
        or assignment.get("mode", "action") != "action"
        or assignment.get("teamSnapshot")
        or (assignment.get("projectSnapshot") or {}).get("collaborationStyle")
    ):
        return None
    for message in work_result.get("messages") or []:
        if (
            isinstance(message, dict)
            and message.get("kind") == "question"
            and message.get("toAgentId")
            and not message.get("toWorkItemId")
        ):
            return message
    # A continuing Agent can report a blocker without knowing the Bot's ID.
    # Never intercept a human wait, a targeted message or a repeat blocker.
    advisor = (state.get(COLLABORATION_MANIFEST_STATE_KEY) or {}).get("taskAdvisor")
    if (advisor and work_result["status"] == "continue" and not state.get(QUESTION_COUNT)
            and not state.get(QUESTION_REFUSAL)):
        for item in work_result.get("messages") or []:
            if (isinstance(item, dict) and item.get("kind") == "blocker" and item.get("text")
                    and not item.get("toWorkItemId") and not item.get("toAgentId")):
                return {"kind": "question", "toAgentId": advisor["agentId"], "text": item["text"]}
    return None
