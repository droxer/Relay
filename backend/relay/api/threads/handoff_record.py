"""A thread's handoff record: the recorded snapshot, and a live read on request.

The snapshot is what this thread's runs reported; the live read asks the
thread's own Computer for the file as it is now. Neither is completion: a
record is attributed evidence, and only the person decides what it means.
Reads are confined to this thread's own record directory — an automation's
runs share that automation's record, and no other record is reachable here.
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, HTTPException, Request
from starlette.concurrency import run_in_threadpool

from ...core.ids import new_database_id
from ...sessions.handoff_record import read_record
from ...tasks.produced_files import live_status
from ...tasks.workspace import recorded_session_workspace
from ..actors import get_session_header_for_actor, request_actor
from ..computers.workspace_transport import (
    dispatch_workspace_command,
    live_workspace_file,
    raise_workspace_error,
    workspace_binding_command,
    workspace_binding_target,
)
from ..deps import AppContext, AppContextDep

router = APIRouter()


def _record_task(ctx: AppContext, session: dict[str, Any]) -> dict[str, Any] | None:
    """The task whose record directory this thread writes, if it runs one.

    An automation occurrence records under its automation's id, so the scope
    follows the run request that is executing, then the active round's task.
    """
    run_request = ctx.registry.daemon_store.active_run_request_for_session_any_node(
        session["id"]
    )
    task_id = (run_request or {}).get("taskId")
    if not task_id:
        active_round: dict[str, Any] = next(
            (
                item
                for item in session.get("collaborationRounds") or []
                if item.get("roundId") == session.get("activeRoundId")
            ),
            {},
        )
        scope = active_round.get("workScope") or {}
        task_id = scope.get("taskId") if scope.get("kind") == "task" else None
    if not task_id:
        return None
    try:
        return ctx.task_store.get_task(task_id)
    except (KeyError, FileNotFoundError):
        return None


async def _live_file(
    ctx: AppContext,
    session: dict[str, Any],
    node: dict[str, Any],
    layout: str,
    subpath: str,
    paths: list[str],
) -> dict[str, Any]:
    """Read the first of ``paths`` the Computer still has.

    A name the Computer does not know falls through to the next candidate, and
    every candidate missing means the record is not there. Any other failure
    is reported as it happened, never read as content.
    """
    for path in paths:
        try:
            event = await dispatch_workspace_command(
                ctx,
                node,
                workspace_binding_command(
                    routing_id=session["id"],
                    command_id=new_database_id(),
                    command_type="workspace.read",
                    path=path,
                    workspace_layout=layout,
                    workspace_subpath=subpath,
                ),
            )
            raise_workspace_error(event)
        except HTTPException as error:
            if error.status_code == 404:
                continue
            return {"status": live_status(error), "path": path, "content": None}
        file = live_workspace_file(event, path=path, metadata={})
        if file.get("isBinary"):
            return {**file, "status": "binary"}
        return {**file, "status": "recorded"}
    return {"status": "missing", "path": paths[0] if paths else None, "content": None}


async def _live_record(
    ctx: AppContext, session: dict[str, Any], record: dict[str, Any]
) -> dict[str, Any]:
    nodes = await run_in_threadpool(ctx.registry.monitor_nodes)
    binding = recorded_session_workspace(session, nodes)
    if not binding:
        return {"status": "workspace-not-created", "notes": None, "checkpoint": None}
    try:
        node, layout, subpath = workspace_binding_target(nodes, binding)
    except HTTPException as error:
        return {"status": live_status(error), "notes": None, "checkpoint": None}
    notes, checkpoint = await _live_pair(ctx, session, node, layout, subpath, record)
    return {"status": "ok", "notes": notes, "checkpoint": checkpoint}


async def _live_pair(
    ctx: AppContext,
    session: dict[str, Any],
    node: dict[str, Any],
    layout: str,
    subpath: str,
    record: dict[str, Any],
) -> tuple[dict[str, Any], dict[str, Any]]:
    notes = await _live_file(ctx, session, node, layout, subpath, record["paths"]["notes"])
    checkpoint = await _live_file(
        ctx, session, node, layout, subpath, record["paths"]["checkpoint"]
    )
    return notes, checkpoint


@router.get("/threads/{session_id}/handoff-record")
async def read_thread_handoff_record(
    session_id: str, request: Request, ctx: AppContextDep, source: str = "snapshot"
) -> dict[str, Any]:
    if source not in ("snapshot", "live"):
        raise HTTPException(400, "source must be snapshot or live.")
    actor = await run_in_threadpool(request_actor, request, ctx.auth_store)
    session = await run_in_threadpool(
        get_session_header_for_actor, ctx.session_store, session_id, actor
    )
    task = await run_in_threadpool(_record_task, ctx, session)
    reader = getattr(ctx.session_store, "read_artifact_content", None)

    def read_content(artifact_id: str) -> bytes | None:
        if not reader:
            return None
        try:
            return reader(session_id, artifact_id)
        except (KeyError, FileNotFoundError):
            # No persisted bytes for an indexed record: known to exist, not read.
            return None

    record = await run_in_threadpool(
        read_record, session, task=task, read_content=read_content
    )
    if source == "live":
        return {**record, "live": await _live_record(ctx, session, record)}
    return {**record, "live": None}
