"""Team membership, workflow defaults and snapshot validation."""

from __future__ import annotations

from typing import Any

from ..collaboration.contracts import member_configs, text_list
from ..collaboration.styles import validate_collaboration_style
from ..core.ids import new_database_id, now_iso
from ..core.preset_avatars import validate_profile_image_url
from ..core.team_workflows import is_workflow_team, workflow_fields
from ..core.workflow_selection import workflow_id_for_style
from ..core.workflows import team_workflows, validate_default_workflow

TEAM_FIELDS = frozenset(
    {
        "name",
        "profileImageUrl",
        "leadAgentId",
        "memberAgentIds",
        "computerId",
        "enabled",
        "memberConfigs",
        "acceptanceCriteria",
        "collaborationStyle",
        "humanApproval",
        "projectId",
        "workflowSteps",
        "defaultWorkflowId",
        "projectWorkflowDefaults",
    }
)


class TeamValidationError(ValueError):
    def __init__(self, code: str, message: str | None = None):
        self.code = code
        super().__init__(message or code)


def without_member(current: dict[str, Any], members: list[str], agent_id: str) -> tuple[dict[str, Any], dict[str, Any]]:
    """The team after `agent_id` leaves, and the patch that records it.

    A departing lead hands the lead to the first remaining member. A team left
    with nobody on it cannot run, so it is disabled rather than left enabled
    with no lead; it stays editable and can be restaffed.
    """
    lead = current.get("leadAgentId")
    if lead == agent_id:
        lead = members[0] if members else None
    patch: dict[str, Any] = {
        "memberAgentIds": members,
        "leadAgentId": lead,
        **({} if members else {"enabled": False}),
    }
    updated = {
        **current,
        **patch,
        "memberConfigs": {key: value for key, value in current.get("memberConfigs", {}).items() if key in members},
        "updatedAt": now_iso(),
    }
    return updated, patch


def new_team(owner_user_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    if is_workflow_team(payload) and set(payload) - TEAM_FIELDS:
        raise ValueError("Unsupported workflow Team fields.")
    owner_user_id = owner_user_id.strip()
    if not owner_user_id:
        raise ValueError("ownerUserId is required.")
    name = _required_name(payload.get("name"))
    members = payload.get("memberAgentIds")
    lead = payload.get("leadAgentId")
    if (
        not isinstance(members, list)
        or not members
        or any(not isinstance(member, str) or not member.strip() for member in members)
    ):
        raise TeamValidationError("team_members_required")
    if len(set(members)) != len(members):
        raise TeamValidationError("team_members_duplicate")
    if not isinstance(lead, str) or lead not in members:
        raise TeamValidationError("team_lead_not_member")
    team_id = new_database_id()
    profile_image_url = validate_profile_image_url("teams", team_id, payload.get("profileImageUrl"))
    timestamp = now_iso()
    team = {
        **workflow_fields(payload),
        "id": team_id,
        "ownerUserId": owner_user_id,
        "name": name,
        **({"profileImageUrl": profile_image_url} if profile_image_url else {}),
        "leadAgentId": lead,
        "memberAgentIds": list(members),
        **(
            {"computerId": payload["computerId"]}
            if isinstance(payload.get("computerId"), str) and payload["computerId"]
            else {}
        ),
        "memberConfigs": member_configs(payload.get("memberConfigs", {}), members),
        "acceptanceCriteria": text_list(payload.get("acceptanceCriteria", []), "acceptanceCriteria"),
        **(
            {"collaborationStyle": validate_collaboration_style(payload["collaborationStyle"])}
            if payload.get("collaborationStyle") is not None
            else {}
        ),
        **({"humanApproval": True} if _human_approval(payload.get("humanApproval")) else {}),
        "enabled": payload.get("enabled") is not False,
        "createdAt": timestamp,
        "updatedAt": timestamp,
    }

    if "defaultWorkflowId" in payload:
        team["defaultWorkflowId"] = validate_default_workflow(team, payload["defaultWorkflowId"])
    return team


def normalized_team_snapshot(team: dict[str, Any], owner_user_id: str | None = None) -> dict[str, Any]:
    """Map pre-owner terminology onto the current team contract on read."""
    owner = team.get("ownerUserId") or team.get("supervisorUserId") or team.get("userId") or owner_user_id
    normalized = {key: value for key, value in team.items() if key not in {"supervisorUserId", "userId"}}
    return {**normalized, "ownerUserId": owner} if owner else normalized


def _human_approval(value: Any) -> bool:
    """Whether the team's person approves the work before its round's final
    step (ADR-023). Absent means no."""
    if value is None:
        return False
    if not isinstance(value, bool):
        raise ValueError("humanApproval must be a boolean.")
    return value


def normalize_team_patch(patch: dict[str, Any], *, current: dict[str, Any]) -> dict[str, Any]:
    unknown = set(patch) - TEAM_FIELDS
    if unknown:
        raise ValueError(f"Unsupported team field(s): {', '.join(sorted(unknown))}.")
    normalized: dict[str, Any] = {}
    if "name" in patch:
        normalized["name"] = _required_name(patch["name"])
    if "profileImageUrl" in patch:
        normalized["profileImageUrl"] = validate_profile_image_url("teams", current["id"], patch["profileImageUrl"])
    if "memberAgentIds" in patch:
        members = patch["memberAgentIds"]
        if not isinstance(members, list) or not members:
            raise TeamValidationError("team_members_required")
        if any(not isinstance(item, str) or not item.strip() for item in members):
            raise TeamValidationError("team_member_not_found")
        members = [item.strip() for item in members]
        if len(set(members)) != len(members):
            raise TeamValidationError("team_members_duplicate")
        normalized["memberAgentIds"] = members
    if "computerId" in patch:
        computer = patch["computerId"]
        if not isinstance(computer, str) or not computer.strip():
            raise TeamValidationError("team_computer_required")
        normalized["computerId"] = computer.strip()
    if "leadAgentId" in patch:
        lead = patch["leadAgentId"]
        if not isinstance(lead, str) or not lead.strip():
            raise TeamValidationError("team_lead_not_member")
        normalized["leadAgentId"] = lead.strip()
    members = normalized.get("memberAgentIds", current.get("memberAgentIds", []))
    lead = normalized.get("leadAgentId", current.get("leadAgentId"))
    if "memberConfigs" in patch or "memberAgentIds" in patch:
        configs = patch.get(
            "memberConfigs", {key: value for key, value in current.get("memberConfigs", {}).items() if key in members}
        )
        normalized["memberConfigs"] = member_configs(configs, members)
    if "acceptanceCriteria" in patch:
        normalized["acceptanceCriteria"] = text_list(patch["acceptanceCriteria"], "acceptanceCriteria")
    if "collaborationStyle" in patch:
        value = patch["collaborationStyle"]
        normalized["collaborationStyle"] = None if value is None else validate_collaboration_style(value)
    if "humanApproval" in patch:
        normalized["humanApproval"] = _human_approval(patch["humanApproval"])
    # An emptied team has no lead; edits that leave the roster alone (a rename,
    # a style change) stay valid until it is restaffed.
    if (members or "leadAgentId" in patch) and lead not in members:
        raise TeamValidationError("team_lead_not_member")
    if "enabled" in patch:
        if not isinstance(patch["enabled"], bool):
            raise ValueError("enabled must be a boolean.")
        if patch["enabled"] and not members:
            raise TeamValidationError("team_members_required")
        normalized["enabled"] = patch["enabled"]
    if "projectWorkflowDefaults" in patch:
        defaults = patch["projectWorkflowDefaults"]
        if not isinstance(defaults, dict) or len(defaults) > 256:
            raise ValueError("workflow_defaults_invalid")
        for project_id, workflow_id in defaults.items():
            definition = next((item for item in team_workflows(current) if item["id"] == workflow_id), None)
            if not definition or definition.get("projectId") not in (None, project_id) or not definition["enabled"]:
                raise ValueError("workflow_defaults_invalid")
            validate_default_workflow({**current, **normalized}, workflow_id)
        normalized["projectWorkflowDefaults"] = dict(defaults)
    if "defaultWorkflowId" in patch:
        normalized["defaultWorkflowId"] = validate_default_workflow(
            {**current, **normalized}, patch["defaultWorkflowId"]
        )
        if (
            "collaborationStyle" in patch
            and patch["collaborationStyle"] is not None
            and normalized["defaultWorkflowId"] != workflow_id_for_style(patch["collaborationStyle"])
        ):
            raise ValueError("workflow_selection_conflict")
    elif "collaborationStyle" in patch:
        normalized["defaultWorkflowId"] = workflow_id_for_style(patch["collaborationStyle"])
    workflow = workflow_fields({**patch, **normalized}, current=current)
    if workflow:
        normalized.update(workflow)
    return normalized


def _required_name(value: Any) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValueError("name is required.")
    return value.strip()
