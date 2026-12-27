"""Staging and downloading private Task attachments."""

from __future__ import annotations

from datetime import UTC, datetime
from io import BytesIO
from urllib.parse import quote
from uuid import UUID

from fastapi import APIRouter, HTTPException, Request, Response
from starlette.concurrency import run_in_threadpool

from ...core.task_attachments import MAX_TASK_ATTACHMENT_BYTES, TaskAttachment, TaskAttachmentError
from ...daemon_registry.records import DeletedDaemonNodeError
from ...persistence.db_time import parse_db_time
from ..actors import bearer_token, get_task_for_actor, request_actor
from ..deps import AppContextDep

router = APIRouter()


@router.post("/task-attachments", status_code=201)
async def upload_task_attachment(request: Request, ctx: AppContextDep) -> TaskAttachment:
    actor = await run_in_threadpool(request_actor, request, ctx.auth_store)
    filename = request.query_params.get("filename") or ""
    media_type = request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
    try:
        declared = int(request.headers.get("content-length", "0"))
    except ValueError as error:
        raise HTTPException(400, "Invalid Content-Length.") from error
    if declared > MAX_TASK_ATTACHMENT_BYTES:
        raise HTTPException(413, "Attachments must be at most 10 MiB.")
    content = BytesIO()
    async for chunk in request.stream():
        if content.tell() + len(chunk) > MAX_TASK_ATTACHMENT_BYTES:
            raise HTTPException(413, "Attachments must be at most 10 MiB.")
        content.write(chunk)
    retry_after = ctx.thread_image_rate_limiter.consume(f"task-attachment:{actor['userId']}")
    if retry_after is not None:
        raise HTTPException(
            429, "Too many attachment uploads. Try again shortly.", headers={"Retry-After": str(retry_after)},
        )
    try:
        return await run_in_threadpool(
            ctx.task_store.stage_task_attachment, actor["userId"], filename, content.getvalue(), media_type,
        )
    except TaskAttachmentError as error:
        raise HTTPException(400, str(error)) from error


@router.get("/tasks/{task_id}/attachments/{attachment_id}")
def download_task_attachment(task_id: str, attachment_id: str, request: Request, ctx: AppContextDep) -> Response:
    actor = request_actor(request, ctx.auth_store)
    task = get_task_for_actor(ctx.task_store, task_id, actor, record_view=True)
    if not any(item["id"] == attachment_id for item in task.get("attachments", [])):
        raise HTTPException(404, "Attachment unavailable.")
    stored = ctx.task_store.read_task_attachment(task_id, attachment_id)
    if stored is None:
        raise HTTPException(404, "Attachment unavailable.")
    attachment, content = stored
    disposition = "inline" if attachment["mediaType"].startswith("image/") and request.query_params.get("download") != "1" else "attachment"
    return Response(content, media_type=attachment["mediaType"], headers={
        "Cache-Control": "private, no-store",
        "Content-Disposition": f"{disposition}; filename*=UTF-8''{quote(attachment['filename'], safe='')}",
        "X-Content-Type-Options": "nosniff",
    })


@router.get("/daemon-nodes/{sandbox_id}/task-attachments/{attachment_id}")
def daemon_task_attachment(sandbox_id: str, attachment_id: str, request: Request, ctx: AppContextDep) -> Response:
    try:
        ctx.registry.assert_node_event_authorized(sandbox_id, bearer_token(request))
    except DeletedDaemonNodeError as error:
        raise HTTPException(410, str(error)) from error
    except (PermissionError, KeyError) as error:
        raise HTTPException(401, "Unauthorized daemon node.") from error
    command_id = request.query_params.get("commandId") or ""
    try:
        command_id = str(UUID(command_id))
    except ValueError as error:
        raise HTTPException(404, "Attachment unavailable.") from error
    lease_id = request.query_params.get("leaseId")
    record = ctx.daemon_store.get_command(command_id) if lease_id else None
    command = (record or {}).get("command") or {}
    task_id = (command.get("workspaceScope") or {}).get("taskId")
    expires = parse_db_time((record or {}).get("leaseExpiresAt"))
    if not (
        record and record.get("nodeId") == sandbox_id and record.get("status") == "dispatched"
        and record.get("leaseId") == lease_id and expires and expires > datetime.now(UTC)
        and command.get("type") == "run.start" and task_id
        and any(item["id"] == attachment_id for item in command.get("taskAttachments", []))
    ):
        raise HTTPException(404, "Attachment unavailable.")
    if validator := request.headers.get("if-none-match"):
        digest = ctx.task_store.task_attachment_digest(task_id, attachment_id)
        if digest and validator == f'"{digest}"':
            return Response(status_code=304, headers={"Cache-Control": "private, no-store"})
    stored = ctx.task_store.read_task_attachment(task_id, attachment_id)
    if stored is None:
        raise HTTPException(404, "Attachment unavailable.")
    attachment, content = stored
    return Response(content, media_type=attachment["mediaType"], headers={
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
    })
