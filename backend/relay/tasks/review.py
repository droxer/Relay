"""A revision-bound review of recorded work, without generating new claims."""

from __future__ import annotations

import hashlib
import json
from typing import Any

from ..core.workspace_artifacts import artifact_index_item, is_thread_record_artifact
from ..core.task_verification import CHECK_FIELD, CHECK_REVISION_FIELD, RESULT_FIELD


def task_review(ctx: Any, task: dict[str, Any], *, lock: bool = False) -> dict[str, Any]:
    """Read the execution sent to Review, including legacy Tasks' latest link.

    Acceptance calls this under the task write scope. Locking the thread row
    keeps late evidence/artifact ingestion serialized with the decision too.
    Header snapshots contain reports and artifacts without loading transcripts.
    """
    session = None
    ids = task.get("linkedSessionIds") or []
    session_id = task.get("reviewSessionId")
    if session_id is None:
        events = task.get("events")
        if events is None:
            events = ctx.task_store.task_lifecycle_events(task["id"])
        latest_link = None
        for event in events:
            if event["type"] == "task.session_linked":
                latest_link = event["sessionId"]
            elif event["type"] == "task.status" and event["status"] == "review":
                session_id = latest_link
        session_id = session_id or latest_link or (ids[-1] if ids else None)
    if session_id and session_id in ids:
        try:
            session = ctx.session_store.get_session_header(session_id, for_update=lock)
        except (KeyError, FileNotFoundError):
            pass
    brief = build_review_brief(task, session)
    # Names aid recognition; stable ids in the hashed report retain attribution.
    names: dict[str, str | None] = {}
    for report in brief["reports"]:
        agent_id = report["agentId"]
        if agent_id and agent_id not in names:
            agent = ctx.agent_store.get_agent(agent_id)
            names[agent_id] = (agent or {}).get("displayName")
        report["agentName"] = names.get(agent_id)
    return brief


def build_review_brief(task: dict[str, Any], session: dict[str, Any] | None) -> dict[str, Any]:
    source = session or {}
    rounds = source.get("collaborationRounds") or []
    round_id = task.get("reviewRoundId")
    manifest = next((item for item in reversed(rounds)
                     if item.get("workScope") == {"kind": "task", "taskId": task["id"]}
                     and (not round_id or item["roundId"] == round_id)), None)
    # A modern thread may contain unrelated discussions. Legacy threads have
    # no manifest: show their recorded runs, with no invented round attribution.
    assignments = {item["assignmentId"] for item in (manifest or {}).get("assignments", [])}
    workflow_id = task.get("reviewWorkflowRunId")
    workflow = next((item for item in source.get("workflowRuns") or []
                     if workflow_id and item["workflowRunId"] == workflow_id), None)
    workflow_run_ids = {item.get("runId") for item in (workflow or {}).get("attemptResults", [])}
    legacy = not rounds and not workflow_id
    runs = [run for run in source.get("agentRuns", [])
            if run.get("assignmentId") in assignments or run["id"] in workflow_run_ids or legacy]
    latest: dict[str, dict[str, Any]] = {}
    for run in runs:
        latest[run.get("assignmentId") or run["id"]] = run
    reports = [_report(run) for run in latest.values()]
    run_ids = {run["id"] for run in runs}
    artifacts = [
        item for item in source.get("artifacts", [])
        if (item.get("agentRunId") in run_ids or legacy)
        and not is_thread_record_artifact(source, item)
    ]
    criteria = list(dict.fromkeys(
        text for item in (manifest or {}).get("workGraph", {}).get("items", [])
        for text in item.get("acceptanceCriteria", [])
    ))
    check = task.get(CHECK_FIELD)
    result = (runs[-1].get(RESULT_FIELD) if check and runs and manifest
              and (round_id or manifest.get("roundId") == source.get("activeRoundId")) else None)
    if result and (result.get("check") != check
                   or result.get(CHECK_REVISION_FIELD) != task.get(CHECK_REVISION_FIELD)):
        result = None
    verification = result["status"] if result else "pending" if check else "not_recorded"
    brief = {
        "taskId": task["id"], "status": task["status"],
        "goal": task["title"], "description": task.get("description") or "",
        "sessionId": source.get("id"), "roundId": (manifest or {}).get("roundId"),
        "criteria": criteria, "reports": reports, "artifacts": artifacts,
        # Exit status proves the CLI exited, not that tests or acceptance
        # criteria passed. Existing work-result evidence is agent-authored.
        "verification": verification,
        **({CHECK_FIELD: check} if check else {}),
        **({RESULT_FIELD: result} if result else {}),
        "canAccept": (session is not None and (not round_id or manifest is not None)
                      and (not workflow_id or workflow is not None)
                      and task["status"] == "review" and not task.get("deletedAt")
                      and not task.get("isRoutine") and (not check or verification == "passed")),
        "missing": [key for key, present in (
            ("thread", bool(session)), ("criteria", bool(criteria)),
            ("reports", bool(reports)), ("artifacts", bool(artifacts)),
            ("verification", bool(result)),
        ) if not present],
    }
    # Bind the decision to Task changes and the recorded work in the brief.
    # Thread activity and the index metadata it updates are outside that work.
    revision_source = {
        "brief": brief, "executionOwner": task.get("executionOwner"),
        "taskVersion": task.get("eventCount", len(task.get("events", []))),
        "taskUpdatedAt": task.get("updatedAt"),
    }
    revision = hashlib.sha256(json.dumps(revision_source, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    return {
        **brief,
        "revision": revision,
        "artifacts": [artifact_index_item(source, item) for item in artifacts],
    }


def _report(run: dict[str, Any]) -> dict[str, Any]:
    work = run.get("workResult") or {}
    return {
        "runId": run["id"], "agent": run.get("agent"),
        "agentId": run.get("logicalAgentId"), "role": run.get("role"),
        "status": run.get("status"), "exitCode": run.get("exitCode"),
        "completedAt": run.get("completedAt"),
        "workStatus": work.get("status"), "note": work.get("note") or "",
        "evidence": list(work.get("evidence") or []),
        "findings": [item["note"] for item in work.get("findings", []) if item.get("note")],
        "outputTruncated": bool(run.get("outputTruncated")),
    }
