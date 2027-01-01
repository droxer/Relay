"""Capture bounded, immutable recovery context in durable event order.

The manifest stores references plus excerpts, never complete transcripts. It is
captured before admission and then travels with the prepared round on retries.
"""

from __future__ import annotations

import hashlib
import json
from typing import Any

from .bridge import (
    ArtifactReader,
    agent_log_for_run,
    include_run_in_continuity,
    run_continuity_text,
)
from .handoff_files import handoff_file, has_run_notes, historical_checkpoints, records_handoff_files

CONTEXT_BUDGET = 24000
_ELISION = "\n[Context omitted; check the workspace and handoff notes.]\n"
_MAX_HISTORY_BLOCKS = 24
_MAX_REPORT_HEADER = 256


def _snapshot(store: Any, session_id: str, artifact_id: str) -> bytes | None:
    reader = getattr(store, "read_artifact_content", None)
    if reader is None:
        return None
    try:
        return reader(session_id, artifact_id)
    except (KeyError, FileNotFoundError):
        return None


def _workspace_evidence(
    session: dict[str, Any], run_id: str | None, store: ArtifactReader, task: dict[str, Any] | None,
) -> dict[str, Any]:
    notes = records_handoff_files(session["id"], task=task)
    historical = historical_checkpoints(notes)
    evidence: list[dict[str, Any]] = []
    artifacts = [
        item
        for item in session.get("artifacts", [])
        if run_id
        and item.get("agentRunId") == run_id
        and item.get("kind") == "workspace_file"
        and item.get("workspaceRelativePath") not in historical
    ]
    # Reserve space for the recorded notes even in a large artifact report.
    artifacts.sort(key=lambda item: item.get("workspaceRelativePath") in notes)
    omitted = len(artifacts) > 24
    for artifact in artifacts[-24:]:
        path = artifact.get("workspaceRelativePath")
        if not isinstance(path, str) or len(path) > 512:
            omitted = True
            continue
        content = _snapshot(store, session["id"], artifact["id"])
        digest = hashlib.sha256(content).hexdigest() if content is not None else None
        evidence.append({"artifactId": artifact["id"], "path": path, "sha256": digest})
    return {"artifacts": evidence, "referencesOmitted": omitted}


def _prior_context(
    events: list[dict[str, Any]], include_latest: bool, report: str, budget: int,
) -> tuple[str, bool]:
    """Keep recent user instructions and at most one fallback report."""
    kept = [report] if report else []
    remaining = budget - len(report) - len(_ELISION) - 2
    count = 0
    for event in reversed(events):
        if event.get("type") != "user.message":
            continue
        if not include_latest:
            include_latest = True
            continue
        text = event.get("text") or ""
        if count == _MAX_HISTORY_BLOCKS or remaining < len(text) + 9:
            kept.append(_ELISION.strip())
            return "\n\n".join(reversed(kept)), True
        kept.append(f"[User]\n{text}")
        remaining -= len(text) + 9
        count += 1
    return "\n\n".join(reversed(kept)), False


def capture_handoff_context(
    session: dict[str, Any],
    assignment: dict[str, Any],
    note: str | None,
    store: ArtifactReader,
    *,
    task: dict[str, Any] | None = None,
    request_objective: str | None = None,
) -> dict[str, Any]:
    events = session.get("events") or []
    objective = session.get("taskGoal") or ""
    for event in events:
        if event.get("type") == "user.message":
            objective = event.get("text") or ""
    full_objective = request_objective if request_objective is not None else objective
    objective_in_history = objective != full_objective
    instruction = (note or "").strip()
    runs = {
        r["id"]: r for r in session.get("agentRuns", []) if include_run_in_continuity(r)
    }
    layout = session.get("workspaceLayout") or "node-root"
    progress_file = handoff_file(session["id"], layout, task=task)
    source_id = next(
        (e["runId"] for e in reversed(events) if e.get("type") == "agent.completed" and e.get("runId") in runs),
        next(reversed(runs), None),
    )
    original = task.get("title", "") if task else session.get("taskGoal", "")
    if original == full_objective:
        original = ""
    requirements = task.get("description", "") if task else ""
    if sum(map(len, (original, requirements, full_objective, instruction))) > 16000:
        raise ValueError("handoff_requirements_too_large: protected requirements exceed 16000 characters.")
    report = ""
    report_cut = False
    if source_id and not has_run_notes(session, source_id, progress_file):
        # Short discussions and interrupted work can end before a record exists.
        run = runs[source_id]
        body = run_continuity_text(run, agent_log_for_run(session, run, store))
        identity = run.get("logicalAgentId") or run.get("agent") or "agent"
        header = f"[Agent report @{identity}; run={run['id']}; {run.get('status') or 'completed'}]"
        body = body or "<no output>"
        if len(body) > 5000:
            body = _ELISION + body[-5000:]
            report_cut = True
        report = f"{header[:_MAX_REPORT_HEADER]}\n{body}"
    prior, history_cut = _prior_context(
        events, objective_in_history, report, CONTEXT_BUDGET - len(full_objective) - len(instruction),
    )
    context = {
        "contract": {"name": "relay.handoff.context", "version": 4},
        "assignmentId": assignment["assignmentId"],
        "targetAgentId": assignment.get("agentId"),
        "targetExecutor": assignment.get("executorKind") or assignment.get("agent"),
        "targetDisplayName": assignment.get("agentDisplayName")
        or assignment.get("agentId"),
        "sourceEventCount": session.get("eventCount", len(events)),
        "sourceEventId": session.get("lastEventId", events[-1].get("id") if events else None),
        "sourceRunId": source_id,
        "originalObjective": original,
        "requirements": requirements,
        "workspaceEvidence": _workspace_evidence(session, source_id, store, task),
        "computerId": session.get("computerId"),
        "workspaceLayout": layout,
        "workspaceSubpath": session.get("workspaceSubpath"),
        "progressFile": progress_file,
        "objective": full_objective,
        "note": instruction,
        "priorContext": prior,
        "truncated": report_cut or history_cut,
    }
    if len(json.dumps(context, ensure_ascii=False)) > 56000:
        raise ValueError("handoff_context_too_large: handoff exceeds the context budget.")
    return context
