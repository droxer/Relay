"""A private Agent lives and changes atomically with its Project."""
from typing import Any

from ..agents.creation import agent_profile, validate_agent_setup
from ..core.preset_avatars import is_preset_avatar_url
from ..core.role_charters import role_charter
from ..persistence.agent.store import new_agent_snapshot
from .manager import ManagerError, PROJECT_MEMBER_MAX_COUNT


def bot_name(ctx: Any, project: dict[str, Any], value: Any) -> str:
    if not isinstance(value, str) or len(value) > 64 or "@" in value or not value.isprintable():
        raise ManagerError("project_bot_name_invalid", 400)
    name = value.strip()
    if name and any(
        a["displayName"].lower() == name.lower() and not a.get("deletedAt")
        for a in ctx.agent_store.list_agents(supervisor_user_id=project["ownerUserId"])
    ):
        raise ManagerError("project_bot_name_taken", 400)
    return name


def private_bot_patch(ctx: Any, project: dict[str, Any], profile: Any) -> dict[str, Any]:
    current = project.get("botAgent")
    members = [m for m in project["members"] if not current or m["agentId"] != current["id"]]
    if profile is None:
        if not current:
            raise ManagerError("project_bot_not_found", 404)
        return {"botAgent": None, "botAgentId": None, "botName": "", "members": members}
    if not isinstance(profile, dict) or profile.keys() - {
        "computerId", "executorKind", "defaultRole", "roleLevel", "modelPolicy", "displayName",
        "profileImageUrl", "instructions",
    } or profile.get("computerId", project["computerId"]) != project["computerId"]:
        raise ManagerError("project_bot_invalid", 400)
    if len(members) >= PROJECT_MEMBER_MAX_COUNT:
        raise ManagerError("project_members_too_many", 400)
    name = bot_name(ctx, project, profile.get("displayName"))
    if not name:
        raise ManagerError("project_bot_name_invalid", 400)
    owner = project["ownerUserId"]
    body = {**profile, "computerId": project["computerId"], "displayName": name}
    # Bot presets are deliberately unavailable to ordinary Agents. Preserve
    # the original portrait on edits until the owner chooses a robot.
    previous_image = (current or {}).get("profileImageUrl")
    image = body.pop("profileImageUrl", None)
    if image is None:
        image = previous_image or "/avatars/project-bots/robot-01.svg"
    if image != previous_image and not is_preset_avatar_url("project-bots", image):
        raise ManagerError("project_bot_invalid", 400)
    if current and "instructions" not in body:
        body["instructions"] = current.get("instructions")
    validate_agent_setup(ctx, owner, body)
    try:
        agent = new_agent_snapshot(owner, agent_profile(body))
    except ValueError as error:
        raise ManagerError("project_bot_invalid", 400) from error
    agent["profileImageUrl"] = image
    if current:
        agent.update(id=current["id"], version=current["version"] + 1, createdAt=current["createdAt"])
    role = agent["defaultRole"]
    members.append({
        "agentId": agent["id"], "role": role, "enabled": True, "responsibilities": role_charter(role),
        **({"roleLevel": agent["roleLevel"]} if agent.get("roleLevel") else {}),
    })
    return {"botAgent": agent, "botAgentId": agent["id"], "botName": name, "members": members}
