"""Capture bounded, immutable recovery context in durable event order.

The manifest stores references plus excerpts, never complete transcripts. It is
captured before admission and then travels with the prepared round on retries.
"""

from __future__ import annotations

from typing import Any

from .bridge import (
    ArtifactReader,
    agent_log_for_run,
    include_run_in_continuity,
    run_continuity_text,
)
from .handoff_files import handoff_file, has_run_notes
from .handoff_receipt import capture_handoff_receipt

CONTEXT_BUDGET = 24000
_ELISION = "\n[Context omitted; check the workspace and handoff notes.]\n"
_MAX_HISTORY_BLOCKS = 24
_MAX_REPORT_HEADER = 256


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
    completed = dict.fromkeys(
        e["runId"] for e in events if e.get("type") == "agent.completed" and e.get("runId") in runs
    )
    # Legacy runs can lack a completion event. Prefer durable completion order.
    run_ids = [key for key in runs if key not in completed] + list(completed)
    artifact_ids = [item for key in run_ids for item in runs[key].get("artifactIds") or []]
    missing: list[str] = []
    report = ""
    report_cut = False
    if run_ids and not has_run_notes(session, run_ids[-1], progress_file):
        # Short discussions and interrupted work can end before a record exists.
        run = runs[run_ids[-1]]
        body = run_continuity_text(run, agent_log_for_run(session, run, store))
        if not body:
            missing.append(run["id"])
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
        "contract": {"name": "relay.handoff.context", "version": 3},
        "assignmentId": assignment["assignmentId"],
        "targetAgentId": assignment.get("agentId"),
        "targetExecutor": assignment.get("executorKind") or assignment.get("agent"),
        "targetDisplayName": assignment.get("agentDisplayName")
        or assignment.get("agentId"),
        "sourceEventCount": session.get("eventCount", len(events)),
        "sourceEventId": session.get("lastEventId", events[-1].get("id") if events else None),
        "sourceRunId": run_ids[-1] if run_ids else None,
        "sourceAssignmentId": runs[run_ids[-1]].get("assignmentId")
        if run_ids
        else None,
        "computerId": session.get("computerId"),
        "workspaceLayout": layout,
        "workspaceSubpath": session.get("workspaceSubpath"),
        "progressFile": progress_file,
        "objective": full_objective,
        "note": instruction,
        "priorContext": prior,
        "runIds": run_ids[-24:],
        "artifactIds": list(dict.fromkeys(artifact_ids))[-48:],
        "missingRunIds": missing[-24:],
        "truncated": report_cut
        or history_cut
        or len(run_ids) > 24
        or len(artifact_ids) > 48,
    }
    context["receipt"] = capture_handoff_receipt(
        session,
        context,
        store,
        task=task,
    )
    return context
