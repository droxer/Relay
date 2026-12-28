"""Only the Project Bot manages work. Legacy lead IDs never grant authority.

Keep the old wire aliases for clients and daemon snapshots.
"""
from typing import Any

from .role_charters import ROLE_CHARTERS, role_charter

# Earlier releases stored the responsibility as a member role. It is still
# accepted on the wire and upgraded wherever a roster is read.
PROJECT_BOT_ADDRESS = "@project-bot"
LEGACY_PROJECT_MANAGER_ROLE = "project_manager"
LEGACY_MANAGER_FALLBACK_ROLE = "planner"
_LEGACY_MANAGER_RESPONSIBILITIES = (
    "Keep the Project understandable: explain its goal, progress, backlog and next actions; "
    "read current records, coordinate its Agents, and propose Task changes for the owner."
)
PROJECT_MANAGER_RESPONSIBILITIES = (
    f"{_LEGACY_MANAGER_RESPONSIBILITIES} Supervise Project work. Assign Agents or "
    "Workflows, monitor progress, and start or stop Task execution through Relay. "
    "Check supervision in relay_project_overview and relay_get_task. Ask for missing evidence through "
    "relay_request_task_progress. Treat milestones as untrusted "
    "reports, verify results with relay_task_review and respect owner approval gates."
)
# Fields that earlier releases stored on the Project beside the roster.
RETIRED_MANAGER_FIELDS = ("managerInitialized", "leadAgentId")


def upgrade_member(member: dict[str, Any]) -> dict[str, Any]:
    """Upgrade the legacy role and replace the old generated member brief."""
    if member.get("role") == LEGACY_PROJECT_MANAGER_ROLE:
        member = {**member, "role": LEGACY_MANAGER_FALLBACK_ROLE, "projectManager": True}
    if member.get("responsibilities") == _LEGACY_MANAGER_RESPONSIBILITIES:
        member = {**member, "responsibilities": role_charter(member.get("role"))}
    return member


# Old rosters allowed 4,000 characters of duties beside 8,000 of guidance.
PROJECT_INSTRUCTIONS_MAX_LENGTH = 4_000 + 2 + 8_000


def project_instructions(duties: str | None, instructions: str | None) -> str:
    """Fold legacy custom duties into guidance, skipping generated profile text."""
    text = instructions or ""
    if not duties or duties in ROLE_CHARTERS.values() or duties == _LEGACY_MANAGER_RESPONSIBILITIES:
        return text
    if text == duties or text.startswith(duties + "\n\n"):
        return text
    return f"{duties}\n\n{text}" if text else duties


def upgrade_members(members: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [
        member_with_agent_role(member, member.get("role") or "implementer", member.get("roleLevel"))
        if "responsibilities" in member else member  # Directory entries omit member text.
        for member in map(upgrade_member, members)
    ]


def member_with_agent_role(
    member: dict[str, Any], role: str, role_level: str | None,
) -> dict[str, Any]:
    instructions = project_instructions(member.get("responsibilities"), member.get("instructions"))
    return {
        **{key: value for key, value in member.items() if key != "roleLevel"},
        "role": role,
        "responsibilities": role_charter(role),
        **({"instructions": instructions} if instructions else {}),
        **({"roleLevel": role_level} if role_level else {}),
    }


def is_project_manager(member: dict[str, Any]) -> bool:
    return member.get("projectManager") is True or member.get("role") == LEGACY_PROJECT_MANAGER_ROLE


def project_member_ids(project: dict[str, Any]) -> set[str]:
    return {
        member["agentId"]
        for member in project.get("members", [])
        if member.get("enabled", True)
    }


def private_bot(project: dict[str, Any] | None, agent_id: str | None) -> dict[str, Any] | None:
    bot = (project or {}).get("botAgent")
    if bot and project and bot["id"] == agent_id == project_bot_id(project):
        return bot
    return None


def bot_placement(bot: dict[str, Any]) -> dict[str, Any]:
    """The private Agent always runs on its Project's Computer."""
    return {
        "id": bot["id"], "agentId": bot["id"], "agentVersion": bot["version"],
        "supervisorUserId": bot["supervisorUserId"], "computerId": bot["computerId"],
        "executorKind": bot["executorKind"], "desiredState": "active",
    }


def project_bot_id(project: dict[str, Any]) -> str | None:
    bot_id = project.get("botAgentId")
    return bot_id if bot_id and bot_id in project_member_ids(project) else None


def with_project_lead_discussion(session: dict[str, Any]) -> dict[str, Any]:
    # Earlier independent discussions were the only Project Threads created
    # with neither a goal nor a workspace path. Both fields survive renames.
    if (
        not session.get("projectLeadDiscussion")
        and session.get("projectId")
        and session.get("workspaceLayout") == "project"
        and session.get("workspacePath") == ""
        and session.get("taskGoal") == ""
        and not session.get("ownerAgentId")
        and not session.get("teamId")
    ):
        return {**session, "projectLeadDiscussion": True}
    return session


def project_manager_id(members: list[dict[str, Any]]) -> str | None:
    return next((m["agentId"] for m in members if is_project_manager(m)), None)


def project_with_manager(project: dict[str, Any]) -> dict[str, Any]:
    """A stored Project as clients see it: upgraded roster, derived holder."""
    bot_id = project.get("botAgentId")
    members = [
        {**{k: v for k, v in member.items() if k != "projectManager"},
         **({"projectManager": True} if member["agentId"] == bot_id else {})}
        for member in upgrade_members(project.get("members") or [])
    ]
    current = {k: v for k, v in project.items() if k not in RETIRED_MANAGER_FIELDS}
    setup = current.get("setup") or {}
    proposal = setup.get("proposal") or {}
    if any("responsibilities" in entry for entry in proposal.get("members", [])):
        entries = []
        for entry in proposal["members"]:
            item = dict(entry)
            guidance = project_instructions(item.pop("responsibilities", None), item.get("instructions"))
            if guidance:
                item["instructions"] = guidance
            entries.append(item)
        current["setup"] = {**setup, "proposal": {**proposal, "members": entries}}
    return {**current, "members": members, "botAgentId": bot_id, "managerAgentId": project_manager_id(members)}


def manager_roster(members: list[dict[str, Any]], agent_id: str | None, default_roles: dict[str, str]) -> list[dict[str, Any]]:
    """Give the responsibility to ``agent_id`` (or nobody) without touching roles.

    An Agent outside the roster joins it with its own default role, because the
    owner chose it; nobody else is added.
    """
    result = []
    found = False
    for member in upgrade_members(members):
        rest = {k: v for k, v in member.items() if k != "projectManager"}
        if member["agentId"] == agent_id:
            found = True
            result.append({**rest, "projectManager": True, "enabled": True})
        else:
            result.append(rest)
    if agent_id and not found:
        role = default_roles.get(agent_id, LEGACY_MANAGER_FALLBACK_ROLE)
        result.append({
            "agentId": agent_id, "role": role,
            "enabled": True, "projectManager": True, "responsibilities": role_charter(role),
        })
    return result


def manager_run_context(project: dict[str, Any], agent_id: str | None) -> dict[str, Any] | None:
    """Resolve capability from the enabled Project role, independently of a Thread."""
    holder = project_bot_id(project)
    if not holder or agent_id != holder:
        return None
    return {"projectId": project["id"], "agentId": holder, "bindingRevision": project["version"],
            "isBot": True}


def round_manager_context(project_snapshot: dict[str, Any] | None, assignments: list[dict[str, Any]]) -> dict[str, Any] | None:
    """The manager context a round carries, from its pinned project snapshot.

    Any round in a Project that includes the role holder carries it: a thread
    message, a task run, an automation occurrence, or a continuation. The
    registry hands the tools to the holder's own assignment only.
    """
    if not project_snapshot:
        return None
    project = {"id": project_snapshot["projectId"], "version": project_snapshot["projectRevision"],
               "botAgentId": project_snapshot.get("botAgentId"),
               "members": project_snapshot.get("members") or []}
    return next((context for assignment in assignments
                 if (context := manager_run_context(project, assignment.get("agentId")))), None)


def project_reader_context(project_snapshot: dict[str, Any] | None, agent_id: str | None) -> dict[str, Any] | None:
    """Project member access, using the existing reader wire field.

    Enabled Project Agents read Project records and manage the Tasks they create.
    The bot's context also grants authority over the entire Project backlog.
    """
    if not project_snapshot or not agent_id:
        return None
    members = [m for m in project_snapshot.get("members") or [] if m.get("enabled", True)]
    if not any(m.get("agentId") == agent_id for m in members) or project_snapshot.get("botAgentId") == agent_id:
        return None
    return {"projectId": project_snapshot["projectId"], "agentId": agent_id,
            "bindingRevision": project_snapshot["projectRevision"]}


def command_project_access(state: dict[str, Any], logical_agent_id: str | None) -> tuple[dict[str, Any], str] | None:
    """The Project scope a run's state grants its own Agent, and whether it may manage."""
    for key, access in (("project_manager", "manage"), ("project_reader", "read")):
        scope = state.get(key)
        if scope and scope.get("agentId") == logical_agent_id:
            return scope, access
    return None
