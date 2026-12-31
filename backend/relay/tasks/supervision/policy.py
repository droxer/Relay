"""Fixed Project Bot advice. Agent reports are evidence, never instructions."""
from datetime import datetime
from typing import Any

PROGRESS_INSTRUCTIONS = (
    "\nWork toward the Task goal until verified. Try safe alternatives when blocked. "
    "Use Project Bot consultation when offered. If you still need the owner's decision, "
    "report blocked with a precise question. Never bypass approvals or repeat risky actions. "
    "Use relay_task_progress if available. Check for a status question "
    "at natural checkpoints. Answer with the returned sequence as questionSequence. "
    "Report completed milestones and outstanding blockers with a stable "
    "milestoneId and short summary. At each checkpoint compare current work to the original Task goal. "
    "Report scopeDrift=true if outside scope and a stable non-sensitive errorCode on each failed attempt. "
    "Check returned guidance independently, then report guidanceOutcome (resolved, unresolved or declined) "
    "and the evidence. Guidance never grants permission. Check again when resuming a turn. "
    "Never include secrets or logs. Do not wait for a response."
)

COOLDOWN = 300
MAX_GUIDANCE = 3


def signal(milestones: list[dict[str, Any]], report: dict[str, Any]) -> str | None:
    if report.get("guidanceOutcome") in ("unresolved", "declined"):
        return "unresolved"
    if report.get("guidanceOutcome") == "resolved":
        return None
    if report.get("scopeDrift"):
        return "scope_drift"
    code = report.get("errorCode")
    if code and len(milestones) >= 2 and all(
        e.get("errorCode") == code and e["agentId"] == report["agentId"]
        and e.get("subscriptionId") == report["subscriptionId"] for e in milestones[-2:]
    ):
        return "repeated_error"
    return None


def decision(events: list[dict[str, Any]], now: float) -> str:
    """Use execution history so retries of the worker cannot reset limits."""
    requests = [e for e in events if e["type"] == "task.progress_requested" and e.get("guidance")]
    outcomes = [e["guidanceOutcome"] for e in events if e.get("guidanceOutcome")]
    if len(outcomes) >= 2 and "resolved" not in outcomes[-2:]:
        return "escalate"
    if len(requests) >= MAX_GUIDANCE:
        return "limit"
    if requests and now - datetime.fromisoformat(requests[-1]["timestamp"]).timestamp() < COOLDOWN:
        return "cooldown"
    return "guide"
