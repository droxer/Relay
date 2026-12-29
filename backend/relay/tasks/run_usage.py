"""Attribute linked Thread activity to the Task run ledger."""

from math import fsum
from typing import Any

from ..core.token_usage import merge_token_usage


def task_agent_run_ids(session: dict[str, Any], task_id: str) -> set[str] | None:
    """None means a legacy Thread linked exclusively to this Task."""
    rounds = session.get("collaborationRounds") or []
    workflows = session.get("workflowRuns") or []
    if (not rounds and not any(run.get("taskId") for run in workflows)
            and session.get("firstTaskId") == task_id and not session.get("secondTaskId")):
        return None
    assignments = {
        item["assignmentId"]
        for round_ in rounds if round_.get("workScope") == {"kind": "task", "taskId": task_id}
        for item in round_.get("assignments", [])
    }
    run_ids = {run["id"] for run in session.get("agentRuns") or [] if run.get("assignmentId") in assignments}
    run_ids.update(
        result["runId"] for workflow in workflows if workflow.get("taskId") == task_id
        for result in workflow.get("attemptResults", []) if result.get("runId")
    )
    return run_ids


def task_usage(task: dict[str, Any], sessions: dict[str, dict[str, Any]]) -> dict[str, Any] | None:
    """Aggregate finished attempts once, including unsuccessful attempts and retries."""
    reports = []
    for key in dict.fromkeys(task.get("linkedSessionIds") or []):
        session = sessions.get(key)
        if not session or session.get("ownerUserId") != task.get("ownerUserId"):
            continue
        run_ids = task_agent_run_ids(session, task["id"])
        for run in session.get("agentRuns") or []:
            if run.get("completedAt") and (run_ids is None or run["id"] in run_ids):
                reports.append(run.get("tokenUsage"))
    if not reports:
        return None
    tokens = merge_token_usage(reports)
    reported = [report for report in reports if report and report.get("total")]
    usage: dict[str, Any] = {"runCount": len(reports), "reportedRuns": len(reported)}
    if tokens:
        usage["tokens"] = tokens
    if len(reported) == len(reports) and all("costUsd" in report for report in reported):
        usage["costUsd"] = fsum(report["costUsd"] for report in reported)
        if all(report.get("costFromProvider") for report in reported):
            usage["costFromProvider"] = True
    return usage
