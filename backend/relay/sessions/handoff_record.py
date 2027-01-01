"""The handoff record a thread keeps: where it lives, and what a run recorded.

Only persisted artifact bytes are read here; the live tree is never opened on
the backend host and the daemon's paths are never touched. Everything this
module returns is attributed evidence: a snapshot describes what a run
reported, never what the workspace holds right now, and a checkpoint's claims
are never completion. A live read is the caller's job, through the daemon.
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Callable
from typing import Any

from ..core.workspace_artifacts import is_workspace_artifact
from .handoff_files import (
    handoff_checkpoint_file,
    legacy_handoff_checkpoint_file,
    records_handoff_files,
)

# Characters kept per file for display. A longer record is cut short, never
# silently: `truncated` says so.
CONTENT_LIMIT = 32 * 1024

# Historical checkpoints remain readable but never drive execution.
CHECKPOINT_LIMIT = 8192
_LIST_FIELDS = (
    "completed",
    "pending",
    "blockers",
    "failedApproaches",
    "verification",
    "dirtyFiles",
)


def _legacy_checkpoint(content: bytes | None, assignment_id: str | None) -> dict[str, Any]:
    if content is None:
        return {"status": "snapshot_missing"}
    if len(content) > CHECKPOINT_LIMIT:
        return {"status": "invalid"}
    try:
        data = json.loads(content)
    except (ValueError, UnicodeDecodeError, RecursionError):
        return {"status": "invalid"}
    if not isinstance(data, dict):
        return {"status": "invalid"}
    if not assignment_id or data.get("assignmentId") != assignment_id:
        return {"status": "stale"}
    claims: dict[str, Any] = {"assignmentId": assignment_id}
    for key in _LIST_FIELDS:
        value = data.get(key, [])
        if (
            not isinstance(value, list)
            or len(value) > 24
            or any(not isinstance(item, str) or len(item) > 1000 for item in value)
        ):
            return {"status": "invalid"}
        if key in data:
            claims[key] = value
    for key in ("nextAction", "workspaceRevision"):
        value = data.get(key)
        if value is not None:
            if not isinstance(value, str) or len(value) > 1000:
                return {"status": "invalid"}
            claims[key] = value
    return {"status": "recorded", "claims": claims}


def record_identity(
    session_id: str, task: dict[str, Any] | None = None
) -> tuple[str, str]:
    """The scope and directory id this thread's record belongs to.

    Every run of one automation shares that automation's record; any other
    thread owns its own. The id is what keeps one thread from reading
    another's record.
    """
    routine_id = (task or {}).get("sourceRoutineId")
    if isinstance(routine_id, str) and routine_id:
        return "automation", routine_id
    return "thread", session_id


def record_paths(
    session_id: str, task: dict[str, Any] | None = None
) -> dict[str, tuple[str, ...]]:
    """Every name this thread's notes and checkpoint may carry, newest first.

    The checkpoint is named beside its notes, including the pre-rename name a
    run dispatched before the rename may have written.
    """
    notes = records_handoff_files(session_id, task=task)
    checkpoints: list[str] = []
    for path in notes:
        for candidate in (
            handoff_checkpoint_file(path),
            legacy_handoff_checkpoint_file(path),
        ):
            if candidate and candidate not in checkpoints:
                checkpoints.append(candidate)
    return {"notes": notes, "checkpoint": tuple(checkpoints)}


def _newest_artifact(
    session: dict[str, Any], paths: tuple[str, ...]
) -> dict[str, Any] | None:
    """The newest recorded artifact for one of ``paths``.

    Only the daemon-reported relative path counts: an artifact without one
    cannot be attributed to this thread's record directory, so it is never
    guessed into it.
    """
    newest: dict[str, Any] | None = None
    for artifact in session.get("artifacts") or []:
        if not is_workspace_artifact(artifact):
            continue
        if artifact.get("workspaceRelativePath") not in paths:
            continue
        if newest is None or (artifact.get("createdAt") or "") >= (
            newest.get("createdAt") or ""
        ):
            newest = artifact
    return newest


def _latest_run(session: dict[str, Any]) -> dict[str, Any] | None:
    runs = session.get("agentRuns") or []
    if not runs:
        return None
    run = runs[-1]
    return {
        "id": run.get("id"),
        "assignmentId": run.get("assignmentId"),
        "agentId": run.get("logicalAgentId"),
        "status": run.get("status"),
        "startedAt": run.get("startedAt"),
    }


def _content_entry(
    artifact: dict[str, Any] | None, content: bytes | None
) -> dict[str, Any]:
    if artifact is None:
        return {"status": "missing", "path": None, "content": None}
    entry: dict[str, Any] = {
        "path": artifact.get("workspaceRelativePath"),
        "artifactId": artifact.get("id"),
        "runId": artifact.get("agentRunId"),
        "createdAt": artifact.get("createdAt"),
        "sha256": hashlib.sha256(content).hexdigest() if content is not None else None,
        "bytes": len(content) if content is not None else 0,
    }
    if content is None:
        # The daemon snapshots only small document types; an indexed record
        # with no bytes is known to exist, and known to be unread here.
        return {**entry, "status": "unavailable", "content": None, "truncated": False}
    text = content.decode("utf-8", errors="replace")
    return {
        **entry,
        "status": "recorded",
        "content": text[:CONTENT_LIMIT],
        "truncated": len(text) > CONTENT_LIMIT,
    }


def read_record(
    session: dict[str, Any],
    *,
    task: dict[str, Any] | None = None,
    read_content: Callable[[str], bytes | None],
) -> dict[str, Any]:
    """What this thread's runs recorded about the handoff record.

    ``read_content`` reads one artifact's persisted bytes, and returns None
    when no snapshot was kept.
    """
    scope, records_id = record_identity(session["id"], task)
    paths = record_paths(session["id"], task)
    latest_run = _latest_run(session)
    notes_artifact = _newest_artifact(session, paths["notes"])
    checkpoint_artifact = _newest_artifact(session, paths["checkpoint"])
    notes_bytes = read_content(notes_artifact["id"]) if notes_artifact else None
    checkpoint_bytes = (
        read_content(checkpoint_artifact["id"]) if checkpoint_artifact else None
    )
    notes = _content_entry(notes_artifact, notes_bytes)
    checkpoint = _content_entry(checkpoint_artifact, checkpoint_bytes)
    if checkpoint["status"] == "recorded":
        verified = _legacy_checkpoint(
            checkpoint_bytes, (latest_run or {}).get("assignmentId")
        )
        checkpoint = {
            **checkpoint,
            "status": verified["status"],
            "claims": verified.get("claims"),
        }
    return {
        "sessionId": session["id"],
        "scope": scope,
        "recordsId": records_id,
        "paths": {"notes": list(paths["notes"]), "checkpoint": list(paths["checkpoint"])},
        "notes": notes,
        "checkpoint": checkpoint,
        "latestRun": latest_run,
    }
