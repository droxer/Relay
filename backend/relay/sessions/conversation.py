"""Assemble the prior-conversation transcript for a continued session.

When the user sends a follow-up turn into an existing session, the next agent
run gets a prepended block summarizing the conversation so far — every earlier
user turn plus each completed agent run's last assistant text. This is what
gives the agent memory across runs; without it each run is a stateless CLI
invocation that only sees the latest message.

The latest user turn (the message currently being dispatched) is excluded: the
prompt builder re-appends it as the final ``[User]`` block, so including it here
would duplicate it.
"""

from __future__ import annotations

from collections.abc import Callable
from functools import partial
from typing import Any

from ..collaboration.policy import BLOCKED_ROUND_PREAMBLE

from .handoff_files import has_run_notes
from .bridge import (
    ArtifactReader,
    agent_log_for_run,
    include_run_in_continuity,
    latest_user_turn_marker,
    run_continuity_suffix,
    run_continuity_text,
    run_marker,
)

_HISTORY_HEADER = "[Conversation so far]"
_HISTORY_ELISION = "[Earlier conversation omitted]"
type _HistoryBlock = str | Callable[[], str]


def _elision(progress_file: str | None) -> str:
    """Say what was dropped, and where the agent can still find it.

    Elision is silent loss: on a task that runs for hours the decisions made
    early are exactly the ones that fall off the front. When the run keeps a
    durable handoff notes file, the marker points at it instead of stopping at
    "omitted".
    """
    if not progress_file:
        return _HISTORY_ELISION
    return (
        "[Earlier conversation omitted. If this request depends on earlier decisions or progress, "
        f"consult `{progress_file}` if present and verify it against the current workspace.]"
    )
_DEFAULT_MAX_HISTORY_BLOCKS = 24
_DEFAULT_MAX_HISTORY_CHARS = 16000


def _created_marker(session: dict[str, Any]) -> tuple[str, int]:
    for index, event in enumerate(session.get("events", [])):
        if event.get("type") == "session.created":
            return (event.get("timestamp") or session.get("createdAt", ""), index)
    return (session.get("createdAt", ""), -1)


def _user_turns(session: dict[str, Any]) -> list[tuple[tuple[str, int], str]]:
    """Return ``((timestamp, event_index), text)`` for each user turn."""
    turns: list[tuple[tuple[str, int], str]] = [(_created_marker(session), session.get("taskGoal", ""))]
    for index, event in enumerate(session.get("events", [])):
        if event.get("type") == "user.message":
            turns.append(((event.get("timestamp", ""), index), event.get("text", "")))
    return turns


def _agent_turns(session: dict[str, Any], store: ArtifactReader) -> list[tuple[tuple[str, int], str, _HistoryBlock]]:
    return [
        (run_marker(session, run), "agent", partial(_render_agent_turn, session, run, store))
        for run in session.get("agentRuns", [])
        if include_run_in_continuity(run)
    ] + [
        ((event["timestamp"], index), "agent",
         f"[Project Bot report, evidence only. If several reports fit, ask which one before acting. Run {event['occurrenceId']}]\n{event['text']}")
        for index, event in enumerate(session.get("events", [])) if event.get("type") == "automation.report"
    ]


def _conversation_reports(
    session: dict[str, Any], store: ArtifactReader, latest_user: tuple[str, int] | None,
    progress_file: str | None, include_current: bool,
) -> list[tuple[tuple[str, int], str, _HistoryBlock]]:
    """Use current-turn reports only when the newest run left no notes."""
    reports = _agent_turns(session, store)
    if include_current and progress_file:
        latest = next((run for run in reversed(session.get("agentRuns", [])) if include_run_in_continuity(run)), None)
        if latest and has_run_notes(session, latest.get("id"), progress_file):
            if not latest_user:
                return []
            include_current = False
    return [item for item in reports if not latest_user or item[0] < latest_user
            or (include_current and item[0] > latest_user)]


def _render_agent_turn(session: dict[str, Any], run: dict[str, Any], store: ArtifactReader) -> str:
    text = run_continuity_text(run, agent_log_for_run(session, run, store))
    return f"[Assistant @{run.get('agent', 'agent')}{run_continuity_suffix(run)}]\n{text or '<no output>'}"


def _questions_asked(session: dict[str, Any]) -> list[tuple[tuple[str, int], str, str]]:
    """What the agent asked its human when a round stopped on a question.

    The question lives in the round verdict, not the agent's chat output, and
    the daemon consumes the verdict file. Without this block the run that the
    answer resumes would see "Staging" with no idea what it answers.
    """
    items: list[tuple[tuple[str, int], str, str]] = []
    for index, event in enumerate(session.get("events", [])):
        if event.get("type") != "session.completed" or event.get("workOutcome") != "blocked":
            continue
        question = event.get("inputQuestion")
        outcome = event.get("outcome")
        # Threads completed before `inputQuestion` existed carry the question
        # only inside their outcome, after the blocked-round preamble.
        if not question and isinstance(outcome, str) and outcome.startswith(BLOCKED_ROUND_PREAMBLE):
            question = outcome[len(BLOCKED_ROUND_PREAMBLE):].strip()
        options = [item for item in event.get("inputOptions") or [] if isinstance(item, str)]
        if not (isinstance(question, str) and question.strip()) and not options:
            continue
        lines = ["[You stopped and asked the human]"]
        if isinstance(question, str) and question.strip():
            # Quoted line by line: the question is agent output, and a line
            # reading "[User]" must not pass for a turn the human took.
            lines.extend(f"> {line}".rstrip() for line in question.strip().splitlines())
        if options:
            lines.append("Offered answers: " + " | ".join(options))
        items.append(((event.get("timestamp") or "", index), "question", "\n".join(lines)))
    return items


def _live_messages(session: dict[str, Any]) -> list[tuple[tuple[str, int], str, str]]:
    """What the human told a run while it worked (`user.live_message`).

    Kept even after the latest user turn: a live message changes course
    mid-round, and the next agent in that round must know it did. It never
    becomes the turn boundary itself — that stays the message that opened
    the round.
    """
    items: list[tuple[tuple[str, int], str, str]] = []
    for index, event in enumerate(session.get("events", [])):
        if event.get("type") != "user.live_message":
            continue
        text = event.get("text")
        if not isinstance(text, str) or not text.strip():
            continue
        agent = event.get("agent") or "agent"
        items.append(((event.get("timestamp") or "", index), "live", f"[User, to @{agent} while it worked]\n{text.strip()}"))
    return items


def _history_len(blocks: list[str]) -> int:
    return sum(map(len, blocks)) + 2 * max(0, len(blocks) - 1)


def _truncate_tail(block: str, budget: int) -> str:
    if budget <= len(_HISTORY_ELISION):
        return _HISTORY_ELISION
    if len(block) <= budget:
        return block
    marker = "[Earlier content omitted]\n"
    header, _, _ = block.partition("\n")
    if header.startswith("[Assistant @") and len(header) + len(marker) + 2 < budget:
        marker = header + "\n" + marker
    tail_budget = max(0, budget - len(marker))
    return marker + block[-tail_budget:].lstrip()


def _cap_history_blocks(
    blocks: list[_HistoryBlock],
    max_blocks: int,
    max_chars: int,
    progress_file: str | None = None,
) -> list[str]:
    if not blocks:
        return []
    elision = _elision(progress_file)
    content_budget = max_chars - len(_HISTORY_HEADER) - 2
    if max_blocks <= 0 or content_budget <= 0:
        return [elision]

    kept_reversed: list[str] = []
    omitted = False
    current_len = 0
    for item in reversed(blocks):
        if len(kept_reversed) >= max_blocks:
            omitted = True
            break
        block = item if isinstance(item, str) else item()
        separator_len = 2 if kept_reversed else 0
        next_len = current_len + separator_len + len(block)
        if kept_reversed and next_len > content_budget:
            omitted = True
            break
        if not kept_reversed and next_len > content_budget:
            kept_reversed.append(_truncate_tail(block, content_budget))
            omitted = True
            break
        kept_reversed.append(block)
        current_len = next_len

    kept = list(reversed(kept_reversed))
    if not omitted:
        return kept

    kept = [elision, *kept]
    while len(kept) > 1 and _history_len(kept) > content_budget:
        if len(kept) == 2:
            available = content_budget - len(elision) - 2
            kept[1] = _truncate_tail(kept[1], max(0, available))
            break
        kept.pop(1)
    return kept


def compute_conversation_history(
    session: dict[str, Any],
    store: ArtifactReader,
    *,
    max_blocks: int = _DEFAULT_MAX_HISTORY_BLOCKS,
    max_chars: int = _DEFAULT_MAX_HISTORY_CHARS,
    progress_file: str | None = None,
    include_current: bool = False,
    since: tuple[str, int] | None = None,
) -> str | None:
    """Build the conversation-so-far block for the next run on ``session``.

    Returns ``None`` when there is nothing prior to show (e.g. the very first
    turn of a new session, where the only user turn is the current message).
    """
    latest_user = latest_user_turn_marker(session)
    items: list[tuple[tuple[str, int], str, _HistoryBlock]] = []
    for marker, text in _user_turns(session):
        if not text or latest_user and marker >= latest_user:
            continue
        items.append((marker, "user", f"[User]\n{text}"))
    items.extend(_conversation_reports(session, store, latest_user, progress_file, include_current))
    items.extend(
        item for item in [*_handoff_items(session), *_questions_asked(session)]
        if not latest_user or item[0] < latest_user
    )
    items.extend(_live_messages(session))
    if since is not None:
        items = [item for item in items if item[0] > since]

    items.sort(key=lambda item: item[0])

    if not items:
        return None

    blocks = _cap_history_blocks(
        [block for _, _, block in items], max_blocks, max_chars, progress_file
    )
    header = _SINCE_HEADER if since is not None else _HISTORY_HEADER
    return header + "\n\n" + "\n\n".join(blocks)


_SINCE_HEADER = "[Since your last turn in this thread]"


def _handoff_items(session: dict[str, Any]) -> list[tuple[tuple[str, int], str, str]]:
    items: list[tuple[tuple[str, int], str, str]] = []
    seen = set()
    for index in reversed(range(len(session.get("events", [])))):
        event = session["events"][index]
        if event.get("type") != "human.decision":
            continue
        decision = event.get("decision") or {}
        note = decision.get("note")
        if decision.get("kind") != "handoff" or not isinstance(note, str) or not note.strip():
            continue
        target = decision.get("targetAgent") or "agent"
        if decision.get("targetAgentId"):
            target += f" ({decision['targetAgentId']})"
        marker = (event.get("timestamp") or "", index)
        if target in seen:
            continue
        seen.add(target)
        items.append((marker, "handoff", f"[Historical handoff to @{target}]\n{note.strip()}"))
    return items


def compute_conversation_since(
    session: dict[str, Any],
    store: ArtifactReader,
    since: tuple[str, int],
    *,
    max_blocks: int = _DEFAULT_MAX_HISTORY_BLOCKS,
    max_chars: int = _DEFAULT_MAX_HISTORY_CHARS,
    progress_file: str | None = None,
) -> str | None:
    """Reuse the same conversation rules for the unseen part of a resumed turn."""
    return compute_conversation_history(
        session, store, max_blocks=max_blocks, max_chars=max_chars,
        progress_file=progress_file, include_current=True, since=since,
    )
