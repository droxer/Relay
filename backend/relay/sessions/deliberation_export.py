"""Rebuild a discussion from its immutable assignments and completed replies."""
from __future__ import annotations

from typing import Any

from ..core.discussion import discussion_stage
from ..collaboration.deliberation import parse_submission
from .bridge import extract_last_assistant_text


def export_discussion(session: dict[str, Any], plan: dict[str, Any]) -> dict[str, Any]:
    topic = None
    for event in session["events"]:
        if event["type"] == "user.message":
            topic = event["text"]
        elif event["type"] == "collaboration.round.started" and event["manifest"]["roundId"] == plan["roundId"]:
            break
    assignments = {a["assignmentId"]: a for a in plan["assignments"]}
    names = plan.get("participantNames", {})
    if plan["deliberation"].get("conversational"):
        messages = []
        for run in session["agentRuns"]:
            assignment = assignments.get(run.get("assignmentId"))
            if not assignment or run.get("rewound") or run["status"] != "completed":
                continue
            log = run.get("agentLog") or ""
            messages.append({"agentId": assignment["agentId"], "name": names.get(assignment["agentId"]),
                             "runId": run["id"], "text": extract_last_assistant_text(log) or ""})
        return {"threadId": session["id"], "discussionId": plan["roundId"], "topic": topic,
                "mode": "conversation", "rounds": [{"round": 1, "messages": messages}]}
    rounds: list[dict[str, Any]] = []
    # The conductor reuses the same assignment IDs on every ballot. Only the
    # synthesis assignment closes a ballot, even when the arbiter spoke first.
    for run in session["agentRuns"]:
        assignment = assignments.get(run.get("assignmentId"))
        if not assignment or run.get("rewound"):
            continue
        if not rounds or rounds[-1]["decision"] is not None:
            rounds.append({"round": len(rounds) + 1, "submissions": [], "decision": None, "complete": False})
        current = rounds[-1]
        stage = discussion_stage(assignment)
        judge = stage == "summary"
        log = run.get("agentLog") or ""
        fields = None
        if run["status"] == "completed" and not run.get("outputTruncated"):
            fields = parse_submission(extract_last_assistant_text(log) or log, judge=judge)
        agent_id = assignment["agentId"]
        item: dict[str, Any] = {"agentId": agent_id, "name": names.get(agent_id), "runId": run["id"]}
        if fields:
            item.update(fields)
        else:
            item["unavailable"] = True
        if judge:
            current["decision"] = item
            current["complete"] = bool(fields) and len(current["submissions"]) == len(assignments) - 1 and all(
                not row.get("unavailable") for row in current["submissions"]
            )
        else:
            if plan["deliberation"].get("mode") == "open":
                item["stage"] = stage
            current["submissions"].append(item)
    return {"threadId": session["id"], "discussionId": plan["roundId"], "topic": topic,
            "mode": plan["deliberation"].get("mode", "independent"),
            "arbiterAgentId": plan["deliberation"]["arbiterAgentId"],
            "maxRounds": plan["deliberation"]["maxRounds"], "rounds": rounds}
