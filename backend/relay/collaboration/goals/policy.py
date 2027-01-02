"""Goal policy. One admitted request owns all of its bounded child rounds."""
from __future__ import annotations

from hashlib import sha256
import json
from typing import Any
from uuid import NAMESPACE_URL, uuid5

from . import ACP_GOAL_DRIVERS, GOAL_STATUS_DRIVERS
from ..manifest import compile_assignment_work_graph, create_round_manifest
from ..models import COLLABORATION_MANIFEST_STATE_KEY as MANIFEST
from ..policy import ROUND_RESULT_REJECTED_STATE_KEY, ROUND_RESULT_STATE_KEY
from ..work import WORK_RESULTS, completion_blockers, required_work_has_evidence

Record = dict[str, Any]


def read_decision(goal: Record, event: Record, work: Record | None) -> Record | None:
    """Accept only claims for this run. The refs identify attributed reports, not verified checks."""
    result = event.get("roundResult")
    if event.get("outputTruncated") or event.get("roundResultRejected"):
        return None
    driver = goal["driver"]
    if driver in ACP_GOAL_DRIVERS and event.get("nativeGoalStatus") == "relay":
        driver = "relay"
    if driver in GOAL_STATUS_DRIVERS:
        if event.get("nativeGoalStatus") != "complete":
            return None
        if result is None:
            return {"verdict": "met", "runId": event["runId"], "source": driver}
        if (not isinstance(result, dict) or result.get("status") != "done"
                or (work and work["status"] != "done")):
            return None
        # A contradictory or malformed explicit evaluation overrides a native success.
        if not isinstance(result.get("work"), dict) or "goalDecision" not in result["work"]:
            return {"verdict": "met", "runId": event["runId"], "source": driver}
    elif driver != "relay" and event.get("nativeGoalStatus") != "reported":
        return None
    if (not isinstance(result, dict) or not work or work["status"] != "done"
            or result.get("status") != "done" or result.get("runId") != event["runId"]
            or not isinstance(result.get("work"), dict)):
        return None
    value = result["work"].get("goalDecision")
    if (not isinstance(value, dict) or type(value.get("version")) is not int or value["version"] != 1
            or value.get("runId") != event["runId"] or value.get("goalId") != goal["goalId"]
            or type(value.get("iteration")) is not int or value["iteration"] != goal["iteration"]):
        return None
    checks = value.get("checks")
    if not isinstance(checks, list) or len(checks) != len(goal["criteria"]) or not work["evidence"]:
        return None
    opened = []
    for index, check in enumerate(checks, 1):
        if (not isinstance(check, dict) or check.get("id") != f"c{index}"
                or check.get("state") not in ("met", "open") or check.get("refs") != [event["runId"]]):
            return None
        if check["state"] == "open":
            opened.append(check["id"])
    feedback = value.get("next", "")
    if value.get("verdict") != ("revise" if opened else "met"):
        return None
    if opened and (not isinstance(feedback, str) or not feedback.strip() or len(feedback) > 1000):
        return None
    if opened and driver != "relay":
        return None
    decision = {"verdict": value["verdict"], "runId": event["runId"], "open": opened, "source": driver}
    if opened:
        evidence = json.dumps(sorted(work["evidence"])).encode()
        decision.update(feedback=feedback.strip(), evidenceHash=sha256(evidence).hexdigest())
    return decision


def goal_transition(assignments: list[Record], state: Record, now_ms: int
                    ) -> tuple[list[Record], int, Record]:
    """Called only at the end of normal work progression, after repairs and consultations."""
    parent = state[MANIFEST]
    goal = parent["goalMode"]
    decision = state.get("_relay_goal_decision")
    result = state.get(ROUND_RESULT_STATE_KEY) or {}

    def stop(note: str) -> tuple[list[Record], int, Record]:
        return assignments, len(assignments), {**state, ROUND_RESULT_STATE_KEY: {"status": "blocked", "note": note}}

    if result.get("status") == "blocked":
        return assignments, len(assignments), state
    if blockers := completion_blockers(assignments, state):
        return stop("Goal has unresolved work. " + " ".join(blockers)[:1000])
    if now_ms >= goal["deadlineMs"]:
        return stop("Goal time limit reached. Inspect the current work before continuing.")
    if not decision or state.get(ROUND_RESULT_REJECTED_STATE_KEY):
        return stop("Goal outcome could not be confirmed. Check the current work before continuing.")
    if not required_work_has_evidence(assignments, state):
        return stop("Goal evidence is missing from a required step. Check the work before continuing.")
    if decision["verdict"] == "met":
        return assignments, len(assignments), {**state, ROUND_RESULT_STATE_KEY: {"status": "done"}}
    if decision.get("source") != "relay":
        return stop("Check the work before continuing.")
    if goal["iteration"] >= goal["maxRounds"]:
        return stop("Goal round limit reached. " + decision["feedback"])
    if decision["open"] == goal.get("open") and decision["evidenceHash"] == goal.get("evidenceHash"):
        return stop("No additional goal criteria passed. " + decision["feedback"])

    iteration = goal["iteration"] + 1
    round_id = f'{goal["goalId"]}_goal_{iteration}'
    original = state["_relay_goal_assignments"]
    team = parent.get("teamSnapshot")
    planned = compile_assignment_work_graph([
        {**item, "assignmentId": str(uuid5(NAMESPACE_URL, f"{round_id}/{i}"))}
        for i, item in enumerate(original)
    ], purpose="accomplish", team_snapshot=team)
    manifest = {
        **create_round_manifest(source="goal", purpose="accomplish", address=parent["address"],
                                assignments=planned, team_snapshot=team, project_snapshot=parent.get("projectSnapshot"),
                                collaboration_id=parent["collaborationId"], round_id=round_id),
        "parentRoundId": parent["roundId"], "workScope": parent["workScope"],
        "goalMode": {**goal, "driver": "relay", "iteration": iteration, "open": decision["open"], "feedback": decision["feedback"],
                     "evidenceHash": decision["evidenceHash"]},
        **({"delegationCandidates": parent["delegationCandidates"]} if parent.get("delegationCandidates") else {}),
    }
    clean = {key: value for key, value in state.items()
             if key not in (ROUND_RESULT_STATE_KEY, WORK_RESULTS, "_relay_goal_decision")}
    return planned, 0, {**clean, MANIFEST: manifest}
