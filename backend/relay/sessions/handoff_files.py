"""Names of the handoff notes a thread's agents keep in the shared workspace.

`.relay/threads/<threadId>/HANDOFF.md` (using `<routineId>` for automation runs)
is the free-form record agents read when they need earlier progress and
update for substantial work. Older records may also include a JSON checkpoint.
"""

from __future__ import annotations

from typing import Any

from ..core.workspace_layout import THREAD_RECORDS_DIR, THREAD_RECORDS_DIRS

HANDOFF_FILE = "HANDOFF.md"


def handoff_file(
    session_id: str, workspace_layout: str, *, records_dir: str = THREAD_RECORDS_DIR,
    task: dict[str, Any] | None = None,
) -> str:
    """Name the notes shared by an automation's runs, or owned by one thread.

    Automation identity keeps unrelated automations in a project separate.
    workspace_layout remains an argument for callers and older stored contexts;
    records_dir is the directory the receiving daemon keeps records in.
    """
    routine_id = (task or {}).get("sourceRoutineId")
    records_id = routine_id if isinstance(routine_id, str) and routine_id else session_id
    return f"{records_dir}/{records_id}/{HANDOFF_FILE}"


def records_handoff_files(session_id: str, *, task: dict[str, Any] | None = None) -> tuple[str, ...]:
    """Every records-directory name for these handoff notes, newest first."""
    return tuple(handoff_file(session_id, "", records_dir=directory, task=task) for directory in THREAD_RECORDS_DIRS)


def historical_checkpoints(notes: tuple[str, ...]) -> tuple[str, ...]:
    return tuple(path.removesuffix(".md") + ".json" for path in notes)


def has_run_notes(session: dict[str, Any], run_id: str | None, progress_file: str) -> bool:
    """Only the source run's own record can replace its conversational fallback."""
    return bool(run_id) and any(
        item.get("agentRunId") == run_id
        and item.get("kind") == "workspace_file"
        and item.get("workspaceRelativePath") == progress_file
        for item in session.get("artifacts", [])
    )
