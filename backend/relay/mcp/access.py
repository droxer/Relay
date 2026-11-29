"""MCP bearer authentication and resource permissions shared by all transports."""

from typing import Any
from ..core.computer_identity import computer_id
from ..core.project_roles import command_project_access, project_lead_id
from ..persistence.account.mcp_tokens import DatabaseMcpTokenStore
from ..persistence.sql import names_no_uuid_row
from .errors import McpError


def token_store(ctx: Any) -> DatabaseMcpTokenStore:
    return DatabaseMcpTokenStore(ctx.project_store.engine)


def active_command(ctx: Any, command_id: str) -> dict[str, Any]:
    record = ctx.daemon_store.get_command(command_id)
    active = (
        ctx.daemon_store.active_run_request_for_session_any_node(record["command"]["sessionId"])
        if record else None
    )
    if (
        not record or record["status"] != "dispatched" or not active
        or active.get("currentCommandId") != command_id or active.get("status") != "running"
    ):
        raise McpError(401, "This Relay run has ended.")
    return record["command"]


def authorize(ctx: Any, token: str | None) -> dict[str, Any]:
    grant = token_store(ctx).authenticate(token)
    if not grant or not ctx.auth_store.list_users(user_ids=[grant["ownerUserId"]]):
        raise McpError(401, "Relay MCP token is invalid, revoked, or expired.")
    if grant.get("commandId"):
        command = active_command(ctx, grant["commandId"])
        # The command, the admitted workspace, and the issued grant jointly
        # bound Project access. The live roster can further restrict it.
        scope = command_project_access(command.get("state", {}), command.get("logicalAgentId"))
        session = ctx.session_store.get_session_header(command["sessionId"])
        project_id = session.get("projectId")
        execution_scope = command.get("workspaceScope")
        if execution_scope and (execution_scope.get("computerId") != grant.get("computerId")
                                or execution_scope.get("projectId") != project_id):
            raise McpError(403, "Execution workspace scope mismatch.")
        if scope and scope[0]["projectId"] != project_id:
            raise McpError(403, "Project workspace scope mismatch.")
        project_granted = scope is not None and project_id in (grant.get("projectIds") or [])
        return {**grant, "workspaceProjectId": project_id, "projectIds": [project_id] if project_granted else [],
                "access": scope[1] if scope and project_granted else "read",
                "agentId": command.get("logicalAgentId")}
    if grant.get("computerId") and not any(
        computer_id(node) == grant["computerId"]
        and node.get("userId") == grant["ownerUserId"]
        and not node.get("retiredAt")
        for node in ctx.registry.monitor_nodes_for_computers({grant["computerId"]})
    ):
        raise McpError(401, "This Computer is no longer connected to its owner.")
    # A local CLI credential identifies its owner/Computer, never a Project
    # Agent. Only a command-bound identity can exercise the lead's authority.
    return {**grant, "access": "read"}


def may_manage(grant: dict[str, Any]) -> bool:
    return grant.get("access") == "manage"


def project_management_allowed(grant: dict[str, Any], project: dict[str, Any]) -> bool:
    agent_id = grant.get("agentId")
    return bool(grant.get("commandId") and may_manage(grant) and agent_id and project_lead_id(project) == agent_id)


def assert_project_manage(grant: dict[str, Any], project: dict[str, Any]) -> None:
    if not project_management_allowed(grant, project):
        raise McpError(403, "project_manager_required")


def standalone_allowed(grant: dict[str, Any]) -> bool:
    if grant.get("commandId"):
        return not grant.get("workspaceProjectId")
    return grant.get("projectIds") is None


def assert_standalone(grant: dict[str, Any]) -> None:
    if not standalone_allowed(grant):
        message = "Project runs cannot access standalone work." if grant.get("commandId") else "This token is limited to Projects."
        raise McpError(403, message)


def scoped_project(ctx: Any, grant: dict[str, Any], project_id: str) -> dict[str, Any]:
    if names_no_uuid_row(ctx.project_store.engine, project_id):
        raise McpError(404, "project_not_found")
    if grant.get("computerId") and not grant.get("commandId"):
        raise McpError(403, "Project workspace scope required.")
    project = ctx.project_store.get_project(project_id)
    if not project:
        raise McpError(404, "project_not_found")
    if (
        project["ownerUserId"] != grant["ownerUserId"]
        or (grant.get("projectIds") is not None and project_id not in grant["projectIds"])
        or (grant.get("computerId") and project["computerId"] != grant["computerId"])
    ):
        raise McpError(403, "This token does not grant access to this Project.")
    if grant.get("commandId") and not any(
        m.get("agentId") == grant.get("agentId") and m.get("enabled", True)
        for m in project.get("members") or []
    ):
        raise McpError(403, "Project roster membership required.")
    return project
