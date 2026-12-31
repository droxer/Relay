from __future__ import annotations

import base64
import binascii
import io
import json
import zipfile
from typing import Any

from fastapi import APIRouter, HTTPException, Query, Request, Response
from starlette.concurrency import run_in_threadpool

from ...core.project_roles import private_bot
from ...skills.rules import (
    MAX_FILE_BYTES,
    MAX_FILES,
    MAX_REVISION_BYTES,
    SkillValidationError,
    _validate_files,
)
from ...skills import assignments as skill_assignments
from ...skills import git_import as skill_import
from ...skills import grants as skill_grants
from ...skills.bundle import resolve_agent_skills
from ...skills.publication import publish_repository
from ..deps import AppContextDep
from ..actors import request_actor

router = APIRouter()
# Base64 expands content by 4/3; reserve bounded space for paths and metadata.
MAX_SKILL_REQUEST_BYTES = ((MAX_REVISION_BYTES + 2) // 3) * 4 + 512 * 1024
_SIZE_ERRORS = {"file-too-large", "too-many-files", "revision-too-large"}
# A preview is for reading, not for transferring the bundle: cap the body and
# say so rather than streaming a megabyte into a drawer.
PREVIEW_MAX_BYTES = 128 * 1024


def skill_error(error: SkillValidationError) -> HTTPException:
    return HTTPException(413 if error.code in _SIZE_ERRORS else 422, error.code)


async def skill_body(request: Request, allowed: set[str]) -> dict[str, Any]:
    data = bytearray()
    async for chunk in request.stream():
        if len(data) + len(chunk) > MAX_SKILL_REQUEST_BYTES:
            raise HTTPException(413, "revision-too-large")
        data.extend(chunk)
    try:
        body = json.loads(data)
    except (ValueError, UnicodeError) as error:
        raise HTTPException(422, "invalid-json") from error
    if not isinstance(body, dict) or set(body) - allowed:
        raise HTTPException(422, "invalid-fields")
    return body


def decode_files(raw: Any) -> list[dict[str, Any]]:
    if not isinstance(raw, list):
        raise HTTPException(422, "invalid-files")
    if len(raw) > MAX_FILES:
        raise HTTPException(413, "too-many-files")
    files = []
    total = 0
    for entry in raw:
        if not isinstance(entry, dict) or set(entry) != {"path", "contentBase64"}:
            raise HTTPException(422, "invalid-file")
        encoded = entry["contentBase64"]
        if not isinstance(encoded, str) or not isinstance(entry["path"], str):
            raise HTTPException(422, "invalid-file")
        if len(encoded) > ((MAX_FILE_BYTES + 2) // 3) * 4:
            raise HTTPException(413, "file-too-large")
        try:
            content = base64.b64decode(encoded, validate=True)
        except (ValueError, binascii.Error) as error:
            raise HTTPException(422, "invalid-base64") from error
        if len(content) > MAX_FILE_BYTES:
            raise HTTPException(413, "file-too-large")
        total += len(content)
        if total > MAX_REVISION_BYTES:
            raise HTTPException(413, "revision-too-large")
        files.append({"path": entry["path"], "content": content})
    return files


def visible_skill(ctx: AppContextDep, skill_id: str, user_id: str) -> dict[str, Any]:
    skill = ctx.skill_store.get_skill(skill_id)
    if skill is None or skill["deletedAt"] is not None:
        raise HTTPException(404, "skill-not-found")
    if skill["visibility"] != "public" and skill["ownerUserId"] != user_id:
        raise HTTPException(404, "skill-not-found")
    return skill


def owned_skill(ctx: AppContextDep, skill_id: str, user_id: str) -> dict[str, Any]:
    skill = visible_skill(ctx, skill_id, user_id)
    if skill["ownerUserId"] != user_id:
        raise HTTPException(403, "not-skill-owner")
    return skill


def _actor_skill_coverage(
    ctx: AppContextDep,
    user_id: str,
    *,
    skill_id: str | None = None,
) -> tuple[dict[str, set[str]], set[str], dict[str, str], dict[str, set[str]]]:
    """Resolve the caller's non-Project coverage using dispatch precedence."""
    agents = ctx.agent_store.list_agents(supervisor_user_id=user_id)
    agent_ids = {agent["id"] for agent in agents}
    granted_by_skill: dict[str, set[str]] = {}
    for agent in agents:
        for entry in skill_grants.read_grants(agent):
            entry_skill_id = entry["skillId"]
            if skill_id is not None and entry_skill_id != skill_id:
                continue
            granted_by_skill.setdefault(entry_skill_id, set()).add(agent["id"])
    legacy_by_skill = {sid: set(ids) for sid, ids in granted_by_skill.items()}

    teams = (
        ctx.team_store.list_teams(owner_user_id=user_id)
        if getattr(ctx, "team_store", None) is not None
        else []
    )
    team_members = {
        team["id"]: {
            member_id
            for member_id in (team.get("memberAgentIds") or [])
            if member_id in agent_ids
        }
        for team in teams
    }
    targets: list[tuple[str, str]] = [
        ("org", "org"),
        ("user", user_id),
        *[("team", team_id) for team_id in team_members],
        *[("agent", aid) for aid in agent_ids],
    ]
    assignments = ctx.skill_store.list_assignments(skill_id=skill_id, targets=targets)

    for agent_id in agent_ids:
        applicable = [
            item for item in assignments
            if item["targetType"] in ("org", "user")
            or (item["targetType"] == "agent" and item["targetId"] == agent_id)
            or (item["targetType"] == "team" and agent_id in team_members[item["targetId"]])
        ]
        for item in skill_assignments.automatic_assignments(applicable):
            granted_by_skill.setdefault(item["skillId"], set()).add(agent_id)

    all_agents_skills = {
        item["skillId"] for item in skill_assignments.automatic_assignments([
            item for item in assignments if item["targetType"] in ("org", "user")
        ])
    }
    user_assignment_ids: dict[str, str] = {}
    for item in assignments:
        if item["mode"] == "suggested" or item["invocation"] == "explicit":
            continue
        item_skill_id = item["skillId"]
        target_type = item["targetType"]
        target_id = item["targetId"]
        if target_type == "user" and target_id == user_id:
            user_assignment_ids[item_skill_id] = item["id"]

    all_agents_skills = {
        sid for sid in all_agents_skills
        if agent_ids.issubset(granted_by_skill.get(sid, set()))
    }

    return granted_by_skill, all_agents_skills, user_assignment_ids, legacy_by_skill


@router.get("/skills")
def list_skills(request: Request, ctx: AppContextDep) -> dict[str, Any]:
    actor = request_actor(request, ctx.auth_store)
    granted_by_skill, all_agents_skills, user_assignment_ids, _ = _actor_skill_coverage(ctx, actor["userId"])
    assignment_counts = ctx.skill_store.count_assignments_by_skill(
        created_by_user_id=None if actor["isAdmin"] else actor["userId"],
    )
    return {"skills": [
        {
            **skill,
            "grantedAgentCount": len(granted_by_skill.get(skill["id"], ())),
            "grantedAgentIds": sorted(granted_by_skill.get(skill["id"], ())),
            "grantedToAllAgents": skill["id"] in all_agents_skills,
            "userAssignmentId": user_assignment_ids.get(skill["id"]),
            "assignmentCount": assignment_counts.get(skill["id"], 0),
        }
        for skill in ctx.skill_store.list_skills(actor["userId"])
    ]}


@router.post("/skills", status_code=201)
async def create_skill(request: Request, ctx: AppContextDep) -> dict[str, Any]:
    actor = await run_in_threadpool(request_actor, request, ctx.auth_store)
    body = await skill_body(request, {
        "name", "namespace", "displayName", "description", "visibility", "source", "files",
    })
    if body.get("source", "authored") not in ("authored", "upload"):
        raise HTTPException(422, "invalid-source")
    payload = {**body, "source": body.get("source", "authored"), "files": decode_files(body.get("files"))}
    # The authenticated identity supplies the collision suffix; callers cannot
    # impersonate another publisher by providing ownerHandle in the request.
    payload["ownerHandle"] = actor["userId"]
    try:
        return await run_in_threadpool(ctx.skill_store.create_skill, actor["userId"], payload)
    except SkillValidationError as error:
        raise skill_error(error) from error


@router.get("/skills/{skill_id}")
def get_skill(
    skill_id: str, request: Request, ctx: AppContextDep,
    revision_limit: int | None = Query(None, ge=1, le=50),
    channel: str = "latest",
) -> dict[str, Any]:
    actor = request_actor(request, ctx.auth_store)
    skill = visible_skill(ctx, skill_id, actor["userId"])
    revision_id = revision_for_channel(skill, channel)
    revision_page = (
        _revision_page(ctx, skill_id, revision_limit)
        if revision_limit is not None
        else {"revisions": ctx.skill_store.list_revisions(skill_id)}
    )
    granted_by_skill, all_agents_skills, user_assignment_ids, legacy_by_skill = _actor_skill_coverage(
        ctx, actor["userId"], skill_id=skill_id,
    )
    granted_agent_ids = sorted(granted_by_skill.get(skill_id, ()))
    return {
        **skill,
        "grantedAgentCount": len(granted_agent_ids),
        "grantedAgentIds": granted_agent_ids,
        "legacyGrantedAgentIds": sorted(legacy_by_skill.get(skill_id, ())),
        "grantedToAllAgents": skill_id in all_agents_skills,
        "userAssignmentId": user_assignment_ids.get(skill_id),
        **revision_page,
        "assignments": ctx.skill_store.list_assignments(
            skill_id=skill_id, created_by_user_id=None if actor["isAdmin"] else actor["userId"],
        ),
        "files": [
            {key: entry[key] for key in ("path", "sha256", "bytes")}
            for entry in ctx.skill_store.revision_files(revision_id)
        ],
    }


def _revision_page(
    ctx: AppContextDep, skill_id: str, limit: int, *, before: int | None = None,
) -> dict[str, Any]:
    rows = ctx.skill_store.list_revisions(skill_id, before=before, limit=limit + 1)
    return {
        "revisions": rows[:limit],
        "nextRevisionBefore": rows[limit - 1]["revision"] if len(rows) > limit else None,
    }


@router.get("/skills/{skill_id}/revisions")
def get_skill_revisions(
    skill_id: str, request: Request, ctx: AppContextDep,
    before: int = Query(ge=1, le=2_147_483_647), limit: int = Query(10, ge=1, le=50),
) -> dict[str, Any]:
    actor = request_actor(request, ctx.auth_store)
    visible_skill(ctx, skill_id, actor["userId"])
    return _revision_page(ctx, skill_id, limit, before=before)


async def import_files(ctx: AppContextDep, source: dict[str, Any], *, discover: bool = False) -> list[dict[str, Any]]:
    if not isinstance(source.get("url"), str) or not isinstance(source.get("ref"), str):
        raise HTTPException(422, "invalid-source-ref")
    if not isinstance(source.get("subpath", ""), str):
        raise HTTPException(422, "invalid-subpath")
    try:
        settings = await run_in_threadpool(ctx.org_settings_store.get_settings)
        if discover:
            return await run_in_threadpool(
                skill_import.fetch_skill_repository, source["url"], source["ref"],
                allowed_hosts=settings["skillImportAllowedHosts"],
            )
        return await run_in_threadpool(
            skill_import.fetch_skill_bundle, source["url"], source["ref"], source.get("subpath", ""),
            allowed_hosts=settings["skillImportAllowedHosts"],
        )
    except skill_import.SkillImportError as error:
        size_errors = _SIZE_ERRORS | {"archive-too-large", "bundle-too-large", "too-many-skills"}
        raise HTTPException(413 if error.code in size_errors else 422, error.code) from error


@router.post("/skills/import", status_code=201)
async def import_skill(request: Request, response: Response, ctx: AppContextDep) -> dict[str, Any]:
    actor = await run_in_threadpool(request_actor, request, ctx.auth_store)
    body = await skill_body(request, {
        "name", "namespace", "displayName", "description", "visibility", "url", "ref", "subpath",
    })
    source = {"url": body.get("url"), "ref": body.get("ref", "HEAD"), "subpath": body.get("subpath", "")}
    if source["subpath"] == "":
        bundles = await import_files(ctx, source, discover=True)
        try:
            result = await run_in_threadpool(publish_repository, ctx, actor["userId"], source, body, bundles)
        except SkillValidationError as error:
            raise skill_error(error) from error
        if not result["skills"]:
            response.status_code = 200
        return result
    files = await import_files(ctx, source)
    payload = {key: value for key, value in body.items() if key not in source}
    payload.update(source="git", sourceRef=source, files=files, ownerHandle=actor["userId"])
    try:
        if not payload.get("name"):
            _, manifest = _validate_files(files)
            payload["name"] = manifest["name"]
        return await run_in_threadpool(ctx.skill_store.create_skill, actor["userId"], payload)
    except SkillValidationError as error:
        raise skill_error(error) from error


@router.post("/skills/{skill_id}/import", status_code=201)
async def reimport_skill(skill_id: str, request: Request, ctx: AppContextDep) -> dict[str, Any]:
    actor = await run_in_threadpool(request_actor, request, ctx.auth_store)
    skill = await run_in_threadpool(owned_skill, ctx, skill_id, actor["userId"])
    if skill["source"] != "git" or not isinstance(skill.get("sourceRef"), dict):
        raise HTTPException(422, "not-git-source")
    files = await import_files(ctx, skill["sourceRef"])
    try:
        return await run_in_threadpool(
            ctx.skill_store.add_revision, skill_id, actor["userId"], files, "Re-imported from Git"
        )
    except SkillValidationError as error:
        raise skill_error(error) from error
    except KeyError as error:
        raise HTTPException(404, "skill-not-found") from error


@router.post("/skills/{skill_id}/revisions", status_code=201)
async def add_revision(skill_id: str, request: Request, ctx: AppContextDep) -> dict[str, Any]:
    actor = await run_in_threadpool(request_actor, request, ctx.auth_store)
    await run_in_threadpool(owned_skill, ctx, skill_id, actor["userId"])
    body = await skill_body(request, {"files", "note"})
    if body.get("note") is not None and (not isinstance(body["note"], str) or len(body["note"]) > 4096):
        raise HTTPException(422, "invalid-note")
    files = decode_files(body.get("files"))
    try:
        return await run_in_threadpool(ctx.skill_store.add_revision, skill_id, actor["userId"], files, body.get("note"))
    except SkillValidationError as error:
        raise skill_error(error) from error
    except KeyError as error:
        raise HTTPException(404, "skill-not-found") from error


@router.post("/skills/{skill_id}/revisions/{revision_id}/promote")
async def promote_revision(
    skill_id: str, revision_id: str, request: Request, ctx: AppContextDep
) -> dict[str, Any]:
    actor = await run_in_threadpool(request_actor, request, ctx.auth_store)
    await run_in_threadpool(owned_skill, ctx, skill_id, actor["userId"])
    # Consume and validate the JSON envelope consistently with other writes.
    await skill_body(request, set())
    try:
        return await run_in_threadpool(ctx.skill_store.promote_revision, skill_id, revision_id)
    except SkillValidationError as error:
        raise skill_error(error) from error
    except KeyError as error:
        raise HTTPException(404, "skill-not-found") from error


def revision_for_channel(skill: dict[str, Any], channel: str) -> str:
    if channel not in {"stable", "latest"}:
        raise HTTPException(422, "invalid-channel")
    return skill["stableRevisionId"] if channel == "stable" else skill["currentRevisionId"]


@router.get("/skills/{skill_id}/files")
def read_skill_file(
    skill_id: str,
    request: Request,
    ctx: AppContextDep,
    path: str,
    channel: str = "stable",
) -> dict[str, Any]:
    """One bundle file's text, for previewing a skill without downloading it.

    Read-only and scoped by the same visibility rule as the skill record, so a
    preview can never reach a private bundle the viewer cannot already see.
    Binary files report their size and no content — a preview is for reading.
    """
    actor = request_actor(request, ctx.auth_store)
    skill = visible_skill(ctx, skill_id, actor["userId"])
    revision_id = revision_for_channel(skill, channel)
    entry = next(
        (item for item in ctx.skill_store.revision_files(revision_id) if item["path"] == path),
        None,
    )
    if entry is None:
        raise HTTPException(404, "file-not-found")
    content = ctx.skill_store.blob(entry["sha256"])
    if content is None:
        raise HTTPException(404, "file-not-found")
    try:
        text = content.decode("utf-8")
    except UnicodeDecodeError:
        return {
            "path": entry["path"], "bytes": entry["bytes"], "sha256": entry["sha256"],
            "binary": True, "truncated": False, "content": "",
        }
    truncated = len(content) > PREVIEW_MAX_BYTES
    if truncated:
        # Decode the whole file first, then cut: slicing bytes can split a
        # multi-byte character and make a text file look binary.
        text = content[:PREVIEW_MAX_BYTES].decode("utf-8", errors="ignore")
    return {
        "path": entry["path"], "bytes": entry["bytes"], "sha256": entry["sha256"],
        "binary": False, "truncated": truncated, "content": text,
    }


@router.get("/skills/{skill_id}/export")
def export_skill(
    skill_id: str,
    request: Request,
    ctx: AppContextDep,
    channel: str = "stable",
) -> Response:
    actor = request_actor(request, ctx.auth_store)
    skill = visible_skill(ctx, skill_id, actor["userId"])
    revision_id = revision_for_channel(skill, channel)
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for entry in ctx.skill_store.revision_files(revision_id):
            info = zipfile.ZipInfo(entry["path"])
            info.external_attr = 0o600 << 16
            content = ctx.skill_store.blob(entry["sha256"])
            if content is None:
                # A revision's files are content-addressed blobs it pins, so
                # this is unreachable; writestr would refuse None the same way.
                raise TypeError(f"Skill revision blob {entry['sha256']} is missing.")
            archive.writestr(info, content, compress_type=zipfile.ZIP_DEFLATED)
    filename = skill["slug"].replace("/", "-") + ".skill.zip"
    return Response(
        output.getvalue(),
        media_type="application/zip",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@router.patch("/skills/{skill_id}")
async def update_skill(skill_id: str, request: Request, ctx: AppContextDep) -> dict[str, Any]:
    actor = await run_in_threadpool(request_actor, request, ctx.auth_store)
    await run_in_threadpool(owned_skill, ctx, skill_id, actor["userId"])
    body = await skill_body(request, {"displayName", "description", "visibility"})
    try:
        return await run_in_threadpool(ctx.skill_store.update_skill, skill_id, body)
    except SkillValidationError as error:
        raise skill_error(error) from error
    except KeyError as error:
        raise HTTPException(404, "skill-not-found") from error


@router.delete("/skills/{skill_id}", status_code=204)
def delete_skill(skill_id: str, request: Request, ctx: AppContextDep) -> Response:
    actor = request_actor(request, ctx.auth_store)
    owned_skill(ctx, skill_id, actor["userId"])
    ctx.skill_store.delete_skill(skill_id)
    return Response(status_code=204)


def grant_error(error: skill_grants.SkillGrantError) -> HTTPException:
    status = {"not-agent-owner": 403, "skill-not-found": 404, "agent-not-found": 404}.get(error.code, 422)
    return HTTPException(status, error.code)


def assignment_error(error: skill_assignments.SkillAssignmentError) -> HTTPException:
    status = {
        "not-target-owner": 403,
        "assignment-changed": 409,
        "skill-not-found": 404,
        "assignment-not-found": 404,
        "assignment-target-not-found": 404,
    }.get(error.code, 422)
    return HTTPException(status, error.code)


@router.post("/skills/{skill_id}/assignments", status_code=201)
async def assign_skill(
    skill_id: str, request: Request, ctx: AppContextDep
) -> dict[str, Any]:
    actor = await run_in_threadpool(request_actor, request, ctx.auth_store)
    body = await skill_body(
        request, {"targetType", "targetId", "mode", "pin", "invocation"}
    )
    if not isinstance(body.get("targetType"), str) or not isinstance(
        body.get("targetId"), str
    ):
        raise HTTPException(422, "invalid-assignment-target")
    try:
        return skill_assignments.assign(
            ctx,
            skill_id,
            body["targetType"],
            body["targetId"],
            actor["userId"],
            mode=body.get("mode", "optional"),
            pin=body.get("pin", "stable"),
            invocation=body.get("invocation", "implicit"),
            actor_is_admin=actor["isAdmin"],
        )
    except skill_assignments.SkillAssignmentError as error:
        raise assignment_error(error) from error


@router.delete("/skills/{skill_id}/assignments/{assignment_id}", status_code=204)
def revoke_assignment(
    skill_id: str, assignment_id: str, request: Request, ctx: AppContextDep
) -> Response:
    actor = request_actor(request, ctx.auth_store)
    assignment = ctx.skill_store.get_assignment(assignment_id)
    if not assignment or assignment["skillId"] != skill_id:
        raise HTTPException(404, "assignment-not-found")
    try:
        skill_assignments.revoke(
            ctx,
            assignment_id,
            actor["userId"],
            actor_is_admin=actor["isAdmin"],
        )
    except skill_assignments.SkillAssignmentError as error:
        raise assignment_error(error) from error
    return Response(status_code=204)


@router.post("/skills/{skill_id}/grants")
async def grant_skill(skill_id: str, request: Request, ctx: AppContextDep) -> dict[str, Any]:
    actor = await run_in_threadpool(request_actor, request, ctx.auth_store)
    body = await skill_body(request, {"agentIds", "pin"})
    agent_ids = body.get("agentIds")
    if not isinstance(agent_ids, list) or len(agent_ids) > 300:
        raise HTTPException(422, "invalid-agent-ids")
    try:
        granted = skill_grants.grant(ctx, skill_id, agent_ids, actor["userId"], body.get("pin", "latest"))
    except skill_grants.SkillGrantError as error:
        raise grant_error(error) from error
    return {"granted": granted}


@router.delete("/skills/{skill_id}/grants/{agent_id}", status_code=204)
def revoke_skill(
    skill_id: str, agent_id: str, request: Request, ctx: AppContextDep
) -> Response:
    actor = request_actor(request, ctx.auth_store)
    try:
        skill_grants.revoke(ctx, skill_id, agent_id, actor["userId"])
    except skill_grants.SkillGrantError as error:
        raise grant_error(error) from error
    return Response(status_code=204)


@router.get("/agents/{agent_id}/invocable-skills")
def invocable_skills(agent_id: str, request: Request, ctx: AppContextDep, project_id: str | None = None):
    user_id = request_actor(request, ctx.auth_store)["userId"]
    project = ctx.project_store.get_project(project_id) if project_id else None
    if project_id and (not project or project.get("ownerUserId") != user_id):
        raise HTTPException(404, "project-not-found")
    agent = ctx.agent_store.get_agent(agent_id) or private_bot(project, agent_id)
    if not agent or agent.get("deletedAt") or agent.get("supervisorUserId") != user_id:
        raise HTTPException(404, "agent-not-found")
    result = resolve_agent_skills(ctx, agent, project_id=project_id, include_files=False, include_explicit=True)
    return {"skills": [
        {"slug": item["slug"], "description": result.skills[item["skillId"]].get("description", "")}
        for item in (result.bundle or {}).get("skills", [])
    ]}


@router.get("/agent-skill-options")
def agent_skill_options(request: Request, ctx: AppContextDep, agent_id: str | None = None):
    actor = request_actor(request, ctx.auth_store)
    try:
        return {"options": skill_assignments.profile_options(ctx, actor["userId"], agent_id)}
    except skill_assignments.SkillAssignmentError as error:
        raise assignment_error(error) from error


@router.put("/agents/{agent_id}/skills/{skill_id}")
@router.delete("/agents/{agent_id}/skills/{skill_id}/{assignment_id}")
def change_agent_skill(
    request: Request, ctx: AppContextDep, agent_id: str, skill_id: str, assignment_id: str | None = None,
):
    actor = request_actor(request, ctx.auth_store)
    try:
        return skill_assignments.set_profile_skill(
            ctx, actor["userId"], agent_id, skill_id, assignment_id if request.method == "DELETE" else None
        )
    except skill_assignments.SkillAssignmentError as error:
        raise assignment_error(error) from error
