"""Freeze prior visible Thread messages before committing a discussion."""

import json
from typing import Any

from ..collaboration.conversation.mailbox import outbox
from ..collaboration.deliberation import parse_submission
from .bridge import ArtifactReader, agent_log_for_run, extract_last_assistant_text


def discussion_context(
    session: dict[str, Any], store: ArtifactReader, *, summary_of: str | None = None,
    archive: list[dict[str, Any]] | None = None,
) -> list[dict[str, str]]:
    if summary_of:
        plan = next(p for p in session["collaborationRounds"] if p["roundId"] == summary_of)
        speakers = {a["assignmentId"]: plan["participantNames"][a["agentId"]] for a in plan["assignments"]}
        bot = plan["deliberation"].get("coordinatorAgentId")
        # A prior answer does not satisfy a later question to the same peer.
        missing = {
            m["sourceRunId"]: plan["participantNames"][m["recipientId"]]
            for m in outbox(archive or [], bot)
            if m.get("sourceRunId") and m["position"] > 0 and m["status"] != "acknowledged"
        } if bot else {}
        messages = []
        heard = set()
        for run in session.get("agentRuns", []):
            name = speakers.get(run.get("assignmentId"))
            if not name or run.get("rewound") or run["status"] != "completed" or run.get("outputTruncated"):
                continue
            text = extract_last_assistant_text(agent_log_for_run(session, run, store) or "")
            if text and text.strip():
                heard.add(run["assignmentId"])
                messages.append({"speaker": name, "text": text.strip()[:4000]})
                if run["id"] in missing:
                    messages.append({"speaker": missing[run["id"]], "text": "[No reply to the follow-up question]"})
        if not messages:
            raise ValueError("No discussion replies are available to summarize.")
        if bot:
            source_runs = {run["id"] for run in session["agentRuns"] if run.get("assignmentId") in speakers}
            topic = session.get("taskGoal", "")
            for event in session["events"]:
                if event["type"] == "user.message":
                    topic = event["text"]
                if event["type"] == "agent.completed" and event["runId"] in source_runs:
                    break
            messages.insert(0, {"speaker": "user", "text": topic})
            messages.extend({"speaker": name, "text": "[No reply available]"}
                            for key, name in speakers.items() if key not in heard)
        return messages
    runs = {run["id"]: run for run in session.get("agentRuns", []) if run["status"] == "completed"
            and not run.get("rewound") and not run.get("outputTruncated")}
    discussion = {item["assignmentId"]: item.get("synthesizer", False)
                  for plan in session.get("collaborationRounds", []) if plan.get("deliberation") and not plan["deliberation"].get("conversational")
                  for item in plan["assignments"]}
    participants = {item["assignmentId"]: plan["participantNames"].get(item["agentId"])
                    for plan in session.get("collaborationRounds", [])
                    if (plan.get("deliberation") or {}).get("conversational") for item in plan["assignments"]}
    result = []
    remaining = 8000
    for event in reversed(session.get("events", [])):
        if event["type"] == "user.message":
            role, body = "user", event.get("text", "")
        elif event["type"] == "agent.completed" and (run := runs.get(event.get("runId"))):
            judge = discussion.get(run.get("assignmentId"))
            if judge is False:
                continue
            log = agent_log_for_run(session, run, store) or ""
            role, body = "assistant", extract_last_assistant_text(log) or ""
            if body and (name := participants.get(run.get("assignmentId"))):
                body = f"{name}: {body}"
            if judge:
                summary = parse_submission(body or log, judge=True)
                body = json.dumps(summary, ensure_ascii=False) if summary else ""
        else:
            continue
        if body:
            text = body[:min(remaining, 2000)]
            result.append({"role": role, "text": text})
            remaining -= len(text)
            if not remaining or len(result) == 12:
                break
    return result[::-1]
