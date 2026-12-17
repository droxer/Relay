from __future__ import annotations

from typing import Any

from fastapi import APIRouter, HTTPException, Request

from ...security.user_handles import user_record
from ..deps import AppContextDep
from ..actors import require_chat_service_request
from ..bodies import JsonBodyDep, string_field
from ..record_cursor import encode_record_cursor
from ..threads.reads import thread_list_position

router = APIRouter()


def _resolve_owner(ctx: AppContextDep, body: dict[str, Any]) -> dict[str, Any]:
    """Resolve the chat identity (and thus the owning user) or raise."""
    try:
        identity = ctx.chat_store.resolve_identity(body)
    except ValueError as error:
        raise HTTPException(400, str(error)) from error
    if not identity or not isinstance(identity.get("userId"), str) or not user_record(ctx.auth_store, identity["userId"]):
        raise HTTPException(404, "No active chat identity link is available for this conversation.")
    return identity


def _owned_by(session: dict[str, Any], user_id: str) -> bool:
    return session.get("ownerUserId") == user_id


@router.post("/internal/chat/identity/resolve")
def resolve_chat_identity(
    request: Request, ctx: AppContextDep, *, _request_body: JsonBodyDep
) -> dict[str, Any]:
    require_chat_service_request(request)
    body = _request_body
    return {"identity": _resolve_owner(ctx, body)}


@router.get("/internal/chat/integrations/runtime")
def runtime_chat_integrations(request: Request, ctx: AppContextDep) -> dict[str, Any]:
    """Active provider settings for the separately deployed chat webhook service."""
    require_chat_service_request(request)
    return {"integrations": ctx.chat_store.runtime_integrations()}


@router.post("/internal/chat/conversation/session")
def chat_conversation_session(
    request: Request, ctx: AppContextDep, *, _request_body: JsonBodyDep
) -> dict[str, Any]:
    """Resolve the live session a chat thread is currently bound to, if any."""
    require_chat_service_request(request)
    body = _request_body
    identity = _resolve_owner(ctx, body)
    record = ctx.chat_store.get_conversation_session({**body, "integrationId": identity["integrationId"]})
    if not record or not _owned_by(record, identity["userId"]) or not record.get("sessionId"):
        return {"session": None, "mapping": None}
    try:
        session = ctx.session_store.get_session(record["sessionId"])
    except KeyError:
        return {"session": None, "mapping": None}
    # Never surface another user's session, or a closed (archived) one.
    if not _owned_by(session, identity["userId"]) or session.get("archived") or session.get("deletionRequestedAt"):
        return {"session": None, "mapping": None}
    return {"session": session, "mapping": record}


@router.post("/internal/chat/conversation/sessions")
def chat_conversation_sessions(
    request: Request, ctx: AppContextDep, *, _request_body: JsonBodyDep
) -> dict[str, Any]:
    """List the owning user's open conversations for switch/list commands."""
    require_chat_service_request(request)
    body = _request_body
    identity = _resolve_owner(ctx, body)
    limit, before = thread_list_position(request)
    sessions, position = ctx.session_store.list_session_record_page(
        owner_user_id=identity["userId"], include_archived=False, limit=limit, before=before,
    )
    return {"sessions": sessions, "nextCursor": encode_record_cursor(position) if position else None}


@router.post("/internal/chat/conversation/mapping")
def chat_conversation_mapping(
    request: Request, ctx: AppContextDep, *, _request_body: JsonBodyDep
) -> dict[str, Any]:
    """Bind a chat thread to a session the resolved user owns."""
    require_chat_service_request(request)
    body = _request_body
    identity = _resolve_owner(ctx, body)
    session_id = string_field(body, "sessionId")
    if not session_id:
        raise HTTPException(400, "sessionId is required.")
    try:
        session = ctx.session_store.get_session_header(session_id)
    except KeyError:
        raise HTTPException(404, "Session not found.") from None
    if not _owned_by(session, identity["userId"]):
        raise HTTPException(403, "Session is owned by another user.")
    if session.get("archived") or session.get("deletionRequestedAt"):
        raise HTTPException(409, "Session is closed.")
    record = ctx.chat_store.set_conversation_session(
        {**body, "integrationId": identity["integrationId"]}, session_id, identity["userId"],
    )
    return {"mapping": record}
