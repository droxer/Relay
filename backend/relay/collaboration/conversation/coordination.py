"""Project Bot discussions use the same frozen assignments and durable chat cursor."""

from typing import Any

from ...core.discussion import OPEN_LIMIT


def instructions(
    context: dict[str, Any], manifest: dict[str, Any], assignments: list[dict[str, Any]],
    speaker: str, history: dict[str, Any],
) -> str:
    names = manifest["participantNames"]
    bot = manifest["deliberation"]["coordinatorAgentId"]
    project = manifest["projectSnapshot"]
    context["project"] = {key: project.get(key) for key in ("name", "goal", "context")}
    context["coordinator"] = names[bot]
    peers = [{"name": names[a["agentId"]], "role": a.get("role")} for a in assignments[1:]]
    size = OPEN_LIMIT - 1
    context["groups"] = [peers[i:i + size] for i in range(0, len(peers), size)]
    context["missing"] = [names[key] for key in history.get("missing", [])]
    if speaker != bot:
        return (
            "Answer the Project Bot's question for your role. Give evidence, a recommendation and "
            "uncertainties. Address prior claims where relevant. Leave follow-ups to the bot."
        )
    if not history.get("positions"):
        return (
            "You are the Project Bot. Frame the decision briefly, state constraints and assumptions, and ask "
            "each invited Agent a distinct question based on their role. Do not decide yet."
        )
    follow_up = (
        "The reply limit was reached. Close now and preserve unanswered questions."
        if history.get("limitReached") else
        "Only if a conflict or missing fact could change the decision, begin with @ followed by "
        "one exact available participant name and a space, then ask one new focused question. "
        "Otherwise close now."
    )
    return (
        f"As Project Bot, {follow_up} When closing, do not start with @. Give one concise recommendation "
        "or status update. Attribute evidence, dissent and missing input. Never infer agreement from "
        "silence. State what would change the answer, suggest next steps by Agent and ask only for "
        "outstanding owner decisions. Nothing has been assigned or started."
    )


def coordinated_turn(
    assignments: list[dict[str, Any]], history: dict[str, Any], target: str | None, limit: int,
) -> tuple[int, dict[str, Any]]:
    """Walk every group in order, then alternate bot questions and invited replies."""
    messages = history["positions"]
    missing = history.get("missing", [])
    heard = {m["agentId"] for m in messages}
    for index, assignment in enumerate(assignments):
        if assignment["agentId"] not in heard and assignment["agentId"] not in missing:
            return index, history
    # The bot opens once and returns after the last peer, even at the limit.
    bot = assignments[0]["agentId"]
    if messages[-1]["agentId"] != bot or len(messages) == 1:
        return 0, history
    if target and target != bot and target not in missing and not history.get("limitReached"):
        if messages[-1] not in messages[:-1]:
            calls = history.get("followUps", 0) + 1
            index = next(i for i, item in enumerate(assignments) if item["agentId"] == target)
            return index, {**history, "followUps": calls, "limitReached": calls >= limit}
    return len(assignments), history
