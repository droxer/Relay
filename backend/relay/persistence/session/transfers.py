"""Task Activity projection of recorded Agent transfers, without transcript data."""

from typing import Any


def task_transfers(session: dict[str, Any]) -> dict[str, Any]:
    rounds = session.get("collaborationRounds") or []
    runs = session.get("agentRuns") or []
    by_id = {run["id"]: run for run in runs}
    by_assignment = {run["assignmentId"]: run for run in runs if run.get("assignmentId")}
    transfers: list[dict[str, Any]] = []
    for manifest in rounds:
        scope = manifest.get("workScope") or {}
        if scope.get("kind") != "task" or not scope.get("taskId"):
            continue
        delegation = manifest.get("delegation")
        handoff = manifest.get("handoffContext")
        resume = None
        if delegation:
            source = delegation["requestedByAgentId"]
            target = delegation["targetAgentId"]
            receiver = by_assignment.get(delegation["childAssignmentId"])
            resume = by_assignment.get(delegation["resumeAssignmentId"])
            description = delegation.get("objective")
            kind = "delegate"
        elif handoff:
            previous = by_id.get(handoff.get("sourceRunId")) or {}
            source = handoff.get("sourceAgentId") or previous.get("logicalAgentId")
            target = handoff.get("targetAgentId")
            receiver = by_assignment.get(handoff.get("assignmentId"))
            description = handoff.get("note")
            kind = "recovery" if manifest.get("source") == "runtime_failure_handoff" else "handoff"
        else:
            # A declared dependency and two observed runs distinguish a real
            # team handoff from unrelated parallel turns in the same Thread.
            items = (manifest.get("workGraph") or {}).get("items") or []
            for prior, item in zip(items, items[1:], strict=False):
                if prior["workItemId"] not in item.get("dependsOnWorkItemIds", []):
                    continue
                before = by_assignment.get(prior["assignmentId"]) or {}
                after = by_assignment.get(item["assignmentId"]) or {}
                source_id, target_id = before.get("logicalAgentId"), after.get("logicalAgentId")
                if not source_id or not target_id or source_id == target_id or before.get("status") != "completed":
                    continue
                transfers.append(_transfer(
                    scope["taskId"], manifest["roundId"], "handoff", source_id, target_id,
                    after, None, item.get("objective"), session["status"],
                ))
            continue
        if not source or not target or source == target:
            continue
        transfers.append(_transfer(
            scope["taskId"], manifest["roundId"], kind, source, target,
            receiver, resume, description, session["status"],
        ))
    return {"taskTransfers": transfers} if transfers else {}


def _transfer(
    task_id: str, round_id: str, kind: str, source: str, target: str,
    receiver: dict[str, Any] | None, resume: dict[str, Any] | None,
    description: str | None, status: str,
) -> dict[str, Any]:
    report = (receiver or {}).get("workResult") or {}
    return {
        "taskId": task_id, "roundId": round_id, "kind": kind,
        "from": source, "to": target, "stage": _stage(receiver, resume, status, kind == "delegate"),
        "runId": (receiver or {}).get("id"),
        **{key: receiver[key] for key in ("role", "roleLevel") if receiver and receiver.get(key)},
        "description": (description or "")[:500],
        "note": (report.get("note") or "")[:500],
        "evidence": [item[:300] for item in (report.get("evidence") or [])[:3]],
        "result": report.get("status"),
    }


def _stage(
    receiver: dict[str, Any] | None, resume: dict[str, Any] | None, status: str, delegated: bool,
) -> str:
    current = resume or receiver
    if not current or current["status"] == "running":
        if status in ("cancelled", "failed"):
            return status
        if status == "completed":
            return "needs_attention"
        if not current:
            return "queued"
        # A staged run alone does not prove the Computer has begun executing.
        return "reassigned" if resume else "assigned"
    if current["status"] in ("failed", "cancelled"):
        return str(current["status"])
    if delegated and not resume:
        if status in ("cancelled", "failed"):
            return status
        return "needs_attention" if status == "completed" else "returned"
    result = current.get("workResult") or {}
    if not delegated and result.get("status") in (None, "done"):
        return "completed"
    if result.get("status") == "done" and result.get("evidence"):
        return "reported_done"
    return "needs_attention"
