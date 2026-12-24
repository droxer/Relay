"""Logical Agent creation, patch validation and snapshot normalization."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

from ..core.agent_delegation import delegation_agent_ids
from ..core.agent_names import generate_agent_name
from ..core.ids import new_database_id, now_iso
from ..core.model_policy import normalize_model_policy
from ..core.models import AGENT_NAMES, AGENT_ROLE_LEVELS, AGENT_ROLES
from ..core.preset_avatars import current_preset_avatar_url, validate_profile_image_url

AGENT_PATCH_FIELDS = frozenset(
    {
        "displayName",
        "profileImageUrl",
        "instructions",
        "skillPolicy",
        "toolPolicy",
        "modelPolicy",
        "defaultRole",
        "roleLevel",
        "enabled",
        "compatibilityKey",
        "delegationAgentIds",
    }
)
PLACEMENT_RELEVANT_AGENT_FIELDS = frozenset({"instructions", "skillPolicy", "toolPolicy", "modelPolicy"})


def new_agent_snapshot(
    supervisor_user_id: str,
    payload: dict[str, Any],
    *,
    name_taken: Callable[[str], bool] | None = None,
) -> dict[str, Any]:
    supervisor_user_id = supervisor_user_id.strip()
    raw_display_name = payload.get("displayName")
    if raw_display_name is not None and not isinstance(raw_display_name, str):
        raise ValueError("displayName must be a string.")
    display_name = raw_display_name.strip() if isinstance(raw_display_name, str) else ""
    if not display_name:
        display_name = generate_agent_name(taken=name_taken or (lambda _: False))
    executor_kind = _required_string(payload, "executorKind")
    default_role = _optional_string(payload, "defaultRole")
    if not default_role:
        raise ValueError("defaultRole is required.")
    if not supervisor_user_id:
        raise ValueError("supervisorUserId is required.")
    if executor_kind not in AGENT_NAMES:
        raise ValueError(f"executorKind must be one of: {', '.join(AGENT_NAMES)}.")
    if default_role not in AGENT_ROLES:
        raise ValueError(f"defaultRole must be one of: {', '.join(AGENT_ROLES)}.")
    role_level = _role_level(payload.get("roleLevel"))
    agent_id = new_database_id()
    profile_image_url = validate_profile_image_url("agents", agent_id, payload.get("profileImageUrl"))
    timestamp = now_iso()
    return {
        "id": agent_id,
        "supervisorUserId": supervisor_user_id,
        "displayName": display_name,
        "executorKind": executor_kind,
        "defaultRole": default_role,
        **({"roleLevel": role_level} if role_level else {}),
        **({"computerId": _optional_string(payload, "computerId")} if _optional_string(payload, "computerId") else {}),
        **(
            {"instructions": payload["instructions"].strip()}
            if isinstance(payload.get("instructions"), str) and payload["instructions"].strip()
            else {}
        ),
        **({"profileImageUrl": profile_image_url} if profile_image_url else {}),
        "skillPolicy": _policy(payload, "skillPolicy"),
        "toolPolicy": _policy(payload, "toolPolicy"),
        "modelPolicy": _policy(payload, "modelPolicy", executor_kind),
        "enabled": payload.get("enabled") is not False,
        "version": 1,
        "createdAt": timestamp,
        "updatedAt": timestamp,
    }


def updated_agent(
    agent_id: str,
    current: dict[str, Any],
    patch: dict[str, Any],
    ensure_unique_name: Callable[..., None],
) -> tuple[dict[str, Any], dict[str, Any], str]:
    unknown = set(patch) - AGENT_PATCH_FIELDS
    if unknown:
        raise ValueError(f"Unsupported agent field(s): {', '.join(sorted(unknown))}.")

    normalized = _normalize_agent_identity_patch(agent_id, current, patch, ensure_unique_name)
    normalized.update(_normalize_agent_runtime_patch(patch, current["executorKind"]))

    updated = {
        **current,
        **normalized,
        "version": int(current.get("version") or 1)
        + (1 if PLACEMENT_RELEVANT_AGENT_FIELDS.intersection(normalized) else 0),
        "updatedAt": now_iso(),
    }
    event_type = "agent.updated"
    if normalized.get("enabled") is False:
        event_type = "agent.disabled"
    elif normalized.get("enabled") is True and not current.get("enabled", True):
        event_type = "agent.enabled"
    return updated, normalized, event_type


def _normalize_agent_identity_patch(
    agent_id: str,
    current: dict[str, Any],
    patch: dict[str, Any],
    ensure_unique_name: Callable[..., None],
) -> dict[str, Any]:
    normalized: dict[str, Any] = {}
    if "delegationAgentIds" in patch:
        normalized["delegationAgentIds"] = delegation_agent_ids(patch["delegationAgentIds"])
    if "displayName" in patch:
        display_name = _required_string(patch, "displayName")
        ensure_unique_name(current["supervisorUserId"], display_name, exclude_id=agent_id)
        normalized["displayName"] = display_name
    if "profileImageUrl" in patch:
        normalized["profileImageUrl"] = validate_profile_image_url("agents", agent_id, patch["profileImageUrl"])
    if "compatibilityKey" in patch:
        normalized["compatibilityKey"] = _required_string(patch, "compatibilityKey")
    return normalized


def _normalize_agent_runtime_patch(patch: dict[str, Any], executor_kind: str) -> dict[str, Any]:
    normalized: dict[str, Any] = {}
    if "defaultRole" in patch:
        role = patch["defaultRole"]
        if not isinstance(role, str) or role.strip() not in AGENT_ROLES:
            raise ValueError(f"defaultRole must be one of: {', '.join(AGENT_ROLES)}.")
        normalized["defaultRole"] = role.strip()
    if "roleLevel" in patch:
        normalized["roleLevel"] = _role_level(patch["roleLevel"])
    if "instructions" in patch:
        normalized["instructions"] = patch["instructions"].strip() if isinstance(patch["instructions"], str) else ""
    for field in ("skillPolicy", "toolPolicy", "modelPolicy"):
        if field in patch:
            normalized[field] = _policy(patch, field, executor_kind)
    if "enabled" in patch:
        if not isinstance(patch["enabled"], bool):
            raise ValueError("enabled must be a boolean.")
        normalized["enabled"] = patch["enabled"]
    return normalized


def normalized_agent_snapshot(agent: dict[str, Any], supervisor_user_id: str | None = None) -> dict[str, Any]:
    owner = agent.get("supervisorUserId") or agent.get("userId") or supervisor_user_id
    image = agent.get("profileImageUrl")
    if current_preset_avatar_url(image) != image:
        agent = {**agent, "profileImageUrl": current_preset_avatar_url(image)}
    return {**agent, "supervisorUserId": owner} if owner else agent


def _required_string(payload: dict[str, Any], field: str) -> str:
    value = payload.get(field)
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{field} is required.")
    return value.strip()


def _optional_string(payload: dict[str, Any], field: str) -> str | None:
    value = payload.get(field)
    return value.strip() if isinstance(value, str) and value.strip() else None


def _role_level(value: Any) -> str | None:
    if value is None or (isinstance(value, str) and not value.strip()):
        return None
    if isinstance(value, str) and value.strip() in AGENT_ROLE_LEVELS:
        return value.strip()
    raise ValueError(f"roleLevel must be one of: {', '.join(AGENT_ROLE_LEVELS)}.")


def _policy(payload: dict[str, Any], field: str, executor_kind: str = "") -> dict[str, Any]:
    value = payload.get(field)
    if value is None:
        return {}
    if not isinstance(value, dict):
        raise ValueError(f"{field} must be an object.")
    if field == "modelPolicy":
        return normalize_model_policy(value, executor_kind)
    if value and field != "skillPolicy":
        raise ValueError(
            f"{field} is reserved until runtime enforcement is available; non-empty policies are not accepted."
        )
    return dict(value) if field == "skillPolicy" else {}
