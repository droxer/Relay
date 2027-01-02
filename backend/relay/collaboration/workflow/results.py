"""Workflow-only acceptance of daemon-carried, run-bound completion evidence.

Evidence and optional outputs are attributed reports, not backend verification.
No legacy completion, delegation, consultation or automatic repair policy applies.
"""
from __future__ import annotations

from typing import Any

from ...core.team_workflows import MAX_WORKFLOW_OUTPUTS, REVIEW_FEEDBACK, REVIEW_VERDICT
from ...core.task_verification import recorded_check_result
from ..policy import is_question, round_result_options_and_effects
from ..work import validate_work_result

QUESTION_LIMIT = 2000
ANSWER_LIMIT = 4000


def workflow_answer_text(value: Any) -> str:
    if not isinstance(value, str) or not value.strip() or len(value) > ANSWER_LIMIT:
        raise ValueError("workflow_answer_invalid")
    return value.strip()


def _blocked(reason: str) -> dict[str, Any]:
    return {"status": "blocked", "reason": reason, "outputs": {}}


def workflow_review_result(result: dict[str, Any], loop: dict[str, Any]) -> dict[str, Any]:
    if result["status"] != "succeeded":
        return result
    verdict = result["outputs"].get(REVIEW_VERDICT)
    if verdict not in ("pass", "revise"):
        return _blocked("workflow_review_verdict_required")
    if verdict == "revise":
        if not result["outputs"].get(REVIEW_FEEDBACK):
            return _blocked("workflow_review_feedback_required")
        if loop["iteration"] >= loop["maxIterations"]:
            return {**result, "status": "blocked", "reason": "workflow_loop_limit_reached"}
    return result


def workflow_step_result(
    assignment: dict[str, Any], event: dict[str, Any], *, report_diagnostics: bool = True,
    optional_report: bool = False,
) -> dict[str, Any]:
    def report_blocked(reason: str) -> dict[str, Any]:
        return _blocked(reason if report_diagnostics else "workflow_result_required")

    if event.get("type") not in ("run.completed", "run.failed"):
        return _blocked("workflow_execution_failed")
    if event.get("outputTruncated"):
        return _blocked("workflow_result_incomplete")
    rejected = event.get("roundResultRejected")
    if rejected:
        if report_diagnostics and isinstance(rejected, dict):
            if rejected.get("reason") == "run_id_mismatch":
                return _blocked("workflow_result_wrong_run")
            if rejected.get("reason") in ("malformed", "not_object", "invalid_status"):
                return _blocked("workflow_result_invalid")
        return _blocked("workflow_result_incomplete")
    report = event.get("roundResult")
    question = _question(report, event)
    if question:
        return question
    if event.get("type") != "run.completed" or event.get("exitCode") != 0:
        return _blocked("workflow_execution_failed")
    if report is None:
        if not optional_report:
            return report_blocked("workflow_result_missing")
        if assignment.get("requiresStepDecision"):
            # Preserve the actionable output diagnostic for a required handoff.
            return _blocked("workflow_outputs_required" if assignment.get("expectedOutputs") else "workflow_result_missing")
        return _check_outputs(assignment, event, {}, [], "")
    if not isinstance(report, dict):
        return report_blocked("workflow_result_invalid")
    if report.get("runId") != event.get("runId"):
        return report_blocked("workflow_result_wrong_run")
    if report.get("status") in ("continue", "blocked"):
        return report_blocked("workflow_result_not_done")
    if optional_report and report.get("status") == "done" and "work" not in report:
        return _check_outputs(assignment, event, {}, [], "")
    work = report.get("work")
    if report.get("status") != "done" or not isinstance(work, dict):
        return report_blocked("workflow_result_invalid")
    if work.get("status") in ("continue", "blocked"):
        return report_blocked("workflow_result_not_done")
    evidence = work.get("evidence")
    if not optional_report and work.get("status") == "done" and (
        evidence is None or isinstance(evidence, list)
        and all(isinstance(item, str) and not item.strip() for item in evidence)
    ):
        return report_blocked("workflow_evidence_required")
    result = validate_work_result(work)
    if not result or result["status"] != "done" or result.get("plan") or result.get("delegation"):
        return report_blocked("workflow_result_invalid")
    return _check_outputs(assignment, event, work.get("outputs", {}), result["evidence"], result["note"])


def _check_outputs(
    assignment: dict[str, Any], event: dict[str, Any], outputs: Any, evidence: list[str], note: str,
) -> dict[str, Any]:
    """Named outputs and configured checks remain mandatory even without a claim."""
    if not isinstance(outputs, dict) or len(outputs) > MAX_WORKFLOW_OUTPUTS or any(
        not isinstance(key, str) or not key.strip() or len(key) > 2000
        or not isinstance(value, str) or not value.strip() or len(value) > 8000
        for key, value in outputs.items()
    ):
        return _blocked("workflow_outputs_required")
    if sum(len(key) + len(value) for key, value in outputs.items()) > 65536:
        return _blocked("workflow_outputs_too_large")
    if any(name not in outputs for name in assignment.get("expectedOutputs", [])):
        return _blocked("workflow_outputs_required")
    if check := assignment.get("verificationCheck"):
        verification = recorded_check_result(event.get("verificationResult"), check)
        if verification["status"] != "passed":
            return {**_blocked("workflow_verification_failed"), "verificationResult": verification}
        return {"status": "succeeded", "outputs": dict(outputs), "verificationResult": verification,
                "evidence": evidence, "note": note}
    return {"status": "succeeded", "outputs": dict(outputs), "evidence": evidence, "note": note}


def _question(report: Any, event: dict[str, Any]) -> dict[str, Any] | None:
    """A step that stopped to ask its owner waits for an answer, not a retry.

    Like a thread round, the question parks even if the CLI then exits
    non-zero: the agent said what it needs before it stopped.
    """
    if not isinstance(report, dict) or report.get("runId") != event.get("runId") or not is_question(report):
        return None
    options, option_effects = round_result_options_and_effects(
        report.get("options"),
        report.get("optionEffects"),
    )
    note = report.get("note")
    text = note.strip()[:QUESTION_LIMIT] if isinstance(note, str) else ""
    if not text and not options:
        return None
    return {
        "status": "question",
        "reason": "workflow_question",
        "outputs": {},
        "question": text,
        "options": options,
        **({"optionEffects": option_effects} if option_effects else {}),
    }
