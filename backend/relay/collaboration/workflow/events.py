"""Pure reducers for the internal workflow snapshot and gate event ledger.

The owner-session staging API freezes a run through the registry.
These reducers project gate, result and recovery events; none enqueue commands or
release execution reservations. The execution adapter must perform live
Project/Placement checks before delivery. The owner id here is an audit
invariant, never an authentication mechanism.

SessionEventRows applies these reducers while holding the database row lock.
Raising on a stale revision rolls back both the event and its projection, so two
replicas cannot both decide the same gate. Replaying the accepted event log uses
the same checks; no process-local approval state is needed.
"""
from __future__ import annotations

from copy import deepcopy
from typing import Any

from ...core.model_policy import assignment_model_policy, normalize_model_policy
from ...core.next_steps import sanitize_next_steps
from ...core.team_workflows import AI_ACCEPTANCE_PREFIX, REVIEW_VERDICT
from ...core.workflows import snapshot_team_id, workflow_thread_matches_snapshot
from .attempts import renew_workflow_step, retry_workflow_assignment
from .compilation import workflow_work_graph
from .continuation import continue_step, validate_continuation_decision
from .parallel import (
    apply_parallel_delivery, parallel_attempt_index, parallel_result, parallel_workflow_inputs, parallel_workflow_run,
    project_parallel_workflow, recover_parallel_step,
)
from .results import workflow_answer_text, workflow_review_result, workflow_step_result


def is_ai_acceptance_run(run: dict[str, Any]) -> bool:
    return (run["teamSnapshot"].get("workflowId") or "").startswith(AI_ACCEPTANCE_PREFIX)


def active_workflow_run(session: dict[str, Any]) -> dict[str, Any] | None:
    """The thread's current workflow run.

    A thread can hold several runs — a Task's workflow started again continues
    in its own thread — but only the newest is ever live: a run starts only
    once every earlier one has settled.
    """
    runs = session.get("workflowRuns") or []
    active_id = session.get("activeWorkflowRunId")
    return next(
        (run for run in reversed(runs) if run.get("workflowRunId") == active_id),
        runs[-1] if runs else None,
    )


def current_workflow_run(session: dict[str, Any]) -> dict[str, Any]:
    """The active run of a thread that must hold one."""
    run = active_workflow_run(session)
    if run is None:
        raise ValueError("workflow_run_missing")
    return run


def _assert_session_open(session: dict[str, Any], event: dict[str, Any]) -> None:
    if event.get("sessionId") != session["id"]:
        raise ValueError("workflow_session_mismatch")
    if session.get("deletionRequestedAt") or session.get("status") in (
        "completed", "failed", "cancelled",
    ):
        raise ValueError("workflow_session_closed")


def apply_workflow_started(session: dict[str, Any], event: dict[str, Any]) -> None:
    """Freeze a validated full sequence; a first-step gate starts closed."""
    _assert_session_open(session, event)
    assignments = event.get("assignments")
    if not isinstance(assignments, list) or not assignments or not all(
        isinstance(item, dict) for item in assignments
    ):
        raise ValueError("workflow_assignments_required")
    snapshot = assignments[0].get("teamSnapshot")
    if not isinstance(snapshot, dict):
        raise ValueError("workflow_snapshot_required")
    standalone = (snapshot.get('workflowRecordVersion') == 1 and not snapshot.get('projectId')
                  and not snapshot.get('ownerTeamId') and snapshot_team_id(snapshot) is None
                  and session.get('workspaceLayout') == 'task' and session.get('workspaceSubpath'))
    if (
        not session.get("ownerUserId")
        or not session.get("computerId")
        or (not standalone and not session.get("projectId"))
        or not workflow_thread_matches_snapshot(session, snapshot)
    ):
        raise ValueError("workflow_scope_mismatch")
    assignments = workflow_work_graph(assignments, team_snapshot=snapshot)
    if any(item["workflowAttempt"] != 1 for item in assignments):
        raise ValueError("workflow_initial_attempt_invalid")
    run_id = assignments[0]["workflowRunId"]
    runs = session.get("workflowRuns") or []
    if any(run["workflowRunId"] == run_id for run in runs):
        raise ValueError("workflow_run_exists")
    if any(run["status"] not in ("completed", "cancelled") for run in runs):
        raise ValueError("workflow_run_in_flight")
    steps = snapshot["workflowSteps"]
    positions = {step["id"]: index for index, step in enumerate(steps)}
    loop = next((
        {"startIndex": positions[repeat["fromStepId"]], "reviewIndex": index,
         "maxIterations": repeat["maxIterations"], "iteration": 1}
        for index, step in enumerate(steps) if (repeat := step.get("repeatOnChanges"))
    ), None)
    run = {
        "workflowRunId": run_id, "teamSnapshot": deepcopy(snapshot),
        **({"workflowSnapshot": deepcopy(snapshot)} if snapshot.get("workflowRecordVersion") == 1 else {}),
        "assignments": assignments, "currentIndex": 0, "revision": 0,
        "status": "awaiting_approval" if assignments[0]["awaitApproval"] else "ready",
        "gateDecisions": [], "startedAt": event["timestamp"],
        **({"projectSnapshot": deepcopy(event["projectSnapshot"])} if event.get("projectSnapshot") else {}),
        **({"taskId": event["taskId"]} if event.get("taskId") else {}),
        **({"loop": loop} if loop else {}),
        # A later run in the same thread may carry a re-worded Task goal; the
        # first run's goal is the thread's own.
        **({"taskGoal": event["taskGoal"]} if isinstance(event.get("taskGoal"), str) else {}),
    }
    if parallel_workflow_run(assignments):
        run["parallelSteps"] = {item["workflowStepId"]: "pending" for item in assignments}
        project_parallel_workflow(run)
    session["workflowRuns"] = [*runs, run]
    session["activeWorkflowRunId"] = run_id


def apply_workflow_gate_decided(session: dict[str, Any], event: dict[str, Any]) -> None:
    """Record one current-attempt gate answer; rejection does not skip work."""
    _assert_session_open(session, event)
    run_id = event.get("workflowRunId")
    if not run_id or session.get("activeWorkflowRunId") != run_id:
        raise ValueError("workflow_run_mismatch")
    runs = session.get("workflowRuns") or []
    current = next((run for run in runs if run["workflowRunId"] == run_id), None)
    if current is None:
        raise ValueError("workflow_run_missing")
    if type(event.get("expectedRevision")) is not int or event["expectedRevision"] != current["revision"]:
        raise ValueError("workflow_stale_revision")
    index = parallel_attempt_index(current, event) if "parallelSteps" in current else current["currentIndex"]
    step_status = current.get("parallelSteps", {}).get(current["assignments"][index]["workflowStepId"], current["status"])
    if step_status != "awaiting_approval":
        raise ValueError("workflow_gate_closed")
    assignment = current["assignments"][index]
    for key in ("workflowStepId", "workflowAttempt", "assignmentId"):
        if type(event.get(key)) is not type(assignment[key]) or event.get(key) != assignment[key]:
            raise ValueError("workflow_attempt_mismatch")
    if not event.get("actorUserId") or event["actorUserId"] != session.get("ownerUserId"):
        raise ValueError("workflow_owner_required")
    if event.get("kind") not in ("approve", "reject"):
        raise ValueError("workflow_gate_decision_invalid")
    updated = deepcopy(current)
    updated["status"] = "ready" if event["kind"] == "approve" else "blocked"
    if "parallelSteps" in updated:
        updated["parallelSteps"][assignment["workflowStepId"]] = updated["status"]
        project_parallel_workflow(updated)
    updated["revision"] += 1
    updated["gateDecisions"].append(deepcopy(event))
    session["workflowRuns"] = [updated if run is current else run for run in runs]


def current_workflow_attempt(session: dict[str, Any], event: dict[str, Any]) -> dict[str, Any]:
    """Fence every transition by revision and the current frozen attempt."""
    _assert_session_open(session, event)
    run_id = event.get("workflowRunId")
    current = next((run for run in session.get("workflowRuns", [])
                    if run["workflowRunId"] == run_id), None)
    if not current or session.get("activeWorkflowRunId") != run_id:
        raise ValueError("workflow_run_mismatch")
    if type(event.get("expectedRevision")) is not int or event["expectedRevision"] != current["revision"]:
        raise ValueError("workflow_stale_revision")
    index = parallel_attempt_index(current, event) if "parallelSteps" in current else current["currentIndex"]
    assignment = current["assignments"][index]
    for key in ("workflowStepId", "workflowAttempt", "assignmentId"):
        if type(event.get(key)) is not type(assignment[key]) or event.get(key) != assignment[key]:
            raise ValueError("workflow_attempt_mismatch")
    return current


_RETRYABLE_FAILURES = frozenset({
    "workflow_execution_failed", "workflow_result_missing", "workflow_result_invalid",
    "workflow_result_incomplete", "workflow_result_wrong_run", "workflow_evidence_required",
    "workflow_outputs_required", "workflow_outputs_too_large", "workflow_review_verdict_required",
    "workflow_review_feedback_required",
})


def _retry_failed_step(run: dict[str, Any], index: int, evidence: dict[str, Any]) -> bool:
    """One chain of consecutive failures, independent of review iterations and owner retries."""
    step = run["assignments"][index]
    limit = step.get("maxRetries", 0)
    results = run["attemptResults"]
    failure = results[-1]
    if not limit or not failure.get("observedExit") or failure.get("reason") not in _RETRYABLE_FAILURES:
        return False
    # A failed process exits before verification. Once the check may have run, require owner review.
    if step.get("verificationCheck") and (not evidence.get("exitCode") or evidence.get("verificationResult") is not None):
        return False
    previous = next((item for item in reversed(results[:-1])
                     if item["workflowStepId"] == step["workflowStepId"]), None)
    used = previous.get("autoRetry", 0) if previous and previous["workflowAttempt"] + 1 == step["workflowAttempt"] else 0
    if used >= limit:
        return False
    failure["autoRetry"] = used + 1
    renew_workflow_step(run, index)
    return True


def apply_workflow_step_finished(session: dict[str, Any], event: dict[str, Any]) -> None:
    current = current_workflow_attempt(session, event)
    parallel = "parallelSteps" in current
    index = parallel_attempt_index(current, event) if parallel else current["currentIndex"]
    assignment = current["assignments"][index]
    if current.get("parallelSteps", {}).get(assignment["workflowStepId"], current["status"]) != "ready":
        raise ValueError("workflow_step_not_ready")
    evidence = event.get("terminalEvent")
    if not isinstance(evidence, dict) or not evidence.get("runId") or not evidence.get("commandId"):
        raise ValueError("workflow_terminal_evidence_required")
    # agent.completed is written in the same transaction, before this event.
    if not any(run["id"] == evidence["runId"] and run.get("assignmentId") == assignment["assignmentId"]
               and run.get("status") in ("completed", "failed", "cancelled")
               for run in session.get("agentRuns", [])):
        raise ValueError("workflow_terminal_run_mismatch")
    # Replaying an older event must reconstruct the reason originally recorded.
    result = workflow_step_result(
        assignment, evidence, report_diagnostics=event.get("reportDiagnostics") is True,
        optional_report=event.get("optionalReport") is True,
    )
    loop = current.get("loop")
    if parallel:
        result = parallel_result(current, index, result)
    ai_review = loop and index == loop["reviewIndex"] and is_ai_acceptance_run(current)
    loop_fields = {}
    if loop and loop["startIndex"] <= index <= loop["reviewIndex"]:
        loop_fields["loopIteration"] = loop["iteration"]
        if index == loop["reviewIndex"]:
            if ai_review and result["outputs"].get(REVIEW_VERDICT) == "uncertain":
                result = {**result, "status": "blocked", "reason": "workflow_review_uncertain"}
            else:
                result = workflow_review_result(result, loop)
    updated = deepcopy(current)
    next_steps = sanitize_next_steps(evidence.get("nextSteps"))
    updated.setdefault("attemptResults", []).append({
        **{key: assignment[key] for key in ("workflowStepId", "workflowAttempt", "assignmentId")},
        "runId": evidence["runId"], "commandId": evidence["commandId"], **loop_fields,
        "timestamp": event["timestamp"], **result,
        **({"observedExit": True} if event.get("observedExit") and result["status"] == "blocked" else {}),
        **({"nextSteps": next_steps} if next_steps else {}),
    })
    updated["revision"] += 1
    retrying = continue_step(session, updated, index, evidence) or _retry_failed_step(updated, index, evidence)
    if parallel:
        step = assignment["workflowStepId"]
        if not retrying:
            updated["parallelSteps"][step] = "awaiting_input" if result["status"] == "question" else result["status"]
        updated["attemptResults"][-1]["inputAssignmentIds"] = [
            item["assignmentId"] for item in parallel_workflow_inputs(current, assignment)
        ]
        project_parallel_workflow(updated)
        session["workflowRuns"] = [updated if run is current else run for run in session["workflowRuns"]]
        return
    if result["status"] == "succeeded":
        if loop and index == loop["reviewIndex"] and result["outputs"][REVIEW_VERDICT] == "revise":
            _repeat_review_loop(updated)
        elif index + 1 == len(current["assignments"]):
            updated["status"] = "completed"
        else:
            updated["currentIndex"] += 1
            successor = updated["assignments"][updated["currentIndex"]]
            updated["status"] = "awaiting_approval" if successor["awaitApproval"] else "ready"
    elif ai_review and evidence.get("type") == "run.completed" and evidence.get("exitCode") == 0:
        # The review attempt is terminal. Release the reservation for owner acceptance.
        updated["status"] = "completed"
        updated["needsHumanReview"] = True
    elif result["status"] == "question":
        updated["status"] = "awaiting_input"
    elif not retrying:
        updated["status"] = "blocked"
    session["workflowRuns"] = [updated if run is current else run for run in session["workflowRuns"]]


def _repeat_review_loop(run: dict[str, Any]) -> None:
    """Restart only the frozen range, retaining the original automatic limit."""
    loop = run["loop"]
    start, stop = loop["startIndex"], loop["reviewIndex"] + 1
    assignments = run["assignments"]
    assignments[start:stop] = [retry_workflow_assignment(item) for item in assignments[start:stop]]
    loop["iteration"] += 1
    run["currentIndex"] = start
    run["status"] = "awaiting_approval" if assignments[start]["awaitApproval"] else "ready"


def _rework_review_loop(run: dict[str, Any], event: dict[str, Any]) -> None:
    loop = run.get("loop")
    results = run.get("attemptResults", [])
    if (not loop or run["status"] != "blocked" or run["currentIndex"] != loop["reviewIndex"]
            or not results or results[-1]["assignmentId"] != event["assignmentId"]
            or results[-1].get("reason") != "workflow_loop_limit_reached"):
        raise ValueError("workflow_rework_requires_review")
    if event.get("redoStepId") != run["assignments"][loop["startIndex"]]["workflowStepId"]:
        raise ValueError("workflow_rework_step_invalid")
    _repeat_review_loop(run)


def _apply_retry_profile(run: dict[str, Any], event: dict[str, Any]) -> None:
    """Carry a model correction through the retry and its pending successors."""
    index = parallel_attempt_index(run, event) if "parallelSteps" in run else run["currentIndex"]
    step = run["assignments"][index]
    profile = event["retryProfile"]
    if (not isinstance(profile, dict) or type(profile.get("version")) is not int
            or profile["version"] <= step["agentVersion"] or not isinstance(profile.get("modelPolicy"), dict)):
        raise ValueError("workflow_retry_profile_invalid")
    policy = normalize_model_policy(profile["modelPolicy"], step["executorKind"])
    model = assignment_model_policy({"modelPolicy": policy})
    version = step["agentVersion"]
    for item in run["assignments"][index:]:
        if item["agentId"] != step["agentId"] or item.get("agentVersion") != version:
            continue
        if "parallelSteps" in run and item is not step and run["parallelSteps"][item["workflowStepId"]] != "pending":
            continue
        item["agentVersion"] = profile["version"]
        item.pop("agentModel", None)
        item.pop("agentReasoningEffort", None)
        item.update(model)


def bot_retry_allowed(run: dict[str, Any], assignment_id: str) -> bool:
    """Only a first, isolated attempt with an observed terminal result can be repeated."""
    if (run["status"] != "blocked" or not run.get("taskId")
            or list(run.get("parallelSteps", {}).values()).count("blocked") != 1
            or any(state in ("awaiting_input", "awaiting_approval") for state in run["parallelSteps"].values())):
        return False
    step = run["assignments"][run["currentIndex"]]
    if (step["assignmentId"] != assignment_id or not step.get("workflowReadOnly") or step["awaitApproval"]
            or step.get("verificationCheck") or step["workflowAttempt"] != 1
            # A manual retry can expose an earlier blocked sibling. The
            # owner has taken over recovery for this Workflow run.
            or any(item["kind"] in ("retry", "rework") for item in run.get("recoveryDecisions", []))):
        return False
    return any(item["assignmentId"] == assignment_id and item["status"] == "blocked" and item.get("observedExit")
               and item.get("reason") in ("workflow_execution_failed", "workflow_outputs_required",
                                          "workflow_result_missing", "workflow_result_incomplete")
               for item in run.get("attemptResults", []))


def apply_workflow_recovery_decided(session: dict[str, Any], event: dict[str, Any]) -> None:
    current = current_workflow_attempt(session, event)
    if event.get("actorBotId"):
        if (event.get("actorUserId") or event.get("kind") != "retry" or "retryProfile" in event
                or not session.get("projectId") or not bot_retry_allowed(current, event["assignmentId"])):
            raise ValueError("workflow_bot_retry_invalid")
    elif not event.get("actorUserId") or event["actorUserId"] != session.get("ownerUserId"):
        raise ValueError("workflow_owner_required")
    updated = deepcopy(current)
    if event["kind"] == "retry" and any(
        item["assignmentId"] == event["assignmentId"] and item.get("continuationPause")
        for item in current.get("attemptResults", [])
    ):
        raise ValueError("workflow_continuation_requires_resume")
    if event["kind"] in ("pause", "guide", "resume"):
        validate_continuation_decision(current, event)
    if event["kind"] == "retry" and "retryProfile" in event:
        _apply_retry_profile(updated, event)
    if event["kind"] == "resume":
        index = parallel_attempt_index(current, event) if "parallelSteps" in current else current["currentIndex"]
        renew_workflow_step(updated, index)
        if "parallelSteps" in updated:
            project_parallel_workflow(updated)
    elif "parallelSteps" in current and event["kind"] not in ("cancel", "pause", "guide"):
        if event["kind"] == "answer":
            workflow_answer_text(event.get("answer"))
        recover_parallel_step(current, updated, event)
    elif event.get("kind") == "rework":
        _rework_review_loop(updated, event)
        if "retryProfile" in event:
            _apply_retry_profile(updated, event)
    elif event.get("kind") == "retry":
        if current["status"] != "blocked":
            raise ValueError("workflow_retry_requires_blocked_attempt")
        index = current["currentIndex"]
        updated.pop("admissionError", None)
        updated["assignments"][index] = retry_workflow_assignment(updated["assignments"][index])
        updated["status"] = "awaiting_approval" if updated["assignments"][index]["awaitApproval"] else "ready"
    elif event.get("kind") == "answer":
        # The owner answered the step's question: rerun the step as a new
        # attempt that carries the answer. Answering is the owner's consent
        # for this step, so an approval gate is not asked again.
        if current["status"] != "awaiting_input":
            raise ValueError("workflow_answer_requires_question")
        workflow_answer_text(event.get("answer"))
        index = current["currentIndex"]
        updated["assignments"][index] = retry_workflow_assignment(current["assignments"][index])
        updated["status"] = "ready"
    elif event.get("kind") == "cancel":
        if current["status"] in ("completed", "cancelled"):
            raise ValueError("workflow_run_closed")
        updated["status"] = "cancelled"
    elif event["kind"] not in ("pause", "guide"):
        raise ValueError("workflow_recovery_decision_invalid")
    updated["revision"] += 1
    updated.setdefault("recoveryDecisions", []).append(deepcopy(event))
    session["workflowRuns"] = [updated if run is current else run for run in session["workflowRuns"]]


def apply_workflow_interrupted(session: dict[str, Any], event: dict[str, Any]) -> None:
    """An owner assertion makes this attempt retryable, never successful."""
    current = current_workflow_attempt(session, event)
    index = parallel_attempt_index(current, event) if "parallelSteps" in current else current["currentIndex"]
    step = current["assignments"][index]["workflowStepId"]
    if current.get("parallelSteps", {}).get(step, current["status"]) != "ready" or event.get("actorUserId") != session.get("ownerUserId"):
        raise ValueError("workflow_reconciliation_invalid")
    updated = deepcopy(current)
    updated["status"] = "blocked"
    updated["revision"] += 1
    updated.setdefault("interruptions", []).append(deepcopy(event))
    if "parallelSteps" in updated:
        updated["parallelSteps"][step] = "blocked"
        project_parallel_workflow(updated)
    session["workflowRuns"] = [updated if run is current else run for run in session["workflowRuns"]]


def apply_workflow_admission_blocked(session: dict[str, Any], event: dict[str, Any]) -> None:
    current = current_workflow_attempt(session, event)
    index = parallel_attempt_index(current, event) if "parallelSteps" in current else current["currentIndex"]
    step = current["assignments"][index]["workflowStepId"]
    if current.get("parallelSteps", {}).get(step, current["status"]) != "ready":
        raise ValueError("workflow_step_not_ready")
    updated = deepcopy(current)
    updated["status"] = "blocked"
    if "parallelSteps" in updated:
        updated["parallelSteps"][step] = "blocked"
        project_parallel_workflow(updated)
    updated["revision"] += 1
    if "parallelSteps" in updated:
        updated.setdefault("parallelAdmissionErrors", {})[step] = str(event["reason"])[:2000]
    else:
        updated["admissionError"] = str(event["reason"])[:2000]
    session["workflowRuns"] = [updated if run is current else run for run in session["workflowRuns"]]


def apply_parallel_step_delivery(session: dict[str, Any], event: dict[str, Any]) -> None:
    current = current_workflow_attempt(session, event)
    updated = apply_parallel_delivery(current, event)
    session["workflowRuns"] = [updated if run is current else run for run in session["workflowRuns"]]
