"""Compute the prior-agent bridge string for a multi-agent session.

When a session contains runs from multiple agents, the daemon prompt for the
next agent gets a short prepended block summarizing completed current-turn
agent runs' last assistant text.
"""

from __future__ import annotations

import json
import re
from collections.abc import Iterator
from typing import Any, Protocol

from ..persistence.session.prompt_history import DeferredAgentLog
from .handoff_files import HANDOFF_FILE, has_run_notes


class ArtifactReader(Protocol):
    def read_artifact(self, session_id: str, artifact_id: str) -> str: ...


_NOISE_PREFIXES = ("○ ", "⏺ ")  # "○ ", "⏺ "
_ASSISTANT_SPLIT = re.compile(r"^● ", re.MULTILINE)  # "● "
_CONTINUITY_STATUSES = {None, "completed", "failed", "cancelled"}
_OUTPUT_TAIL_LINES = 20
_OUTPUT_TAIL_CHARS = 1200
_MAX_BRIDGE_CHARS = 16000
_MAX_BRIDGE_BLOCKS = 24


def extract_last_assistant_text(transcript: str) -> str | None:
    """Prefer structured runtime replies, falling back to rendered assistant lines.

    Returns ``None`` when no segment exists or when every segment is empty
    after stripping ``○``/``⏺`` noise lines.
    """
    if not transcript or not transcript.strip():
        return None
    reply = _extract_stream_json_assistant_text(transcript)
    if reply:
        return reply
    segments = _ASSISTANT_SPLIT.split(transcript)[1:]
    for segment in reversed(segments):
        cleaned = "\n".join(
            line
            for line in segment.split("\n")
            if not any(line.startswith(prefix) for prefix in _NOISE_PREFIXES)
        ).strip()
        if cleaned:
            return cleaned
    return None


def _extract_stream_json_assistant_text(transcript: str) -> str | None:
    """Extract the last assistant reply from a completed runtime's JSONL log."""
    events = _json_events_from_end(transcript)
    for event in events:
        event_type = event.get("type")
        result = event.get("result")
        if event_type == "result" and isinstance(result, str) and result.strip():
            return result.strip()
        if event_type == "text":
            part = event.get("part")
            if isinstance(part, dict) and isinstance(part.get("text"), str):
                text = part["text"]
                if not text.strip():
                    continue
                if event.get("delta") is True:
                    return _opencode_delta_reply(text, part.get("messageID"), events)
                return text.rstrip()
        message: Any = None
        if event_type == "item.completed":
            item = event.get("item")
            if isinstance(item, dict) and item.get("type") == "agent_message":
                message = item
        elif event_type == "assistant":
            message = event.get("message")
        elif event_type in ("message_end", "turn_end"):
            candidate = event.get("message")
            if isinstance(candidate, dict) and candidate.get("role") == "assistant":
                message = candidate
        elif event_type in ("message", "assistant_message", "agent_message"):
            candidate = event.get("message", event)
            if isinstance(candidate, dict) and candidate.get("role", "assistant") == "assistant":
                message = candidate
        text = _assistant_message_text(message)
        if text:
            return text
    return None


def _json_events_from_end(transcript: str) -> Iterator[dict[str, Any]]:
    for line in reversed(transcript.splitlines()):
        candidate = line.strip()
        if not candidate.startswith("{"):
            continue
        try:
            event = json.loads(candidate)
        except json.JSONDecodeError:
            continue
        if isinstance(event, dict):
            yield event


def _opencode_delta_reply(last: str, message_id: Any, events: Iterator[dict[str, Any]]) -> str | None:
    chunks = [last]
    for event in events:
        if event.get("type") != "text":
            if message_id is None and event.get("type") in ("tool_use", "reasoning", "error"):
                break
            continue
        if event.get("delta") is not True:
            break
        part = event.get("part")
        if not isinstance(part, dict):
            continue
        if part.get("messageID") != message_id:
            if message_id is None:
                break
            continue
        text = part.get("text")
        if isinstance(text, str):
            chunks.append(text)
    return "".join(reversed(chunks)).rstrip() or None


def _assistant_message_text(message: Any) -> str | None:
    if not isinstance(message, dict):
        return None
    text = message.get("text")
    if isinstance(text, str) and text.strip():
        return text.strip()
    content = message.get("content")
    if isinstance(content, str):
        return content.strip() or None
    if not isinstance(content, list):
        return None
    return "\n".join(
        block["text"].strip()
        for block in content
        if isinstance(block, dict)
        and block.get("type") in ("text", "output_text")
        and isinstance(block.get("text"), str)
        and block["text"].strip()
    ) or None


def include_run_in_continuity(run: dict[str, Any]) -> bool:
    return run.get("status") in _CONTINUITY_STATUSES


def run_continuity_suffix(run: dict[str, Any]) -> str:
    status = run.get("status") or "completed"
    if status == "completed":
        return ""
    if status == "failed":
        exit_code = run.get("exitCode")
        return f" - failed, exit {exit_code}" if exit_code is not None else " - failed"
    if status == "cancelled":
        return " - cancelled"
    return f" - {status}"


def _output_tail(transcript: str | None) -> str | None:
    if not transcript:
        return None
    lines = [
        line
        for line in transcript.splitlines()
        if line.strip() and not any(line.startswith(prefix) for prefix in _NOISE_PREFIXES)
    ]
    if not lines:
        return None
    tail = "\n".join(lines[-_OUTPUT_TAIL_LINES:]).strip()
    if len(tail) > _OUTPUT_TAIL_CHARS:
        tail = tail[-_OUTPUT_TAIL_CHARS:].lstrip()
    return tail or None


def run_continuity_text(run: dict[str, Any], transcript: str | None) -> str | None:
    assistant_text = extract_last_assistant_text(transcript) if transcript else None
    if assistant_text or (run.get("status") or "completed") == "completed":
        return assistant_text
    return _output_tail(transcript)


def _bridge_artifact_for_run(session: dict[str, Any], run: dict[str, Any]) -> dict[str, Any] | None:
    """Pick the artifact that carries the run's rendered transcript."""
    artifact_ids = run.get("artifactIds") or []
    artifacts = {a["id"]: a for a in session.get("artifacts", [])}
    for artifact_id in reversed(artifact_ids):
        artifact = artifacts.get(artifact_id)
        if not artifact:
            continue
        if artifact.get("kind") in ("command_log", "review", "agent_output"):
            return artifact
    return None


def _log_text(value: Any) -> str | None:
    if isinstance(value, DeferredAgentLog):
        return value.read()
    return value if isinstance(value, str) else None


def agent_log_for_run(session: dict[str, Any], run: dict[str, Any], store: ArtifactReader) -> str | None:
    """Return the run transcript without treating it as a user-visible artifact."""
    if (log := _log_text(run.get("agentLog"))) is not None:
        return log
    run_id = run.get("id")
    for event in reversed(session.get("events", [])):
        if event.get("type") == "agent.completed" and event.get("runId") == run_id:
            if (log := _log_text(event.get("agentLog"))) is not None:
                return log
    artifact = _bridge_artifact_for_run(session, run)
    if not artifact:
        return None
    try:
        return store.read_artifact(session["id"], artifact["id"])
    except (KeyError, FileNotFoundError):
        return None


def latest_user_turn_marker(session: dict[str, Any]) -> tuple[str, int] | None:
    """Return ``(timestamp, event_index)`` for the latest user turn."""
    markers: list[tuple[str, int]] = []
    if session.get("createdAt"):
        markers.append((session["createdAt"], -1))
    for index, event in enumerate(session.get("events", [])):
        if event.get("type") == "session.created" and event.get("timestamp"):
            markers.append((event["timestamp"], index))
        elif event.get("type") == "user.message" and event.get("timestamp"):
            markers.append((event["timestamp"], index))
    return max(markers) if markers else None


def latest_user_turn_text(session: dict[str, Any], *, fallback_goal: str | None = None) -> str:
    """Return the current prompt using the same turn boundary as continuity."""
    marker = latest_user_turn_marker(session)
    if marker and marker[1] >= 0:
        event = session["events"][marker[1]]
        if event.get("type") == "user.message":
            return event["text"]
    return fallback_goal if fallback_goal is not None else (session.get("taskGoal") or "")


def _run_timestamp(run: dict[str, Any]) -> str:
    return run.get("completedAt") or run.get("startedAt") or ""


def run_marker(session: dict[str, Any], run: dict[str, Any]) -> tuple[str, int]:
    timestamp = _run_timestamp(run)
    run_id = run.get("id")
    for index, event in enumerate(session.get("events", [])):
        if event.get("type") == "agent.completed" and event.get("runId") == run_id:
            return (event.get("timestamp") or timestamp, index)
    return (timestamp, -1)


def compute_prior_agent_bridge(
    session: dict[str, Any],
    agent: str,
    store: ArtifactReader,
    *,
    progress_file: str = HANDOFF_FILE,
) -> str | None:
    """Build the bridge string for the next run of ``agent`` on ``session``.

    When the latest run left no notes, share current-turn reports up to the prompt
    budget, including runs from the same agent. Older turns remain in
    ``prior_conversation``.
    """
    runs = session.get("agentRuns") or []
    latest_user = latest_user_turn_marker(session)
    prior_runs = [
        r
        for r in runs
        if include_run_in_continuity(r) and (not latest_user or run_marker(session, r) > latest_user)
    ]
    if not prior_runs or has_run_notes(session, prior_runs[-1].get("id"), progress_file):
        return None

    blocks: list[str] = []
    truncated = len(prior_runs) > _MAX_BRIDGE_BLOCKS
    used = 0
    for run in reversed(prior_runs[-_MAX_BRIDGE_BLOCKS:]):
        body = agent_log_for_run(session, run, store)
        text = run_continuity_text(run, body)
        blocks.append(f"[Previous from @{run.get('agent')}{run_continuity_suffix(run)}]\n{text or '<no output>'}")
        used += len(blocks[-1]) + (2 if len(blocks) > 1 else 0)
        if used > _MAX_BRIDGE_CHARS:
            truncated = True
            break

    if not truncated:
        return "\n\n".join(reversed(blocks))
    marker = (
        "[Earlier agent context omitted. If this assignment depends on that context, "
        f"consult the shared handoff notes ({progress_file}) if present and prior run logs.]"
    )
    budget = _MAX_BRIDGE_CHARS - len(marker) - 2
    kept: list[str] = []
    for block in blocks:
        remaining = budget - sum(len(item) + 2 for item in kept)
        if len(kept) >= _MAX_BRIDGE_BLOCKS or remaining <= 0:
            break
        if len(block) > remaining:
            if not kept:
                header, _, body = block.partition("\n")
                prefix = header + "\n[Earlier content omitted]\n"
                kept.append(prefix + body[-(remaining - len(prefix)):])
            break
        kept.append(block)
    return "\n\n".join([marker, *reversed(kept)])
