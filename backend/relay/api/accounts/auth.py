from __future__ import annotations

from typing import Any, Literal, cast

from fastapi import APIRouter, HTTPException, Request, Response

from ...automations.service import automation_triggers_enabled
from ...core import deploy_config
from ...security.auth_rows import public_account
from ...security.auth_cache import has_accounts_cached
from ...security.request_auth import (
    USER_COOKIE_NAME,
    require_admin_session,
    require_user_session,
    user_session_cookie_attrs_for_request,
    user_session_cookie_scope,
    user_session_token_from_request,
)
from ...security.edge import client_ip
from ...computer.limits import decorate_account_limits
from ..deps import AppContextDep, app_context
from ..bodies import JsonBodyDep, string_field

router = APIRouter()


def _auth_rate_key(request: Request, scope: str, identity: str = "") -> str:
    return f"{scope}:{client_ip(request)}:{identity.strip().lower()}"


def _consume_auth_attempt(request: Request, key: str) -> None:
    retry_after = app_context(request).auth_rate_limiter.consume(key)
    if retry_after is not None:
        raise HTTPException(
            429,
            "Too many authentication attempts. Try again later.",
            headers={"Retry-After": str(retry_after)},
        )


@router.get("/auth/status")
def auth_status(request: Request, ctx: AppContextDep) -> dict[str, Any]:
    return {
        # Asked of the store once per process: accounts are never all
        # deleted, so a seen ``True`` holds (``security/auth_cache.py``).
        "requiresBootstrap": not has_accounts_cached(ctx.auth_store),
        # Public, so the sign-in screen can offer "Request access" only when
        # the waitlist routes are mounted.
        "waitlistEnabled": ctx.settings.waitlist_enabled,
        # Whether "Forgot password?" can deliver: self-serve reset needs mail.
        "passwordResetEnabled": ctx.password_reset.self_serve_enabled,
    }


@router.get("/auth/me")
def auth_me(request: Request, ctx: AppContextDep) -> dict[str, Any]:
    account = require_user_session(request, ctx.auth_store)
    return {
        "authenticated": True,
        "user": decorate_account_limits(ctx, public_account(account)),
        # Server switches every signed-in user's UI depends on; admin
        # settings are admin-only, and users edit automations too.
        "capabilities": {"automationTriggers": automation_triggers_enabled()},
    }


@router.patch("/auth/preferences")
def update_auth_preferences(
    request: Request, ctx: AppContextDep, *, _request_body: JsonBodyDep
) -> dict[str, Any]:
    account = require_user_session(request, ctx.auth_store)
    body = _request_body
    theme = string_field(body, "theme") if "theme" in body else None
    language = string_field(body, "language") if "language" in body else None
    onboarding = body.get("onboarding")
    if "onboarding" in body and not isinstance(onboarding, dict):
        raise HTTPException(400, "onboarding must be an object.")
    home_snoozes = body.get("homeSnoozes")
    if "homeSnoozes" in body and not isinstance(home_snoozes, dict):
        raise HTTPException(400, "homeSnoozes must be an object.")
    avatar = body.get("avatarPreset")
    if "avatarPreset" in body and not isinstance(avatar, str):
        raise HTTPException(400, "avatarPreset must be a string.")
    if all(value is None for value in (theme, language, onboarding, home_snoozes, avatar)):
        raise HTTPException(400, "theme, language, onboarding, homeSnoozes, or avatarPreset is required.")
    try:
        updated = ctx.auth_store.update_user_preferences(
            account["id"],
            theme=theme,
            language=language,
            onboarding=onboarding,
            avatar_preset=avatar,
            home_snoozes=home_snoozes,
        )
    except ValueError as error:
        raise HTTPException(400, str(error)) from error
    # The client replaces its session user with this response, so it must
    # carry the same decorated fields as /auth/me and /auth/login — dropping
    # them here would ungate the connect-computer CTA until the next reload.
    return {"user": decorate_account_limits(ctx, updated)}


@router.patch("/auth/profile")
def update_auth_profile(
    request: Request, ctx: AppContextDep, *, _request_body: JsonBodyDep
) -> dict[str, Any]:
    account = require_user_session(request, ctx.auth_store)
    name = string_field(_request_body, "displayName").strip()
    if not name or len(name) > 100:
        raise HTTPException(400, "Display name must be between 1 and 100 characters.")
    if not account.get("userId"):
        raise HTTPException(409, "This account has no linked user.")
    display_role = _request_body.get("displayRole")
    if "displayRole" in _request_body and (
        not isinstance(display_role, str)
        or len(display_role.strip()) > 60
        or not display_role.strip().isprintable()
    ):
        raise HTTPException(400, "Display role must be a single line of up to 60 characters.")
    ctx.auth_store.update_user(account["userId"], display_name=name, display_role=display_role)
    updated = ctx.auth_store.get_account_by_id(account["id"])
    assert updated is not None
    return {"user": decorate_account_limits(ctx, public_account(updated))}


@router.post("/auth/password")
def change_auth_password(
    request: Request, ctx: AppContextDep, *, _request_body: JsonBodyDep
) -> dict[str, bool]:
    account = require_user_session(request, ctx.auth_store)
    rate_key = _auth_rate_key(request, "change-password", account["id"])
    _consume_auth_attempt(request, rate_key)
    try:
        ctx.auth_store.change_password(
            account["id"], string_field(_request_body, "currentPassword"),
            string_field(_request_body, "newPassword"),
            user_session_token_from_request(request) or "",
        )
    except ValueError as error:
        raise HTTPException(400, str(error)) from error
    return {"ok": True}


@router.post("/auth/bootstrap")
def auth_bootstrap(
    request: Request,
    response: Response,
    ctx: AppContextDep,
    *,
    _request_body: JsonBodyDep,
) -> dict[str, Any]:
    body = _request_body
    rate_key = _auth_rate_key(request, "bootstrap")
    _consume_auth_attempt(request, rate_key)
    try:
        account = ctx.auth_store.bootstrap_with_token(
            string_field(body, "token"),
            string_field(body, "username"),
            string_field(body, "password"),
            string_field(body, "email"),
        )
    except ValueError as error:
        raise HTTPException(400, str(error)) from error
    app_context(request).auth_rate_limiter.reset(rate_key)
    session = ctx.auth_store.create_session(account["id"])
    attrs = user_session_cookie_attrs_for_request(
        request, max_age_seconds=ctx.auth_store.session_ttl_seconds
    )
    response.set_cookie(value=session["token"], **attrs)
    return {"user": account}


@router.post("/auth/login")
def auth_login(
    request: Request,
    response: Response,
    ctx: AppContextDep,
    *,
    _request_body: JsonBodyDep,
) -> dict[str, Any]:
    body = _request_body
    # `username` keeps its wire name but takes a username or an email.
    identifier = string_field(body, "username")
    rate_key = _auth_rate_key(request, "login", identifier)
    _consume_auth_attempt(request, rate_key)
    account = ctx.auth_store.authenticate(identifier, string_field(body, "password"))
    if not account:
        raise HTTPException(401, "Invalid username or password.")
    app_context(request).auth_rate_limiter.reset(rate_key)
    session = ctx.auth_store.create_session(account["id"])
    attrs = user_session_cookie_attrs_for_request(
        request, max_age_seconds=ctx.auth_store.session_ttl_seconds
    )
    response.set_cookie(value=session["token"], **attrs)
    return {"user": decorate_account_limits(ctx, public_account(account))}


@router.post("/auth/logout")
def auth_logout(
    request: Request, response: Response, ctx: AppContextDep
) -> dict[str, bool]:
    token = user_session_token_from_request(request)
    if token:
        ctx.auth_store.delete_session(token)
    # Deleting a cookie only works when the attributes match the ones it was
    # written with, so mirror the configured scope and SameSite here.
    response.delete_cookie(
        key=USER_COOKIE_NAME,
        path="/",
        httponly=True,
        # session_cookie_samesite() admits only these three values.
        samesite=cast(Literal["lax", "strict", "none"], deploy_config.session_cookie_samesite()),
        secure=deploy_config.cookie_is_secure(request.url.scheme),
        **user_session_cookie_scope(),
    )
    return {"ok": True}


@router.get("/admin/version")
def control_panel_version(request: Request, ctx: AppContextDep) -> dict[str, str]:
    require_admin_session(request, ctx.auth_store)
    return {"version": ctx.settings.control_panel_version}
