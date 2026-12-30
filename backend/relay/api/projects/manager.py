"""Owner-facing manager role, conversation, proposals, and command-scoped daemon tools."""
from __future__ import annotations

from typing import Any
from fastapi import APIRouter, HTTPException, Query, Request
from ...agents.creation import AgentCreationError
from ...projects.bot import bot_name, private_bot_patch
from ...projects.manager import (
    ManagerError, create_manager_conversation, manager_candidates, manager_role_patch, manager_view,
    record_task_references, referenced_task_ids, visible_manager_proposals,
)
from ...projects.manager_reads import manager_overview, read_manager_tool
from ...projects.manager_proposals import apply_proposal, stage_proposal
from ...core.project_roles import command_project_access, project_bot_id
from ...projects.runtime import project_work_error
from ...tasks.requests import TaskRequestError
from ...tasks.prerequisites import PrerequisiteError
from ...persistence.engine import store_transaction
from ...persistence.reporting.history import count_enabled
from ...persistence.reporting.outbox import enqueue, relink_required
from ...persistence.project.store import ChannelBindingConflict, ProjectVersionConflict
from ...persistence.sql import names_no_uuid_row
from ...daemon_registry.records import DeletedDaemonNodeError
from ...chat.project_bots import choices
from ..actors import bearer_token, chat_service_user_header, request_actor
from ..bodies import JsonBodyDep
from ..deps import AppContextDep
from ..tasks.payloads import request_reader

router = APIRouter()


def _owned(ctx: AppContextDep, request: Request, project_id: str, *, writable: bool = False) -> dict[str, Any]:
    actor = request_actor(request, ctx.auth_store)
    if names_no_uuid_row(ctx.project_store.engine, project_id):
        raise HTTPException(404, "project_not_found")
    project = ctx.project_store.get_project(project_id)
    if not project:
        raise HTTPException(404, "project_not_found")
    if project["ownerUserId"] != actor["userId"]:
        raise HTTPException(403, "project_forbidden")
    if writable and (code := project_work_error(project)):
        raise HTTPException(409, code)
    return project


@router.get("/feishu/projects/{project_id}")
def feishu_choices(project_id: str, request: Request, ctx: AppContextDep) -> dict[str, Any]:
    project = _owned(ctx, request, project_id)
    return {
        "connections": choices(ctx.chat_store, project["ownerUserId"], "feishu", project_store=ctx.project_store),
        "selected": project.get("feishuIntegrationId"),
    }


@router.get("/telegram/projects/{project_id}")
def telegram_choices(project_id: str, request: Request, ctx: AppContextDep) -> dict[str, Any]:
    project = _owned(ctx, request, project_id)
    return {
        "connections": choices(ctx.chat_store, project["ownerUserId"], "telegram", project_store=ctx.project_store),
        "selected": project.get("telegramIntegrationId"),
    }


@router.get("/projects/{project_id}/manager")
def get_manager(project_id: str, request: Request, ctx: AppContextDep) -> dict[str, Any]:
    return manager_view(ctx, _owned(ctx, request, project_id))


@router.get("/projects/{project_id}/manager/proposals")
def get_thread_proposals(
    project_id: str, request: Request, ctx: AppContextDep,
    thread_id: str = Query(alias="threadId", min_length=1, max_length=100),
) -> dict[str, Any]:
    project = _owned(ctx, request, project_id)
    matched = ctx.session_store.project_thread_id(thread_id, project["id"], project["ownerUserId"])
    if matched is None:
        raise HTTPException(404, "thread_not_found")
    proposals = visible_manager_proposals(ctx, project["id"], thread_id=matched)
    pending = [p for p in proposals if p["state"] == "pending" and p.get("discussionRefs")]
    if pending:
        ids = {ref["messageId"] for proposal in pending for ref in proposal["discussionRefs"]}
        topics = ctx.session_store.discussion_topics(matched, ids)
        for proposal in pending:
            proposal["discussionRefs"] = [
                {**ref, "topic": topics[ref["messageId"]]} for ref in proposal["discussionRefs"]
                if ref["messageId"] in topics
            ]
    return {"proposals": proposals}


@router.put("/projects/{project_id}/manager")
def set_manager(project_id: str, request: Request, ctx: AppContextDep, *, _request_body: JsonBodyDep) -> dict[str, Any]:
    project = _owned(ctx, request, project_id, writable=True)
    if "taskRecoveryMode" in _request_body:
        if chat_service_user_header(request):
            raise HTTPException(403, "project_owner_session_required")
        if "agent" not in _request_body:
            raise HTTPException(400, "project_task_recovery_invalid")
    version = _request_body.get("expectedVersion")
    if not isinstance(version, int) or isinstance(version, bool):
        raise HTTPException(400, "project_expected_version_required")
    try:
        if "agent" in _request_body:
            if "agentId" in _request_body:
                raise ManagerError("project_bot_invalid", 400)
            patch = private_bot_patch(ctx, project, _request_body["agent"])
            mode = _request_body.get("taskRecoveryMode", project.get("taskRecoveryMode", "assisted"))
            if mode not in ("notify", "assisted", "autonomous"):
                raise ManagerError("project_task_recovery_invalid", 400)
            patch["taskRecoveryMode"] = mode if patch["botAgent"] else "assisted"
            if not patch["botAgent"]:
                patch["automationReportsEnabled"] = False
            elif "automationReportsEnabled" in _request_body:
                if not isinstance(_request_body["automationReportsEnabled"], bool):
                    raise ManagerError("project_reporting_invalid", 400)
                patch["automationReportsEnabled"] = _request_body["automationReportsEnabled"]
            if not patch["botAgent"]:
                patch["taskUpdatesEnabled"] = False
            elif "taskUpdatesEnabled" in _request_body:
                if not isinstance(_request_body["taskUpdatesEnabled"], bool):
                    raise ManagerError("project_reporting_invalid", 400)
                patch["taskUpdatesEnabled"] = _request_body["taskUpdatesEnabled"]
            for provider in ("feishu", "telegram"):
                field = provider + "IntegrationId"
                if not patch["botAgent"]:
                    patch[field] = None
                elif field in _request_body:
                    selected = _request_body[field]
                    if selected is not None and (
                        not ctx.settings.channels_enabled or
                        selected not in [item["id"] for item in choices(ctx.chat_store, project["ownerUserId"], provider)]
                    ):
                        raise ManagerError(f"{provider}_connection_unavailable", 409)
                    patch[field] = selected
        else:
            if project.get("botAgent"):
                raise ManagerError("project_bot_private")
            agent_id = _request_body.get("agentId", "")
            if agent_id is not None and (not isinstance(agent_id, str) or agent_id not in [a["id"] for a in manager_candidates(ctx, project)]):
                raise ManagerError("manager_agent_ineligible", 400)
            patch = manager_role_patch(ctx, project, agent_id)
            if "botName" in _request_body:
                patch["botName"] = bot_name(ctx, project, _request_body["botName"])
        project = ctx.project_store.update_project(project_id, patch, expected_version=version)
    except ChannelBindingConflict as error:
        raise HTTPException(409, str(error)) from error
    except ProjectVersionConflict as error:
        raise HTTPException(409, "project_version_conflict") from error
    except (AgentCreationError, ManagerError) as error:
        raise HTTPException(error.status, error.code) from error
    return manager_view(ctx, project)


@router.get("/projects/{project_id}/manager/overview")
def overview(project_id: str, request: Request, ctx: AppContextDep) -> dict[str, Any]:
    return manager_overview(ctx, _owned(ctx, request, project_id))


@router.post("/projects/{project_id}/manager/conversation")
def manager_conversation(project_id: str, request: Request, ctx: AppContextDep) -> dict[str, str]:
    """Start a new Thread for the owner's discussion with the Project Bot."""
    _owned(ctx, request, project_id)
    try:
        return create_manager_conversation(ctx, project_id)
    except ManagerError as error:
        raise HTTPException(error.status, error.code) from error
    except KeyError as error:
        if error.args != (project_id,):
            raise
        raise HTTPException(404, "project_not_found") from error


@router.post("/projects/{project_id}/manager/proposals/{proposal_id}/apply")
def apply_changes(project_id: str, proposal_id: str, request: Request, ctx: AppContextDep, *, _request_body: JsonBodyDep) -> dict[str, Any]:
    project = _owned(ctx, request, project_id, writable=True)
    try:
        return apply_proposal(ctx, request_actor(request, ctx.auth_store), project, proposal_id, _request_body, request_reader())
    except ManagerError as error:
        raise HTTPException(error.status, error.code) from error
    except (TaskRequestError, PrerequisiteError) as error:
        raise HTTPException(error.status, getattr(error, "detail", str(error))) from error


@router.post("/projects/{project_id}/manager/proposals/{proposal_id}/dismiss")
def dismiss_changes(project_id: str, proposal_id: str, request: Request, ctx: AppContextDep) -> dict[str, Any]:
    _owned(ctx, request, project_id, writable=True)
    with ctx.project_store.manager_transaction(project_id):
        proposal = ctx.project_store.manager_proposal(project_id, proposal_id)
        if not proposal:
            raise HTTPException(404, "proposal_not_found")
        if proposal["state"] != "pending":
            raise HTTPException(409, "manager_proposal_stale")
        proposal = {**proposal, "state": "dismissed", "revision": proposal["revision"] + 1,
                    "dismissedBy": request_actor(request, ctx.auth_store)["userId"]}
        ctx.project_store.save_manager_proposal(proposal)
    return {"proposal": proposal}


@router.post("/daemon-nodes/{sandbox_id}/project-manager/tools")
def manager_tool(sandbox_id: str, request: Request, ctx: AppContextDep, *, _request_body: JsonBodyDep) -> dict[str, Any]:
    try:
        ctx.registry.assert_node_authenticated(sandbox_id, bearer_token(request))
    except DeletedDaemonNodeError as error:
        raise HTTPException(410, "Daemon node deleted.") from error
    except (PermissionError, KeyError) as error:
        raise HTTPException(401, "Unauthorized daemon node.") from error
    command_id, lease_id = _request_body.get("commandId"), _request_body.get("leaseId")
    if not isinstance(command_id, str) or not isinstance(lease_id, str) or not command_id or not lease_id:
        raise HTTPException(400, "manager_command_required")
    record = ctx.daemon_store.get_command(command_id)
    if not record or record["nodeId"] != sandbox_id or record["status"] != "dispatched" or record.get("leaseId") != _request_body.get("leaseId"):
        raise HTTPException(409, "manager_command_inactive")
    command = record["command"]
    active = ctx.daemon_store.run_request_for_command(command_id)
    if not active or active.get("currentCommandId") != command_id or active.get("status") != "running":
        raise HTTPException(409, "manager_command_inactive")
    access = command_project_access(command.get("state", {}), command.get("logicalAgentId"))
    project = ctx.project_store.get_project(access[0].get("projectId", "")) if access else None
    if not access or not project:
        raise HTTPException(403, "manager_scope_required")
    if not any(m.get("agentId") == command.get("logicalAgentId") and m.get("enabled", True)
               for m in project.get("members") or []):
        raise HTTPException(403, "manager_scope_required")
    if code := project_work_error(project):
        raise HTTPException(409, code)
    arguments = _request_body.get("arguments", {})
    if not isinstance(arguments, dict):
        raise HTTPException(400, "manager_arguments_invalid")
    if "projectId" in arguments and arguments["projectId"] != project["id"]:
        raise HTTPException(403, "manager_project_mismatch")
    try:
        if _request_body.get("tool") == "workspace":
            return {"authorized": True}
        if _request_body.get("tool") == "propose":
            if access[1] != "manage":
                raise HTTPException(403, "project_manager_required")
            return {"proposal": stage_proposal(ctx, project, command, arguments.get("operations"))}
        tool = _request_body.get("tool", "")
        is_bot = access[1] == "manage" and project_bot_id(project) == command.get("logicalAgentId")
        result = read_manager_tool(ctx, project, tool, arguments, include_management_details=is_bot)
        if is_bot and (ids := referenced_task_ids(tool, result, arguments)):
            record_task_references(ctx, command, ids)
        return result
    except ManagerError as error:
        raise HTTPException(error.status, error.code) from error


@router.get("/projects/{project_id}/manager/reports")
def report_count(project_id: str, request: Request, ctx: AppContextDep) -> dict[str, Any]:
    project = _owned(ctx, request, project_id)
    return {"count": count_enabled(ctx.task_store.engine, project["ownerUserId"], project_id)}


@router.post("/projects/{project_id}/manager/reports/test", status_code=202)
def test_report(project_id: str, request: Request, ctx: AppContextDep) -> dict[str, Any]:
    project = _owned(ctx, request, project_id, writable=True)
    if not project.get("botAgent") or not project.get("automationReportsEnabled", True):
        raise HTTPException(409, "Enable Project Bot reporting first.")
    task = {"id": project_id, "title": "Automation notifications"}
    with store_transaction(ctx.task_store.engine) as conn:
        key = enqueue(conn, project, task, task, "test")
        return {"id": key, "relink": relink_required(conn, key)}
