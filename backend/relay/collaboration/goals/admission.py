"""Freeze the effective goal policy before the first dispatch."""
import time
from typing import Any

from . import ACP_GOAL_DRIVERS
from ...core.daemon_capabilities import has_capability
from ...core.org_policy import DEFAULT_MAX_TASK_ROUNDS
from ..errors import CollaborationError
from ..intake import _PreparedRound
from ..policy import assignment_reports_round_result

Record = dict[str, Any]


def configure_goal(request: Record, intent: _PreparedRound, nodes: list[Record], settings: Record) -> None:
    raw = intent.goal_mode
    node = next((n for n in nodes if n["id"] == request["daemonNodeId"]), None)
    if (intent.purpose != "accomplish" or intent.decision or intent.question_id or intent.project_setup
            or intent.delegate_agent_id or request.get("taskId") or intent.source not in ("legacy", "message")):
        raise CollaborationError("goal_mode_conflict", status=400)
    manifest = request["collaboration"]["manifest"]
    assignments = request["assignments"]
    if (not isinstance(raw, dict) or set(raw) - {"criteria", "maxRounds", "maxMinutes"}
            or manifest.get("deliberation") or manifest.get("projectManager")
            or any(item.get("workflowRunId") for item in assignments)
            or not assignment_reports_round_result(assignments, len(assignments) - 1)):
        raise CollaborationError("goal_mode_invalid", status=400)
    criteria = raw.get("criteria")
    limit = settings.get("maxTaskRounds") or DEFAULT_MAX_TASK_ROUNDS
    rounds = raw.get("maxRounds", limit)
    minutes = raw.get("maxMinutes", 30)
    if (not isinstance(criteria, list) or not 1 <= len(criteria) <= 12
            or any(not isinstance(c, str) or not c.strip() or "\0" in c for c in criteria)
            or len("\n".join(criteria)) > 4000
            or type(rounds) is not int or not 1 <= rounds <= limit
            or type(minutes) is not int or not 1 <= minutes <= 240):
        raise CollaborationError("goal_limits_or_criteria_invalid", status=400)
    if not all(has_capability(node, cap) for cap in ("goal-mode-v1", "work-results", "round-result")):
        raise CollaborationError("goal_mode_unavailable")
    # Choose once, after resolving the actual participants and Computer.
    runtime = assignments[0].get("executorKind")
    native = (
        len(assignments) == 1 and not manifest.get("teamSnapshot")
        and (runtime in ("codex", "claude") or runtime in ACP_GOAL_DRIVERS)
        and not intent.attachment_ids and "maxRounds" not in raw
        and has_capability(node, f"{runtime}-goal-v1")
    )
    if native:
        # A native loop cannot also add Relay workers on subsequent turns.
        manifest.pop("delegationCandidates", None)
    manifest["goalMode"] = {
        "goalId": manifest["roundId"], "driver": runtime if native else "relay",
        "criteria": [c.strip() for c in criteria], "iteration": 1,
        "deadlineMs": int(time.time() * 1000) + minutes * 60_000,
        # An ACP session may lack /goal. Its first prompt then runs under the Relay budget.
        **({} if native and runtime not in ACP_GOAL_DRIVERS else {"maxRounds": rounds}),
    }
