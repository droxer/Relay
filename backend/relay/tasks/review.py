"""A revision-bound review of recorded work, without generating new claims."""

from __future__ import annotations

import hashlib
import json
from typing import Any

from ..collaboration.conversation.bot_routing import task_advice_turns
from ..core.workspace_artifacts import artifact_index_item, is_thread_record_artifact
from ..core.task_verification import CHECK_FIELD, CHECK_REVISION_FIELD, RESULT_FIELD
from ..execution.task_artifacts import evidence_gaps, required_artifact_review
from .flow import task_acceptance_policy

_HUMAN_DECISION_KINDS = frozenset({"approve", "reject", "cancel", "mark_done", "handoff", "rerun", "answer"})
_AGENT_DECISION_KINDS = frozenset({"decision", "handoff"})
_AGENT_OPEN_KINDS = frozenset({"blocker", "question"})


def task_review(ctx: Any, task: dict[str, Any], *, lock: bool = False) -> dict[str, Any]:
    """Read the execution sent to Review, including legacy Tasks' latest link.

    Acceptance calls this under the task write scope. Locking the thread row
    keeps late evidence/artifact ingestion serialized with the decision too.
    Header snapshots contain reports and artifacts without loading transcripts.
    """
    session = None
    ids = task.get("linkedSessionIds") or []
    session_id = task.get("reviewSessionId")
    events = task.get("events")
    if events is None and (session_id is None or task.get("status") == "done"):
        events = ctx.task_store.task_lifecycle_events(task["id"])
    if session_id is None:
        latest_link = None
        for event in events or []:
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
    brief = build_review_brief(task, session, lifecycle_events=events)
    # Only a personal delivery can be revised by replying to its Agent.
    # A Workflow or Team must keep its own execution and approval rules.
    if (session and task.get("requiredArtifactPaths") and task.get("status") == "review"
            and task.get("assignedAgentId") and not task.get("deletedAt") and not task.get("isRoutine")
            and not any(task.get(key) for key in ("assignedTeamId", "assignedWorkflowId", "reviewWorkflowRunId", CHECK_FIELD))
            and brief.get("roundId") and brief["roundId"] == session.get("activeRoundId")
            and {report.get("agentId") for report in brief["reports"]} == {task["assignedAgentId"]}):
        brief["reworkAgentId"] = task["assignedAgentId"]
    # Names aid recognition; stable ids in the hashed report retain attribution.
    names: dict[str, str | None] = {}

    def resolve_name(agent_id: str | None) -> str | None:
        if not agent_id:
            return None
        if agent_id not in names:
            agent = ctx.agent_store.get_agent(agent_id)
            names[agent_id] = (agent or {}).get("displayName")
        return names.get(agent_id)

    for report in brief["reports"]:
        report["agentName"] = resolve_name(report.get("agentId"))
    for report in brief.get("supersededReports", []):
        report["agentName"] = resolve_name(report.get("agentId"))
    for item in brief.get("unresolvedItems", []):
        if item.get("agentId"):
            item["agentName"] = resolve_name(item.get("agentId"))
    for decision in brief.get("decisions", []):
        if decision.get("agentId"):
            decision["agentName"] = resolve_name(decision.get("agentId"))
    for gap in brief.get("missingEvidence", []):
        if gap.get("agentId"):
            gap["agentName"] = resolve_name(gap.get("agentId"))
    for previous_round in brief.get("previousRounds", []):
        for report in previous_round.get("reports", []):
            report["agentName"] = resolve_name(report.get("agentId"))
    return brief


def build_review_brief(
    task: dict[str, Any],
    session: dict[str, Any] | None,
    *,
    lifecycle_events: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    source = session or {}
    rounds = source.get("collaborationRounds") or []
    round_id = task.get("reviewRoundId")
    manifest = next((item for item in reversed(rounds)
                     if item.get("workScope") == {"kind": "task", "taskId": task["id"]}
                     and (not round_id or item["roundId"] == round_id)), None)
    current_round_id = (manifest or {}).get("roundId")
    # A modern thread may contain unrelated discussions. Legacy threads have
    # no manifest: show their recorded runs, with no invented round attribution.
    assignments = {item["assignmentId"] for item in (manifest or {}).get("assignments", [])}
    workflow_id = task.get("reviewWorkflowRunId")
    workflow = next((item for item in source.get("workflowRuns") or []
                     if workflow_id and item["workflowRunId"] == workflow_id), None)
    workflow_steps = {item.get("runId"): item.get("workflowStepId") for item in (workflow or {}).get("attemptResults", [])}
    legacy = not rounds and not workflow_id
    all_runs = source.get("agentRuns", [])
    runs = [run for run in all_runs
            if run.get("assignmentId") in assignments or run["id"] in workflow_steps or legacy]
    grouped: dict[str, list[dict[str, Any]]] = {}
    for run in runs:
        # A Workflow retry or review loop issues a new assignment for the same
        # frozen step. Keep its earlier evidence in the superseded attempts.
        key = workflow_steps.get(run["id"]) or run.get("assignmentId") or run["id"]
        grouped.setdefault(key, []).append(run)
    latest: dict[str, dict[str, Any]] = {key: group[-1] for key, group in grouped.items()}
    latest_run_ids = {run["id"] for run in latest.values()}
    attempt_meta: dict[str, dict[str, Any]] = {}
    superseded_runs: list[dict[str, Any]] = []
    for group in grouped.values():
        total = len(group)
        latest_id = group[-1]["id"]
        for position, run in enumerate(group, start=1):
            is_latest = position == total
            attempt_meta[run["id"]] = {
                "attempt": position,
                "totalAttempts": total,
                "isLatest": is_latest,
                **({"supersededByRunId": latest_id} if not is_latest else {}),
            }
            if not is_latest:
                superseded_runs.append(run)
    # Retain artifacts produced before asking for help. Review the resumed work.
    advice = task_advice_turns(manifest or {})
    latest = {key: run for key, run in latest.items() if key not in advice}
    reports = [_report(run) for run in latest.values()]
    run_ids = {run["id"] for run in runs}
    artifacts = [
        item for item in source.get("artifacts", [])
        if (item.get("agentRunId") in run_ids or legacy)
        and not is_thread_record_artifact(source, item)
    ]
    work_items = [item for item in (manifest or {}).get("workGraph", {}).get("items", [])
                  if item.get("assignmentId") not in advice]

    def unique_values(key: str) -> list[str]:
        return list(dict.fromkeys(text for item in work_items for text in item.get(key, [])))

    criteria = unique_values("acceptanceCriteria")
    expected_outputs = unique_values("expectedOutputs")
    unresolved_items = _unresolved_items(latest.values())
    decisions = _relevant_decisions(source, current_round_id, latest.values(), legacy=legacy)
    agent_report_status = _agent_report_status(reports)
    events = lifecycle_events if lifecycle_events is not None else (task.get("events") or [])
    acceptance = _acceptance_state(task, events)
    check = task.get(CHECK_FIELD)
    result = (runs[-1].get(RESULT_FIELD) if check and runs and manifest
              and (round_id or manifest.get("roundId") == source.get("activeRoundId")) else None)
    if result and (result.get("check") != check
                   or result.get(CHECK_REVISION_FIELD) != task.get(CHECK_REVISION_FIELD)):
        result = None
    verification = result["status"] if result else "pending" if check else "not_recorded"
    missing = [key for key, present in (
        ("thread", bool(session)), ("criteria", bool(criteria)),
        ("reports", bool(reports)), ("artifacts", bool(artifacts)),
        ("verification", bool(result)),
    ) if not present]
    if reports and any(not report["evidence"] for report in reports):
        missing.append("evidence")
    missing_evidence = evidence_gaps(reports, session is not None, expected_outputs, artifacts)
    delivery = required_artifact_review(task, reports, artifacts, workflow=workflow)
    if delivery.get("missingArtifactPaths") and {"kind": "expected_artifacts"} not in missing_evidence:
        missing_evidence.append({"kind": "expected_artifacts"})
    brief = {
        "taskId": task["id"], "status": task["status"],
        "goal": task["title"], "description": task.get("description") or "",
        "sessionId": source.get("id"), "roundId": current_round_id,
        "criteria": criteria, "expectedOutputs": expected_outputs,
        "reports": reports, "artifacts": artifacts,
        "unresolvedItems": unresolved_items,
        "decisions": decisions,
        "agentReportStatus": agent_report_status,
        "acceptance": acceptance,
        # Exit status proves the CLI exited, not that tests or acceptance
        # criteria passed. Existing work-result evidence is agent-authored.
        "verification": verification,
        **({CHECK_FIELD: check} if check else {}),
        **({RESULT_FIELD: result} if result else {}),
        **delivery,
        "canAccept": (not delivery.get("missingArtifactPaths") and session is not None and (not round_id or manifest is not None)
                      and (not workflow_id or workflow is not None)
                      and task["status"] == "review" and not task.get("deletedAt")
                      and not task.get("isRoutine") and (not check or verification == "passed")),
        "missing": missing,
        "missingEvidence": missing_evidence,
    }
    # Bind the decision to Task changes and the recorded work in the brief.
    # Thread activity and the index metadata it updates are outside that work.
    revision_source = {
        "brief": brief, "executionOwner": task.get("executionOwner"),
        "taskVersion": task.get("eventCount", len(task.get("events", []))),
        "taskUpdatedAt": task.get("updatedAt"),
    }
    revision = hashlib.sha256(json.dumps(revision_source, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    # Attach attempt metadata and superseded history after hashing so inserting
    # an older failed attempt for the same assignment never alters the active
    # review revision.
    decorated_reports = [
        {**report, **attempt_meta[report["runId"]]}
        for report in reports
    ]
    superseded_reports = [
        {**_report(run), **attempt_meta[run["id"]]}
        for run in reversed(superseded_runs)
    ]
    decorated_artifacts = [
        _decorate_artifact(artifact_index_item(source, item), item.get("agentRunId"), attempt_meta, latest_run_ids, legacy)
        for item in artifacts
    ]
    previous_rounds = _previous_rounds(task, source, rounds, all_runs, current_round_id)
    return {
        **brief,
        "revision": revision,
        "reports": decorated_reports,
        "supersededReports": superseded_reports,
        "previousRounds": previous_rounds,
        "artifacts": decorated_artifacts,
    }


def _decorate_artifact(
    indexed: dict[str, Any],
    run_id: str | None,
    attempt_meta: dict[str, dict[str, Any]],
    latest_run_ids: set[str],
    legacy: bool,
) -> dict[str, Any]:
    meta = attempt_meta.get(run_id) if run_id else None
    is_latest = legacy or not run_id or run_id in latest_run_ids
    extra: dict[str, Any] = {"isLatestAttempt": is_latest}
    if meta and meta["totalAttempts"] > 1:
        extra["attempt"] = meta["attempt"]
        extra["totalAttempts"] = meta["totalAttempts"]
    return {**indexed, **extra}


def _report(run: dict[str, Any]) -> dict[str, Any]:
    work = run.get("workResult") or {}
    outputs = work.get("outputs")
    return {
        "runId": run["id"], "agent": run.get("agent"),
        "agentId": run.get("logicalAgentId"), "role": run.get("role"),
        "status": run.get("status"), "exitCode": run.get("exitCode"),
        "completedAt": run.get("completedAt"),
        "workStatus": work.get("status"), "note": work.get("note") or "",
        "evidence": list(work.get("evidence") or []),
        "findings": [item["note"] for item in work.get("findings", []) if item.get("note")],
        **({"outputs": dict(outputs)} if isinstance(outputs, dict) and outputs else {}),
        "outputTruncated": bool(run.get("outputTruncated")),
    }


def _unresolved_items(runs: Any) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    for run in runs:
        work = run.get("workResult") or {}
        run_id = run["id"]
        agent_id = run.get("logicalAgentId")
        found_for_run = False
        for finding in work.get("findings") or []:
            note = finding.get("note") if isinstance(finding, dict) else None
            if not note:
                continue
            found_for_run = True
            items.append({
                "kind": "finding",
                "text": note,
                "runId": run_id,
                "agentId": agent_id,
                **({"workItemId": finding["workItemId"]} if finding.get("workItemId") else {}),
            })
        for message in work.get("messages") or []:
            if not isinstance(message, dict) or message.get("kind") not in _AGENT_OPEN_KINDS:
                continue
            text = message.get("text")
            if not text:
                continue
            found_for_run = True
            items.append({
                "kind": message["kind"],
                "text": text,
                "runId": run_id,
                "agentId": agent_id,
                **({"toWorkItemId": message["toWorkItemId"]} if message.get("toWorkItemId") else {}),
            })
        work_status = work.get("status")
        if work_status in ("continue", "blocked") and not found_for_run:
            items.append({
                "kind": "unfinished",
                "status": work_status,
                "text": work.get("note") or "",
                "runId": run_id,
                "agentId": agent_id,
            })
    return items


def _relevant_decisions(
    source: dict[str, Any],
    current_round_id: str | None,
    runs: Any,
    *,
    legacy: bool,
) -> list[dict[str, Any]]:
    session_id = source.get("id")
    decisions: list[dict[str, Any]] = []
    for entry in source.get("decisions") or []:
        if not isinstance(entry, dict) or entry.get("kind") not in _HUMAN_DECISION_KINDS:
            continue
        entry_round = entry.get("roundId")
        if not legacy and current_round_id and entry_round and entry_round != current_round_id:
            continue
        decisions.append({
            "source": "human_decision",
            "id": entry.get("id"),
            "kind": entry.get("kind"),
            "text": entry.get("note") or "",
            "createdAt": entry.get("createdAt"),
            "sessionId": session_id,
            **({"actorUserId": entry["actorUserId"]} if entry.get("actorUserId") else {}),
            **({"targetAgent": entry["targetAgent"]} if entry.get("targetAgent") else {}),
            **({"roundId": entry_round} if entry_round else {}),
        })
    for run in runs:
        work = run.get("workResult") or {}
        for index, message in enumerate(work.get("messages") or []):
            if not isinstance(message, dict) or message.get("kind") not in _AGENT_DECISION_KINDS:
                continue
            text = message.get("text")
            if not text:
                continue
            decisions.append({
                "source": "agent_report",
                "id": f"{run['id']}:msg:{index}",
                "kind": message["kind"],
                "text": text,
                "runId": run["id"],
                "agentId": run.get("logicalAgentId"),
                "sessionId": session_id,
                **({"toWorkItemId": message["toWorkItemId"]} if message.get("toWorkItemId") else {}),
                **({"roundId": current_round_id} if current_round_id else {}),
            })
    return decisions


def _agent_report_status(reports: list[dict[str, Any]]) -> str:
    if not reports:
        return "missing"
    if any(report.get("workStatus") == "blocked" for report in reports):
        return "blocked"
    if any(report.get("workStatus") == "continue" for report in reports):
        return "continue"
    if all(report.get("workStatus") == "done" for report in reports):
        return "done"
    if any(report.get("status") == "failed" for report in reports):
        return "failed"
    if any(report.get("status") == "cancelled" for report in reports):
        return "cancelled"
    if any(report.get("status") == "running" for report in reports):
        return "running"
    return "unreported"


def _acceptance_state(task: dict[str, Any], events: list[dict[str, Any]]) -> dict[str, Any]:
    policy = task_acceptance_policy(task)
    status = task["status"]
    latest_done = next(
        (event for event in reversed(events) if event.get("type") == "task.status" and event.get("status") == "done"),
        None,
    )
    current_rev = (task.get("executionOwner") or {}).get("revision", 0)
    manual_rev = task.get("manuallyCompletedExecutionRevision")
    manual_done = bool(
        (latest_done and latest_done.get("manualCompletion"))
        or (manual_rev is not None and manual_rev == current_rev)
    )
    if status == "done":
        state = "accepted" if manual_done else "auto_completed"
    elif status == "review":
        state = "pending_review"
    else:
        state = "not_submitted"
    accepted: dict[str, Any] = {"state": state, "policy": policy}
    if policy == "ai" and (review := task.get("aiReview")) and not manual_done:
        accepted["feedback"] = review.get("feedback", "")
        if status == "done" and review["phase"] == "passed":
            accepted["state"] = "ai_passed"
        elif status in ("running", "assigned", "queued") and review["phase"] in ("reviewing", "reworking"):
            accepted["state"] = review["phase"]
    if state == "accepted":
        if latest_done and latest_done.get("actorUserId"):
            accepted["acceptedByUserId"] = latest_done["actorUserId"]
        if latest_done and latest_done.get("timestamp"):
            accepted["acceptedAt"] = latest_done["timestamp"]
        review_revision = next(
            (event.get("reviewRevision") for event in reversed(events)
             if event.get("type") == "task.updated" and event.get("reviewRevision")),
            None,
        )
        if review_revision:
            accepted["reviewRevision"] = review_revision
    return accepted


def _previous_rounds(
    task: dict[str, Any],
    source: dict[str, Any],
    rounds: list[dict[str, Any]],
    all_runs: list[dict[str, Any]],
    current_round_id: str | None,
) -> list[dict[str, Any]]:
    if not current_round_id:
        return []
    artifacts = [
        item for item in source.get("artifacts", [])
        if not is_thread_record_artifact(source, item)
    ]
    prior: list[dict[str, Any]] = []
    for manifest in reversed(rounds):
        rid = manifest.get("roundId")
        if not rid or rid == current_round_id:
            continue
        if manifest.get("workScope") != {"kind": "task", "taskId": task["id"]}:
            continue
        assignment_ids = {item["assignmentId"] for item in manifest.get("assignments", [])}
        round_runs = [run for run in all_runs if run.get("assignmentId") in assignment_ids]
        if not round_runs:
            continue
        round_run_ids = {run["id"] for run in round_runs}
        latest_in_round: dict[str, dict[str, Any]] = {}
        for run in round_runs:
            latest_in_round[run.get("assignmentId") or run["id"]] = run
        round_reports = [_report(run) for run in latest_in_round.values()]
        last_run = round_runs[-1]
        prior.append({
            "roundId": rid,
            "status": _agent_report_status(round_reports),
            "completedAt": last_run.get("completedAt"),
            "reportCount": len(round_reports),
            "artifactCount": sum(1 for item in artifacts if item.get("agentRunId") in round_run_ids),
            "reports": round_reports,
        })
    return prior
