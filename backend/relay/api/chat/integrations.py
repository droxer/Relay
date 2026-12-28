from __future__ import annotations

from dataclasses import dataclass
import secrets
from typing import Any

from fastapi import APIRouter, HTTPException, Request
from starlette.concurrency import run_in_threadpool

from ...chat.project_bots import (
    CHANNEL_PROVIDERS,
    bound_project_summary,
    channel_is_eligible,
    integration_field,
)
from ...persistence.chat.coordination import ChatOperationInProgress
from ...persistence.project.store import ProjectVersionConflict
from ...persistence.sql import names_no_uuid_row
from ...projects.runtime import project_work_error
from ...security.request_auth import require_user_session
from ...security.user_handles import user_record
from ..actors import chat_service_user_header
from ..bodies import JsonBodyDep, string_field
from ..deps import AppContext, AppContextDep

router = APIRouter()


# ── Chat integrations ───────────────────────────────────────────────────

@dataclass(frozen=True)
class ChannelAccess:
    account: dict[str, Any]
    owner: str
    channel: dict[str, Any] | None = None


def _access(request: Request, ctx: AppContext, integration_id: str | None = None) -> ChannelAccess:
    account = require_user_session(request, ctx.auth_store)
    if not account.get("userId") or chat_service_user_header(request):
        raise HTTPException(403, "A personal Relay account is required.")
    access = ChannelAccess(account, account["userId"])
    if integration_id is not None:
        try:
            channel = ctx.chat_store.get_integration(integration_id)
        except KeyError as error:
            raise _chat_error(error) from error
        if channel.get("ownerUserId") != access.owner:
            raise HTTPException(404, "Chat integration record not found.")
        return ChannelAccess(access.account, access.owner, channel)
    return access


def _actor_name(account: dict[str, Any]) -> str:
    return str(account.get("username") or account.get("id") or account["userId"])


def _chat_error(error: Exception) -> HTTPException:
    if isinstance(error, ChatOperationInProgress):
        return HTTPException(409, str(error))
    if isinstance(error, KeyError):
        return HTTPException(404, "Chat integration record not found.")
    if isinstance(error, ValueError):
        return HTTPException(400, str(error))
    return HTTPException(500, "Chat integration operation failed.")


@router.get("/chat-integrations")
def list_chat_integrations(request: Request, ctx: AppContextDep) -> dict[str, Any]:
    access = _access(request, ctx)
    return {"integrations": ctx.chat_store.list_integrations(access.owner)}


@router.post("/chat-integrations", status_code=201)
def create_chat_integration(
    request: Request, ctx: AppContextDep, *, _request_body: JsonBodyDep
) -> dict[str, Any]:
    access = _access(request, ctx)
    body = _request_body
    try:
        integration = ctx.chat_store.create_integration(
            body, actor=_actor_name(access.account), owner_user_id=access.owner,
        )
    except (KeyError, ValueError) as error:
        raise _chat_error(error) from error
    return {"integration": integration}


@router.get("/chat-integrations/{integration_id}")
def get_chat_integration(
    integration_id: str, request: Request, ctx: AppContextDep
) -> dict[str, Any]:
    return {"integration": _access(request, ctx, integration_id).channel}


@router.patch("/chat-integrations/{integration_id}")
def update_chat_integration(
    integration_id: str,
    request: Request,
    ctx: AppContextDep,
    *,
    _request_body: JsonBodyDep,
) -> dict[str, Any]:
    account = _access(request, ctx, integration_id).account
    body = _request_body
    try:
        integration = ctx.chat_store.update_integration(integration_id, body, actor=_actor_name(account))
    except (KeyError, ValueError) as error:
        raise _chat_error(error) from error
    return {"integration": integration}


@router.post("/chat-integrations/{integration_id}/activations")
async def activate_chat_integration(integration_id: str, request: Request, ctx: AppContextDep) -> dict[str, Any]:
    account = (await run_in_threadpool(_access, request, ctx, integration_id)).account
    try:
        async with ctx.chat_store.provider_operation(integration_id):
            await run_in_threadpool(ctx.chat_store.validate_activation, integration_id)
            settings = await run_in_threadpool(ctx.chat_store.connection_settings, integration_id)
            if settings.get("provider") == "telegram":
                provisioned, message = await ctx.chat_provision(settings, integration_id)
                if not provisioned:
                    raise ValueError(message)
            else:
                message = "Integration activated."
            integration = await run_in_threadpool(
                ctx.chat_store.activate_integration, integration_id, actor=_actor_name(account)
            )
    except (KeyError, ValueError) as error:
        raise _chat_error(error) from error
    return {"integration": integration, "provisioning": {"ok": True, "message": message}}


@router.post("/chat-integrations/{integration_id}/health-checks")
async def check_chat_integration(integration_id: str, request: Request, ctx: AppContextDep) -> dict[str, Any]:
    account = (await run_in_threadpool(_access, request, ctx, integration_id)).account
    try:
        async with ctx.chat_store.provider_operation(integration_id):
            settings = await run_in_threadpool(ctx.chat_store.connection_settings, integration_id)
            provider_health = await ctx.chat_probe(settings)
            integration = await run_in_threadpool(
                ctx.chat_store.check_integration,
                integration_id,
                actor=_actor_name(account),
                provider_health=provider_health,
            )
    except (KeyError, ValueError) as error:
        raise _chat_error(error) from error
    return {"integration": integration}


@router.post("/chat-integrations/{integration_id}/webhook-secret-rotations")
async def rotate_telegram_webhook_secret(
    integration_id: str,
    request: Request,
    ctx: AppContextDep,
) -> dict[str, Any]:
    account = (await run_in_threadpool(_access, request, ctx, integration_id)).account
    try:
        async with ctx.chat_store.provider_operation(integration_id):
            return await _rotate_telegram_webhook_secret(integration_id, request, ctx, account)
    except ChatOperationInProgress as error:
        raise _chat_error(error) from error


async def _rotate_telegram_webhook_secret(
    integration_id: str,
    request: Request,
    ctx: AppContextDep,
    account: dict[str, Any],
) -> dict[str, Any]:
    try:
        await run_in_threadpool(ctx.chat_store.validate_telegram_webhook_rotation, integration_id)
        previous_settings = await run_in_threadpool(ctx.chat_store.connection_settings, integration_id)
        previous_secret = previous_settings.get("secrets", {}).get("webhookSecret")
        webhook_secret = secrets.token_urlsafe(32)
        integration = await run_in_threadpool(
            ctx.chat_store.set_telegram_webhook_secret,
            integration_id,
            webhook_secret,
            actor=_actor_name(account),
        )
        settings = await run_in_threadpool(ctx.chat_store.connection_settings, integration_id)
        provisioned, message = await ctx.chat_provision(settings, integration_id)
        if not provisioned:
            if isinstance(previous_secret, str) and previous_secret:
                restored, restore_message = await ctx.chat_provision(previous_settings, integration_id)
                if restored:
                    await run_in_threadpool(
                        ctx.chat_store.set_telegram_webhook_secret,
                        integration_id, previous_secret, actor=_actor_name(account),
                    )
                else:
                    raise ValueError(
                        f"{message} The previous webhook could not be restored ({restore_message}); "
                        "Relay retained the new secret to avoid rejecting a webhook that Telegram may have accepted."
                    )
            raise ValueError(message)
    except (KeyError, ValueError) as error:
        raise _chat_error(error) from error
    return {"integration": integration, "provisioning": {"ok": True, "message": message}}


@router.post("/chat-integrations/{integration_id}/telegram-webhooks")
async def register_telegram(integration_id: str, request: Request, ctx: AppContextDep) -> dict[str, Any]:
    await run_in_threadpool(_access, request, ctx, integration_id)
    try:
        async with ctx.chat_store.provider_operation(integration_id):
            settings = await run_in_threadpool(ctx.chat_store.connection_settings, integration_id)
            if settings["provider"] != "telegram" or settings["config"].get("delivery") != "relay":
                raise ValueError("A native Telegram channel is required.")
            ok, message = await ctx.chat_probe(settings)
            if ok:
                ok, message = await ctx.chat_provision(settings, integration_id)
            if not ok:
                raise ValueError(message)
            integration = await run_in_threadpool(ctx.chat_store.get_integration, integration_id)
            return {"integration": integration, "provisioning": {"ok": True, "message": message}}
    except (KeyError, ValueError) as error:
        raise _chat_error(error) from error


@router.post("/chat-integrations/{integration_id}/telegram-links")
@router.post("/chat-integrations/{integration_id}/feishu-links")
def link_channel_account(
    integration_id: str, request: Request, ctx: AppContextDep, *, _request_body: JsonBodyDep,
) -> dict[str, Any]:
    access = _access(request, ctx, integration_id)
    account = access.account
    provider = "telegram" if request.url.path.endswith("/telegram-links") else "feishu"
    user_id = access.owner
    if _request_body.get("userId", user_id) != user_id:
        raise HTTPException(403, "You can only link your own account.")
    try:
        integration = ctx.chat_store.link_channel_account(
            integration_id, provider, string_field(_request_body, "code"), user_id, actor=_actor_name(account),
        )
    except (KeyError, ValueError) as error:
        raise _chat_error(error) from error
    return {"integration": integration}


@router.post("/chat-integrations/{integration_id}/identity-links", status_code=201)
def add_chat_identity_link(
    integration_id: str,
    request: Request,
    ctx: AppContextDep,
    *,
    _request_body: JsonBodyDep,
) -> dict[str, Any]:
    access = _access(request, ctx, integration_id)
    account = access.account
    body = _request_body
    user_id = string_field(body, "userId")
    if user_id != access.owner:
        raise HTTPException(403, "You can only link your own account.")
    default_agent_id = string_field(body, "defaultAgentId")
    if not user_record(ctx.auth_store, user_id):
        raise HTTPException(404, "User not found.")
    if default_agent_id:
        agent = ctx.agent_store.get_agent(default_agent_id)
        if (
            not agent
            or agent.get("deletedAt")
            or not agent.get("enabled", True)
            or agent.get("supervisorUserId") != user_id
        ):
            raise HTTPException(
                400, "defaultAgentId must reference an enabled agent owned by the linked user."
            )
    try:
        integration = ctx.chat_store.add_identity_link(integration_id, body, actor=_actor_name(account))
    except (KeyError, ValueError) as error:
        raise _chat_error(error) from error
    return {"integration": integration}


@router.delete("/chat-integrations/{integration_id}/identity-links/{link_id}")
def delete_chat_identity_link(
    integration_id: str, link_id: str, request: Request, ctx: AppContextDep
) -> dict[str, Any]:
    account = _access(request, ctx, integration_id).account
    try:
        integration = ctx.chat_store.delete_identity_link(integration_id, link_id, actor=_actor_name(account))
    except (KeyError, ValueError) as error:
        raise _chat_error(error) from error
    return {"integration": integration}


@router.post("/chat-integrations/{integration_id}/allowed-conversations", status_code=201)
def add_chat_allowed_conversation(
    integration_id: str,
    request: Request,
    ctx: AppContextDep,
    *,
    _request_body: JsonBodyDep,
) -> dict[str, Any]:
    account = _access(request, ctx, integration_id).account
    body = _request_body
    try:
        integration = ctx.chat_store.add_allowed_conversation(integration_id, body, actor=_actor_name(account))
    except (KeyError, ValueError) as error:
        raise _chat_error(error) from error
    return {"integration": integration}


@router.delete("/chat-integrations/{integration_id}/allowed-conversations/{conversation_record_id}")
def delete_chat_allowed_conversation(
    integration_id: str,
    conversation_record_id: str,
    request: Request,
    ctx: AppContextDep,
) -> dict[str, Any]:
    account = _access(request, ctx, integration_id).account
    try:
        integration = ctx.chat_store.delete_allowed_conversation(integration_id, conversation_record_id, actor=_actor_name(account))
    except (KeyError, ValueError) as error:
        raise _chat_error(error) from error
    return {"integration": integration}


@router.put("/chat-integrations/{integration_id}/project-bot")
def bind_channel_project_bot(
    integration_id: str,
    request: Request,
    ctx: AppContextDep,
    *,
    _request_body: JsonBodyDep,
) -> dict[str, Any]:
    access = _access(request, ctx, integration_id)
    channel = access.channel
    assert channel is not None
    provider = str(channel.get("provider") or "")
    if provider not in CHANNEL_PROVIDERS:
        raise HTTPException(400, "Only Feishu and Telegram channels can bind to a Project Bot.")
    if "projectId" not in _request_body:
        raise HTTPException(400, "projectId is required.")
    raw_project_id = _request_body["projectId"]
    if raw_project_id is not None and (not isinstance(raw_project_id, str) or not raw_project_id.strip()):
        raise HTTPException(400, "projectId must be a project ID or null.")
    project_id = raw_project_id.strip() if isinstance(raw_project_id, str) else None
    field = integration_field(provider)
    target: dict[str, Any] | None = None
    if project_id is not None:
        if not channel_is_eligible(channel, access.owner):
            raise HTTPException(409, f"{provider}_connection_unavailable")
        if names_no_uuid_row(ctx.project_store.engine, project_id):
            raise HTTPException(404, "project_not_found")
        target = ctx.project_store.get_project(project_id)
        if not target or target["ownerUserId"] != access.owner:
            raise HTTPException(404, "project_not_found")
        if code := project_work_error(target):
            raise HTTPException(409, code)
        if not target.get("botAgent"):
            raise HTTPException(409, "project_bot_required")
    source = _request_body.get("expectedSourceProjectId")
    destination = _request_body.get("expectedDestinationChannelId", target.get(field) if target else None)
    if "expectedSourceProjectId" not in _request_body:
        # Older clients supplied only projectId. Capture their starting state
        # before acquiring the transfer lock so a racing move cannot overwrite it.
        source = next((p["id"] for p in ctx.project_store.list_projects(access.owner)
                       if p.get(field) == integration_id), None)
    if any(value is not None and not isinstance(value, str) for value in (source, destination)):
        raise HTTPException(400, "Expected binding IDs must be strings or null.")
    try:
        ctx.project_store.transfer_channel(
            access.owner, provider, integration_id, target,
            expected_source=source, expected_destination=destination,
        )
    except ProjectVersionConflict as error:
        raise HTTPException(409, "project_version_conflict") from error
    return {
        "integration": channel,
        "boundProject": bound_project_summary(target) if target is not None else None,
    }


@router.get("/chat-integrations/{integration_id}/audit")
def list_chat_integration_audit(
    integration_id: str, request: Request, ctx: AppContextDep, limit: int = 50
) -> dict[str, Any]:
    _access(request, ctx, integration_id)
    return {"events": ctx.chat_store.audit_events(integration_id, limit=limit)}
