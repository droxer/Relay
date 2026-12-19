"""The signed-in person's notification inbox and which kinds they mute.

Every route answers only for the caller's own notices; an id that belongs to
someone else is ignored, never reported, so ids cannot be probed.
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, HTTPException, Query, Request, Response
from starlette.responses import JSONResponse

from ...notifications.rules import NOTIFICATION_KINDS
from ...notifications.watcher import recipient_id
from ...persistence.notification.store import MAX_LIST_LIMIT, DatabaseNotificationStore
from ...security.request_auth import require_user_session
from ..conditional_get import etag_matches, request_validator
from ..deps import AppContextDep, app_context
from ..bodies import JsonBodyDep

router = APIRouter()

# A mark-read or clear batch larger than the inbox can show is not a real request.
MAX_TARGET_IDS = MAX_LIST_LIMIT


def _store(request: Request) -> DatabaseNotificationStore:
    return app_context(request).notification_store


def _caller(request: Request, ctx: AppContextDep) -> str:
    return recipient_id(require_user_session(request, ctx.auth_store))


@router.get("/notifications", response_model=None)
def list_notifications(
    request: Request, ctx: AppContextDep, limit: int = Query(50, ge=1, le=MAX_LIST_LIMIT), view: str = "",
) -> dict[str, Any] | Response:
    user_id = _caller(request, ctx)
    store = _store(request)
    if view == "count":
        return _unread_count(store, user_id)
    validator = request_validator(request)
    etag, inbox = store.read_versioned_inbox(user_id, limit, lambda version: etag_matches(validator, version))
    headers = {"Cache-Control": "no-store", "ETag": etag.decode("ascii")}
    return Response(status_code=304, headers=headers) if inbox is None else JSONResponse(inbox, headers=headers)


def _target_ids(body: dict[str, Any]) -> list[str] | None:
    """``{"ids": [...]}`` names notices; ``{"all": true}`` (None) names all."""
    if body.get("all") is True:
        return None
    ids = body.get("ids")
    if not isinstance(ids, list) or not all(isinstance(item, str) and item for item in ids):
        raise HTTPException(400, "ids must be a list of notification ids, or pass all: true.")
    if len(ids) > MAX_TARGET_IDS:
        raise HTTPException(400, f"ids may name at most {MAX_TARGET_IDS} notifications.")
    return ids


def _unread_count(store: DatabaseNotificationStore, user_id: str) -> dict[str, Any]:
    return {"unreadCount": store.count_unread(user_id)}


@router.post("/notifications/read")
def mark_notifications_read(
    request: Request, ctx: AppContextDep, *, _request_body: JsonBodyDep,
) -> dict[str, Any]:
    """Body ``{"ids": [...]}`` marks those read; ``{"all": true}`` marks all."""
    user_id = _caller(request, ctx)
    ids = _target_ids(_request_body)
    store = _store(request)
    store.mark_read(user_id, ids)
    return _unread_count(store, user_id)


@router.post("/notifications/clear")
def clear_notifications(
    request: Request, ctx: AppContextDep, *, _request_body: JsonBodyDep,
) -> dict[str, Any]:
    """Body ``{"ids": [...]}`` clears those; ``{"all": true}`` empties the inbox."""
    user_id = _caller(request, ctx)
    ids = _target_ids(_request_body)
    store = _store(request)
    store.clear(user_id, ids)
    return _unread_count(store, user_id)


@router.get("/notifications/preferences")
def get_notification_preferences(request: Request, ctx: AppContextDep) -> dict[str, Any]:
    return {"mutedKinds": _store(request).muted_kinds(_caller(request, ctx)), "kinds": list(NOTIFICATION_KINDS)}


@router.put("/notifications/preferences")
def put_notification_preferences(
    request: Request, ctx: AppContextDep, *, _request_body: JsonBodyDep,
) -> dict[str, Any]:
    user_id = _caller(request, ctx)
    muted = _request_body.get("mutedKinds")
    if not isinstance(muted, list) or not all(isinstance(kind, str) for kind in muted):
        raise HTTPException(400, "mutedKinds must be a list of notification kinds.")
    unknown = sorted(set(muted) - set(NOTIFICATION_KINDS))
    if unknown:
        raise HTTPException(400, f"Unknown notification kind(s): {', '.join(unknown)}.")
    kinds = [kind for kind in NOTIFICATION_KINDS if kind in muted]
    return {"mutedKinds": _store(request).set_muted_kinds(user_id, kinds), "kinds": list(NOTIFICATION_KINDS)}


@router.get("/notifications/decision-email")
def get_decision_email(request: Request, ctx: AppContextDep) -> dict[str, bool]:
    account = require_user_session(request, ctx.auth_store)
    return {"available": bool(account.get("email")) and ctx.decision_email_available,
            "enabled": ctx.notification_store.decision_email_enabled(recipient_id(account))}


@router.put("/notifications/decision-email")
def put_decision_email(request: Request, ctx: AppContextDep, *, _request_body: JsonBodyDep) -> dict[str, bool]:
    account = require_user_session(request, ctx.auth_store)
    enabled = _request_body.get("enabled")
    if not isinstance(enabled, bool):
        raise HTTPException(400, "enabled must be a boolean.")
    available = bool(account.get("email")) and ctx.decision_email_available
    if enabled and not available:
        raise HTTPException(409, "Decision email is unavailable for this account.")
    ctx.notification_store.set_decision_email(recipient_id(account), enabled)
    return {"available": available, "enabled": enabled}
