from __future__ import annotations

from typing import Any

from .grants import read_grants
from .rules import SkillValidationError


class SkillAssignmentError(ValueError):
    def __init__(self, code: str, message: str | None = None):
        self.code = code
        super().__init__(message or code)


def assign(
    ctx: Any,
    skill_id: str,
    target_type: str,
    target_id: str,
    user_id: str,
    *,
    mode: str = "optional",
    pin: str | dict[str, str] = "stable",
    invocation: str = "implicit",
    actor_is_admin: bool = False,
    create_only: bool = False,
) -> dict[str, Any]:
    skill = _visible_skill(ctx, skill_id, user_id)
    _validate_target_owner(
        ctx,
        target_type,
        target_id,
        user_id,
        actor_is_admin=actor_is_admin,
    )
    _validate_policy(ctx, skill_id, mode, pin, invocation)
    try:
        return ctx.skill_store.upsert_assignment(
            skill["id"],
            target_type=target_type,
            target_id=target_id,
            mode=mode,
            pin=pin,
            invocation=invocation,
            created_by_user_id=user_id,
            create_only=create_only,
        )
    except SkillValidationError as error:
        raise SkillAssignmentError(error.code) from error
    except KeyError as error:
        raise SkillAssignmentError("skill-not-found") from error


def revoke(
    ctx: Any,
    assignment_id: str,
    user_id: str,
    *,
    actor_is_admin: bool = False,
) -> dict[str, Any]:
    assignment = ctx.skill_store.get_assignment(assignment_id)
    if not assignment:
        raise SkillAssignmentError("assignment-not-found")
    _validate_target_owner(
        ctx,
        assignment["targetType"],
        assignment["targetId"],
        user_id,
        actor_is_admin=actor_is_admin,
    )
    try:
        return ctx.skill_store.delete_assignment(assignment_id)
    except KeyError as error:
        raise SkillAssignmentError("assignment-not-found") from error


def effective_assignments(
    ctx: Any,
    agent: dict[str, Any],
    *,
    project_id: str | None = None,
    include_explicit: bool = False,
) -> list[dict[str, Any]]:
    user_id = agent.get("supervisorUserId")
    agent_id = agent.get("id")
    if not user_id or not agent_id:
        return []
    targets = _targets(ctx, user_id, agent_id)
    if project_id and _agent_is_project_member(ctx, project_id, agent_id):
        targets.append(("project", project_id))
    assignments = ctx.skill_store.list_assignments(targets=targets)
    return _winning_assignments(assignments) if include_explicit else automatic_assignments(assignments)


def _targets(ctx: Any, user_id: str, agent_id: str | None) -> list[tuple[str, str]]:
    targets = [("org", "org"), ("user", user_id)]
    if not agent_id:
        return targets
    targets.append(("agent", agent_id))
    if getattr(ctx, "team_store", None) is not None:
        for team in ctx.team_store.list_teams(owner_user_id=user_id):
            if agent_id in (team.get("memberAgentIds") or []):
                targets.append(("team", team["id"]))
    return targets


def _editable(item: dict[str, Any], user_id: str) -> bool:
    return (
        item["targetType"] == "agent" and item["createdByUserId"] == user_id
        and item["mode"] == "optional" and item["pin"] == "stable"
        and item["invocation"] == "implicit"
    )


def _automatic(item: dict[str, Any]) -> bool:
    return item["mode"] != "suggested" and item["invocation"] != "explicit"


def profile_options(
    ctx: Any, user_id: str, agent_id: str | None, skill_id: str | None = None
) -> dict[str, dict[str, Any]]:
    legacy = set()
    if agent_id is not None:
        agent = _owned_agent(ctx, agent_id, user_id)
        legacy = {grant["skillId"] for grant in read_grants(agent)}
    rows = ctx.skill_store.list_assignments(
        targets=_targets(ctx, user_id, agent_id), skill_id=skill_id
    )
    visible = {skill_id} if skill_id else {s["id"] for s in ctx.skill_store.list_skills(user_id)}
    options = {}
    for item in _winning_assignments(rows):
        sid = item["skillId"]
        if sid not in visible:
            continue
        option = {
            "source": item["targetType"],
            "automatic": _automatic(item),
        }
        if _editable(item, user_id):
            option["assignmentId"] = item["id"]
        options[sid] = option
    for sid in legacy & visible:
        options[sid] = {"source": "legacy", "automatic": True}
    return options


def set_profile_skill(
    ctx: Any, user_id: str, agent_id: str, skill_id: str, remove_id: str | None
) -> dict[str, Any] | None:
    _visible_skill(ctx, skill_id, user_id)
    option = profile_options(ctx, user_id, agent_id, skill_id).get(skill_id)
    if remove_id is None:
        if option and not option.get("assignmentId"):
            raise SkillAssignmentError("assignment-changed")
        return assign(ctx, skill_id, "agent", agent_id, user_id, create_only=True)
    if not option:
        return None
    if option.get("assignmentId") != remove_id:
        raise SkillAssignmentError("assignment-changed")
    item = ctx.skill_store.get_assignment(remove_id)
    if not item:
        return None
    if not _editable(item, user_id):
        raise SkillAssignmentError("assignment-changed")
    try:
        ctx.skill_store.delete_assignment(remove_id, expected=item)
    except KeyError:
        pass
    except SkillValidationError as error:
        raise SkillAssignmentError(error.code) from error
    return None


def _winning_assignments(assignments: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Resolve scope precedence before filtering automatic delivery policies."""
    rank = {"org": 0, "user": 1, "team": 2, "project": 3, "agent": 4}
    effective: dict[str, dict[str, Any]] = {}
    for assignment in sorted(
        assignments,
        key=lambda item: (
            rank[item["targetType"]],
            item["updatedAt"],
            item["id"],
        ),
    ):
        effective[assignment["skillId"]] = assignment
    return list(effective.values())


def automatic_assignments(assignments: list[dict[str, Any]]) -> list[dict[str, Any]]:
    automatic = [
        item for item in _winning_assignments(assignments)
        if _automatic(item)
    ]
    return sorted(automatic, key=lambda item: (item["skillId"], item["id"]))


def _visible_skill(ctx: Any, skill_id: str, user_id: str) -> dict[str, Any]:
    skill = ctx.skill_store.get_skill(skill_id)
    if (
        not skill
        or skill.get("deletedAt")
        or (
            skill.get("visibility") != "public"
            and skill.get("ownerUserId") != user_id
        )
    ):
        raise SkillAssignmentError("skill-not-found")
    return skill


def _owned_agent(
    ctx: Any, agent_id: str, user_id: str, *, actor_is_admin: bool = False
) -> dict[str, Any]:
    agent = ctx.agent_store.get_agent(agent_id)
    if not agent or agent.get("deletedAt"):
        raise SkillAssignmentError("assignment-target-not-found")
    if agent.get("supervisorUserId") != user_id and not actor_is_admin:
        raise SkillAssignmentError("not-target-owner")
    return agent


def _validate_target_owner(
    ctx: Any,
    target_type: str,
    target_id: str,
    user_id: str,
    *,
    actor_is_admin: bool,
) -> None:
    if target_type == "org":
        if not actor_is_admin or target_id != "org":
            raise SkillAssignmentError("not-target-owner")
        return
    if target_type == "user":
        if target_id != user_id:
            raise SkillAssignmentError("not-target-owner")
        return
    if target_type == "agent":
        _owned_agent(ctx, target_id, user_id, actor_is_admin=actor_is_admin)
        return
    if target_type == "team":
        target = ctx.team_store.get_team(target_id)
        unavailable = not target or target.get("deletedAt")
        owner = target.get("ownerUserId") if target else None
    elif target_type == "project":
        target = ctx.project_store.get_project(target_id)
        unavailable = not target or target.get("archivedAt")
        owner = target.get("ownerUserId") if target else None
    else:
        raise SkillAssignmentError("invalid-assignment-target")
    if unavailable:
        raise SkillAssignmentError("assignment-target-not-found")
    if owner != user_id and not actor_is_admin:
        raise SkillAssignmentError("not-target-owner")


def _validate_policy(
    ctx: Any,
    skill_id: str,
    mode: str,
    pin: str | dict[str, str],
    invocation: str,
) -> None:
    if mode not in {"optional", "required", "suggested"}:
        raise SkillAssignmentError("invalid-assignment-mode")
    if invocation not in {"implicit", "explicit"}:
        raise SkillAssignmentError("invalid-invocation-policy")
    if mode == "suggested" and invocation != "explicit":
        raise SkillAssignmentError("suggested-requires-explicit-invocation")
    if isinstance(pin, str) and pin in {"latest", "stable"}:
        return
    if (
        not isinstance(pin, dict)
        or set(pin) != {"revisionId"}
        or not isinstance(pin["revisionId"], str)
    ):
        raise SkillAssignmentError("invalid-pin")
    revision = ctx.skill_store.get_revision(pin["revisionId"])
    if not revision or revision.get("skillId") != skill_id:
        raise SkillAssignmentError("revision-not-found")


def _agent_is_project_member(ctx: Any, project_id: str, agent_id: str) -> bool:
    if getattr(ctx, "project_store", None) is None:
        return False
    project = ctx.project_store.get_project(project_id)
    if not project or project.get("archivedAt"):
        return False
    return any(
        member.get("agentId") == agent_id and member.get("enabled", True)
        for member in (project.get("members") or [])
        if isinstance(member, dict)
    )
