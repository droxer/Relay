"""Discussion contract shared by intake and roster validation."""

from typing import Any

OPEN_LIMIT = 6
INDEPENDENT_LIMIT = 12
OPEN_ROUNDS = 2
MAX_ROUNDS = 5
REPORT_RUNTIMES = ("codex", "claude", "pi")
EXTENDED_RUNTIMES = ("opencode", "antigravity")
RUNTIMES = REPORT_RUNTIMES + EXTENDED_RUNTIMES


def discussion_stage(assignment: dict[str, Any]) -> str:
    if assignment.get("synthesizer"):
        return "summary"
    return "reply" if assignment.get("discussionReply") else "opening"
