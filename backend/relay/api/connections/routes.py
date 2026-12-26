"""Signed-in service authorization and per-work access configuration."""

from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.responses import RedirectResponse

from ...connections.service import ConnectionService, MailAuthorizationError, thread_grant_target
from ...core.connections import ConnectionError, MAIL_PROVIDERS
from ...security.request_auth import require_user_session, user_session_token_from_request
from ..actors import get_session_header_for_actor, get_task_for_actor, request_actor
from ..bodies import JsonBodyDep
from ..deps import AppContext, AppContextDep
from .work import validate_work
from ...persistence.engine import store_transaction

router = APIRouter()


@contextmanager
def connection_errors() -> Iterator[None]:
    try:
        yield
    except ConnectionError as error:
        raise HTTPException(error.status, error.code) from error


def service(ctx: AppContext) -> ConnectionService:
    if ctx.connections is None:
        raise HTTPException(503, "connections_not_configured")
    return ctx.connections


def owner(request: Request, ctx: AppContext, response: Response | None = None) -> str:
    account = require_user_session(request, ctx.auth_store)
    if response is not None:
        response.headers["Cache-Control"] = "private, no-store"
    return account.get("userId") or account["id"]


@router.get("/connection-providers")
def catalog(request: Request, response: Response, ctx: AppContextDep) -> dict[str, Any]:
    owner(request, ctx, response)
    return {"providers": service(ctx).catalog()}


@router.get("/connections")
def list_connections(request: Request, response: Response, ctx: AppContextDep) -> dict[str, Any]:
    return {"connections": service(ctx).list(owner(request, ctx, response))}


@router.post("/connections/authorizations")
def start(request: Request, ctx: AppContextDep, *, body: JsonBodyDep) -> dict[str, str]:
    user = owner(request, ctx)
    retry_after = ctx.auth_rate_limiter.consume(f"connection-auth:{user}")
    if retry_after is not None:
        raise HTTPException(429, "connection_rate_limited", headers={"Retry-After": str(retry_after)})
    provider, return_to, reconnect = body.get("provider"), body.get("returnTo", "/settings/connections"), body.get("reconnectId")
    if not isinstance(provider, str) or not isinstance(return_to, str) or (reconnect is not None and not isinstance(reconnect, str)):
        raise HTTPException(400, "connection_authorization_invalid")
    read_bodies = body.get("readMessageBodies")
    if "readMessageBodies" in body and (provider != "gmail" or not isinstance(read_bodies, bool)):
        raise HTTPException(400, "connection_authorization_invalid")
    with connection_errors():
        url = service(ctx).start(user, user_session_token_from_request(request) or "", provider, return_to,
                                 reconnect, read_message_bodies=read_bodies)
    return {"url": url}


@router.get("/connections/callback/{provider}")
def callback(provider: str, request: Request, ctx: AppContextDep) -> RedirectResponse:
    user = owner(request, ctx)
    params = request.query_params
    error = params.get("error", "")
    organization_policy = error == "admin_policy_enforced"
    record = None
    with connection_errors():
        try:
            record, return_to = service(ctx).complete(user, user_session_token_from_request(request) or "", provider,
                params.get("state", ""), code=params.get("code"), denied=bool(error), organization_policy=organization_policy)
            result = "connected" if record else "cancelled" if error == "access_denied" else "failed"
        except MailAuthorizationError as failure:
            return_to = failure.return_to
            result = _MAIL_CALLBACK_ERRORS.get(failure.code, "failed")
    if provider in MAIL_PROVIDERS:
        url = urlsplit(return_to)
        query = [(key, value) for key, value in parse_qsl(url.query, keep_blank_values=True)
                 if key not in {"connectionResult", "connectionResultId"}]
        query.append(("connectionResult", result))
        if record:
            query.append(("connectionResultId", record["id"]))
        return_to = urlunsplit(url._replace(query=urlencode(query)))
    return RedirectResponse(return_to, status_code=303, headers={"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"})


_MAIL_CALLBACK_ERRORS = {
    "connection_organization_policy": "organization_policy",
    "connection_mailbox_unavailable": "mailbox_unavailable",
    "connection_identity_mismatch": "identity_mismatch",
    "connection_offline_access_required": "offline_access_required",
    "connection_permissions_invalid": "permissions_required",
}


@router.get("/connections/{connection_id}/resources")
def resources(connection_id: str, request: Request, response: Response, ctx: AppContextDep) -> dict[str, Any]:
    user = owner(request, ctx, response)
    with connection_errors():
        return service(ctx).resources(user, connection_id, request.query_params.get("cursor", ""))


@router.get("/connections/{connection_id}/usage")
def usage(connection_id: str, request: Request, response: Response, ctx: AppContextDep) -> dict[str, Any]:
    user = owner(request, ctx, response)
    with connection_errors():
        service(ctx)._connection(user, connection_id)
        return {"usage": service(ctx).store.usage(user, connection_id)}


@router.delete("/connections/{connection_id}")
def disconnect(connection_id: str, request: Request, ctx: AppContextDep) -> dict[str, bool]:
    user = owner(request, ctx)
    with connection_errors():
        service(ctx).disconnect(user, connection_id)
        for item in service(ctx).store.usage(user, connection_id):
            if item["targetType"] == "automation":
                try:
                    task = ctx.task_store.get_task(item["targetId"])
                except KeyError:
                    continue
                if task.get("routineState") == "active":
                    ctx.task_store.update_task(task["id"], {"routineState": "paused_by_relay",
                        "routinePauseReason": "connection_unavailable", "routineNextRunAt": None})
    return {"disconnected": True}


def target(request: Request, ctx: AppContext, kind: str, target_id: str) -> tuple[str, str, bool] | None:
    actor = request_actor(request, ctx.auth_store)
    if kind == "thread":
        thread = get_session_header_for_actor(ctx.session_store, target_id, actor, projection="task")
        if thread.get("ownerUserId") != actor["userId"]:
            raise HTTPException(404, "thread_not_found")
        run = ctx.daemon_store.active_run_request_for_session_any_node(target_id)
        return thread_grant_target(thread, run, ctx.task_store)
    if kind not in {"task", "automation"}:
        raise HTTPException(400, "connection_target_invalid")
    task = get_task_for_actor(ctx.task_store, target_id, actor)
    if task.get("ownerUserId") != actor["userId"]:
        raise HTTPException(404, "task_not_found")
    if bool(task.get("isRoutine")) != (kind == "automation"):
        raise HTTPException(400, "connection_target_invalid")
    return kind, target_id, bool(task.get("sourceRoutineId"))


@router.get("/connection-grants/{kind}/{target_id}")
def get_grants(kind: str, target_id: str, request: Request, response: Response, ctx: AppContextDep) -> dict[str, Any]:
    user = owner(request, ctx, response)
    resolved = target(request, ctx, kind, target_id)
    if resolved is None:
        return {"grants": [], "targetType": kind, "targetId": target_id, "readOnly": True}
    actual_kind, actual_id, readonly = resolved
    return {"grants": service(ctx).grants(user, actual_kind, actual_id),
        "targetType": actual_kind, "targetId": actual_id, "readOnly": readonly}


@router.put("/connection-grants/{kind}/{target_id}")
def save_grants(kind: str, target_id: str, request: Request, ctx: AppContextDep, *, body: JsonBodyDep) -> dict[str, Any]:
    user = owner(request, ctx)
    resolved = target(request, ctx, kind, target_id)
    if resolved is None or body.get("expectedTargetId", resolved[1]) != resolved[1]:
        raise HTTPException(409, "connection_grants_changed")
    actual_kind, actual_id, readonly = resolved
    if readonly:
        raise HTTPException(409, "connection_generated_task_read_only")
    with connection_errors(), store_transaction(service(ctx).store.engine):
        expected = body.get("expectedGrantIds", [])
        if not isinstance(expected, list):
            raise HTTPException(400, "connection_grants_invalid")
        work = ctx.task_store.get_task_record(actual_id, for_update=True) if actual_kind != "thread" else None
        saved = service(ctx).set_grants(user, actual_kind, actual_id, body.get("grants"), expected_ids=expected)
        if work:
            removing_only = len(saved) < len(expected) and all(g["id"] in expected for g in saved)
            validate_work(ctx, work, user, revoking=removing_only)
    return {"grants": saved, "targetType": actual_kind, "targetId": actual_id}


@router.delete("/connection-grants/thread/{thread_id}/{grant_id}")
def revoke_thread_grant(thread_id: str, grant_id: str, request: Request, ctx: AppContextDep) -> dict[str, bool]:
    """Revoke the exact direct Grant listed in Settings, even if a Task now governs the Thread."""
    user = owner(request, ctx)
    thread = get_session_header_for_actor(ctx.session_store, thread_id, request_actor(request, ctx.auth_store), projection="access")
    if thread.get("ownerUserId") != user:
        raise HTTPException(404, "thread_not_found")
    connections = service(ctx)
    current = connections.grants(user, "thread", thread_id)
    retained = [grant for grant in current if grant["id"] != grant_id]
    if len(retained) == len(current):
        raise HTTPException(409, "connection_grants_changed")
    with connection_errors():
        connections.set_grants(user, "thread", thread_id, retained, expected_ids=[g["id"] for g in current])
    return {"revoked": True}
