"""Retire completed output copies without invalidating daemon delivery evidence."""

from typing import Any

from sqlalchemy import cast, false, func, select, update
from sqlalchemy.dialects.postgresql import JSONB

from .session.retained_log import retained_log
from .sql import names_no_uuid_row
from .tables.daemon import active_run_request, commands, run_requests, runs, terminal_daemon_record


def _contains_log(conn: Any, logs: Any, original: str) -> Any:
    if conn.dialect.name == "postgresql":
        return cast(logs, JSONB).contains([original])
    entries = func.json_each(logs).table_valued("value")
    return select(entries.c.value).where(entries.c.value == original).exists()


def _replace_log(state: dict[str, Any], original: str, retained: str) -> dict[str, Any]:
    logs = state.get("agent_logs")
    if not isinstance(logs, list) or original not in logs:
        return state
    return {**state, "agent_logs": [retained if log == original else log for log in logs]}


def retire_copies(conn: Any, session_id: str, run_id: str, original: str, retained: str) -> bool:
    """Return False while the run still needs its output for recovery."""
    request = run_requests.c
    if conn.scalar(select(request.id).where(
        request.session_id == session_id, active_run_request,
    ).limit(1)):
        return False

    # Later commands can carry earlier runs' logs in their handoff state.
    # Match whole records so quoted text in a user message stays untouched.
    match = runs.c.id == run_id if not names_no_uuid_row(conn, run_id) else false()
    if original and original != retained:
        match = _contains_log(conn, commands.c.command["state"]["agent_logs"], original) | match
    copies = (
        select(commands.c.id, commands.c.command, runs.c.id.label("run_id"))
        .join(runs, runs.c.command_id == commands.c.id)
        .where(runs.c.session_id == session_id, match, terminal_daemon_record(commands))
        .order_by(commands.c.id).with_for_update(of=commands)
    )
    rows = conn.execute(copies).all()
    for row in rows:
        terminal = row.command.get("_terminalEvent") or {}
        if row.run_id == run_id and terminal.get("_durableReport"):
            last = terminal.get("lastOutputSequence")
            accepted = row.command.get("_outputSequences", {}).get("_durable", -1)
            if not isinstance(last, int) or accepted < last:
                return False
    if original == retained or not original:
        return True
    for row in rows:
        command = dict(row.command)
        terminal = command.get("_terminalEvent") or {}
        if row.run_id == run_id and terminal.get("agentLog") == original:
            command["_terminalEvent"] = {**terminal, "agentLog": retained}
        if isinstance(command.get("state"), dict):
            command["state"] = _replace_log(command["state"], original, retained)
        if command != row.command:
            conn.execute(update(commands).where(commands.c.id == row.id).values(command=command))
    requests = select(request.id, request.state).where(
        request.session_id == session_id, ~active_run_request,
        _contains_log(conn, request.state["agent_logs"], original),
    ).order_by(request.id).with_for_update()
    for key, state in conn.execute(requests):
        cleaned = _replace_log(state, original, retained)
        conn.execute(update(run_requests).where(request.id == key).values(state=cleaned))
    return True


def _contains_frames(source: list[str], frames: list[str]) -> bool:
    remaining = iter(source)
    return all(frame in remaining for frame in frames)


def completion_reply(conn: Any, events: Any, session_id: str, run_id: str, log: str) -> str | None:
    retained = retained_log(log)
    if log.strip() and retained != "" and "[... output omitted ...]" not in log:
        return retained
    recovered = _streamed_reply(conn, events, session_id, run_id)
    if recovered is None:
        return None
    if not log.strip() or retained == "":
        return recovered
    if retained is None:
        return None
    # A truncated completion can still hold the only copy of the final
    # reply. Only substitute a stream that contains its surviving frames.
    header, separator, body = retained.partition("\nstdout:\n")
    frames = (body if separator else retained).splitlines()
    stream = recovered.splitlines()
    if _contains_frames(stream, frames):
        return header + separator + recovered if separator else recovered
    return retained if _contains_frames(frames, stream) else None


def _streamed_reply(conn: Any, events: Any, session_id: str, run_id: str) -> str | None:
    """Reassemble split JSONL frames only when the completion is incomplete."""
    statement = select(events.c.payload).where(
        events.c.session_id == session_id,
        events.c.type.in_(("agent.output", "agent.output.batch")),
        events.c.payload["runId"].as_string() == run_id,
    ).order_by(events.c.sequence).execution_options(yield_per=8)
    chunks = []
    remaining = 4 * 1024 * 1024
    with conn.execute(statement) as rows:
        for payload in rows.scalars():
            entries = payload.get("entries", [payload])
            if not isinstance(entries, list):
                return None
            for entry in entries:
                if not isinstance(entry, dict):
                    return None
                if entry.get("stream") != "stdout":
                    continue
                chunk = entry.get("text") or ""
                if not isinstance(chunk, str):
                    return None
                remaining -= len(chunk)
                if remaining < 0:
                    return None
                chunks.append(chunk)
    stdout = "".join(chunks)
    if not stdout.strip():
        return ""
    if not stdout.lstrip().startswith("{"):
        return None
    return retained_log(stdout)
