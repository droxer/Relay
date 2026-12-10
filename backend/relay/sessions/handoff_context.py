"""Capture bounded, immutable recovery context in durable event order.

The manifest stores references plus excerpts, never complete transcripts. It is
captured before admission and then travels with the prepared round on retries.
"""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass
from typing import Any

from ..persistence.protocols import SessionStore
from .handoff_files import handoff_file
from .handoff_receipt import capture_handoff_receipt

from .bridge import (
    ArtifactReader,
    agent_log_for_run,
    include_run_in_continuity,
    run_continuity_text,
)

CONTEXT_BUDGET = 24000
_ELISION = "\n[Context omitted; consult referenced run logs and the handoff notes named in progressFile.]\n"
_MAX_HISTORY_BLOCKS = 24
_MAX_REPORT_HEADER = 256
_HANDOFF_EVENT_TYPES = ("session.created", "user.message", "agent.completed", "human.decision")


def read_handoff_session(store: SessionStore, session_id: str) -> dict[str, Any]:
    """Read the events that shape the handoff and the full durable event boundary."""
    return store.get_session_with_events(session_id, _HANDOFF_EVENT_TYPES, include_event_boundary=True)


@dataclass(frozen=True, slots=True, eq=False)
class _HistoryBlock:
    text: str
    oversized: bool = False


def _history_block(text: str) -> _HistoryBlock:
    if len(text) <= CONTEXT_BUDGET:
        return _HistoryBlock(text)
    # A block this large will always be clipped from the tail. Remember that
    # it exceeded the budget even when trimming a long attribution header.
    header, _, body = text.partition("\n")
    return _HistoryBlock(f"{header[:_MAX_REPORT_HEADER]}\n{body[-CONTEXT_BUDGET:]}", oversized=True)


def _clip(text: str, limit: int, *, tail: bool = False) -> tuple[str, bool]:
    if len(text) <= limit:
        return text, False
    available = max(0, limit - len(_ELISION))
    if not available:
        return _ELISION, True
    if tail:
        return _ELISION + text[-available:], True
    return text[:available] + _ELISION, True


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
    objective, goal_cut = _clip(full_objective, 6000)
    instruction, note_cut = _clip((note or "").strip(), 4000)
    runs = {
        r["id"]: r for r in session.get("agentRuns", []) if include_run_in_continuity(r)
    }
    # Keep one extra block to detect omission and one for the reserved report.
    blocks: deque[_HistoryBlock] = deque(maxlen=_MAX_HISTORY_BLOCKS + 2)
    run_ids: list[str] = []
    artifact_ids: list[str] = []
    missing: list[str] = []
    latest_report: _HistoryBlock | None = None

    def add_run(run_id: str) -> None:
        nonlocal latest_report
        if run_id in run_ids or run_id not in runs:
            return
        run = runs[run_id]
        run_ids.append(run_id)
        artifact_ids.extend(run.get("artifactIds") or [])
        body = run_continuity_text(run, agent_log_for_run(session, run, store))
        if not body:
            missing.append(run_id)
        identity = run.get("logicalAgentId") or run.get("agent") or "agent"
        latest_report = _history_block(
            f"[Agent report @{identity}; executor={run.get('agent')}; run={run_id}; {run.get('status') or 'completed'}]\n{body or '<no output>'}"
        )
        blocks.append(latest_report)

    if session.get("taskGoal"):
        blocks.append(_history_block(f"[Original user objective]\n{session['taskGoal']}"))
    # Legacy snapshots may carry terminal runs without their completion event.
    completed_ids = {
        e.get("runId") for e in events if e.get("type") == "agent.completed"
    }
    for run_id in runs:
        if run_id not in completed_ids:
            add_run(run_id)
    latest_user_index = max(
        (i for i, e in enumerate(events) if e.get("type") == "user.message"), default=-1
    )
    for index, event in enumerate(events):
        if event.get("type") == "user.message" and (index != latest_user_index or objective_in_history):
            blocks.append(_history_block(f"[User]\n{event.get('text') or ''}"))
        elif event.get("type") == "agent.completed":
            add_run(event.get("runId"))
        elif event.get("type") == "human.decision":
            decision = event.get("decision") or {}
            if decision.get("kind") == "handoff" and decision.get("note"):
                target = (
                    decision.get("targetAgentId")
                    or decision.get("targetAgent")
                    or "agent"
                )
                blocks.append(_history_block(f"[Historical handoff to @{target}]\n{decision['note']}"))
    # Reserve the fixed active-instruction heading added at dispatch too.
    budget = CONTEXT_BUDGET - len(objective) - len(instruction) - 64
    # Reserve space for the latest result even if later notes fill history.
    report_cut = False
    reserved_report = ""
    if latest_report:
        if latest_report in blocks:
            blocks.remove(latest_report)
        header, _, body = latest_report.text.partition("\n")
        header = header[:_MAX_REPORT_HEADER]
        body, report_cut = _clip(body, 5000 - len(header) - 1, tail=True)
        reserved_report = header + "\n" + body
        budget -= len(reserved_report) + 2
    # Preserve attribution when truncating historical blocks.
    kept: list[str] = []
    used = 0
    history_cut = False
    for block in reversed(blocks):
        remaining = budget - used - 2
        if len(kept) >= _MAX_HISTORY_BLOCKS or remaining <= len(_ELISION) + _MAX_REPORT_HEADER:
            history_cut = True
            break
        if block.oversized or len(block.text) > remaining:
            header, _, body = block.text.partition("\n")
            header = header[:_MAX_REPORT_HEADER]
            body, _ = _clip(body, remaining - len(header) - 1, tail=True)
            kept.append(header + "\n" + body)
            history_cut = True
            break
        kept.append(block.text)
        used += len(block.text) + 2
    prior = "\n\n".join(reversed(kept))
    # Keep omission visible even when whole earlier blocks were dropped.
    if history_cut and _ELISION.strip() not in prior:
        prior, _ = _clip(_ELISION + prior, budget)
    if reserved_report:
        prior = "\n\n".join(filter(None, [prior, reserved_report]))
    layout = session.get("workspaceLayout") or "node-root"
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
        "progressFile": handoff_file(session["id"], layout, task=task),
        "objective": objective,
        "note": instruction,
        "priorContext": prior,
        "runIds": run_ids[-24:],
        "artifactIds": list(dict.fromkeys(artifact_ids))[-48:],
        "missingRunIds": missing[-24:],
        "truncated": goal_cut
        or note_cut
        or report_cut
        or history_cut
        or len(run_ids) > 24
        or len(artifact_ids) > 48,
    }
    context["receipt"] = capture_handoff_receipt(
        session,
        context,
        store,
        objective=full_objective,
        note=(note or "").strip(),
        task=task,
    )
    return context
