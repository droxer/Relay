"""Python-owned MCP protocol and dispatch, hosted in the Relay backend."""

import json
import logging
from contextvars import ContextVar
from typing import Any
from mcp.server import Server
from mcp.server.streamable_http_manager import StreamableHTTPSessionManager
from mcp.types import CallToolRequest, CallToolResult, ServerResult, TextContent, Tool
from starlette.concurrency import run_in_threadpool
from ..projects.manager import record_task_references, referenced_task_ids
from ..projects.runtime import project_work_error
from .access import active_command, project_management_allowed, scoped_project, standalone_allowed
from .catalog import (
    PROJECT_LEAD_OPERATIONS, PROJECT_READ_OPERATIONS, TASK_WRITE_OPERATIONS,
    TOOL_OPERATIONS, WORK_OPERATIONS, tool_definitions,
)
from .errors import McpError
from .operations import invoke, list_projects
from .progress import progress, progress_available
from .work import invoke_work, request_progress, start_project_task, stop_project_task

CURRENT_GRANT: ContextVar[dict[str, Any] | None] = ContextVar("relay_mcp_grant", default=None)
MAX_RESULT_BYTES = 1024 * 1024
logger = logging.getLogger(__name__)


def _visible_operations(ctx: Any, grant: dict[str, Any]) -> set[str]:
    operations = {"projects"}
    if standalone_allowed(grant):
        operations |= WORK_OPERATIONS
    if project_id := grant.get("workspaceProjectId"):
        try:
            project = scoped_project(ctx, grant, project_id)
        except McpError:
            return operations
        operations |= PROJECT_READ_OPERATIONS
        if progress_available(ctx, grant, project):
            operations.add("progress")
        if not project_work_error(project):
            operations |= TASK_WRITE_OPERATIONS
            if project_management_allowed(grant, project):
                operations |= PROJECT_LEAD_OPERATIONS
    elif not grant.get("commandId") and not grant.get("computerId"):
        # An owner credential can read Projects within its grant.
        operations |= PROJECT_READ_OPERATIONS
    return operations


def _record_task_references(ctx: Any, grant: dict[str, Any], task_ids: list[str]) -> None:
    project = scoped_project(ctx, grant, grant["workspaceProjectId"])
    if not project_management_allowed(grant, project):
        return
    record_task_references(ctx, active_command(ctx, grant["commandId"]), task_ids)


def create_server(ctx: Any) -> StreamableHTTPSessionManager:
    server = Server("relay-projects", version="1.0.0")

    @server.list_tools()
    async def list_tools() -> list[Tool]:
        grant = CURRENT_GRANT.get()
        operations = await run_in_threadpool(_visible_operations, ctx, grant) if grant else set()
        return tool_definitions(operations)

    @server.call_tool()
    async def call_tool(name: str, arguments: dict[str, Any]) -> CallToolResult:
        try:
            grant = CURRENT_GRANT.get()
            if grant is None:
                raise McpError(401, "Authentication required.")
            operation = TOOL_OPERATIONS.get(name)
            if operation is None:
                raise McpError(400, "Unknown Relay MCP tool.")
            if operation == "projects":
                result = await run_in_threadpool(list_projects, ctx, grant)
            elif operation == "request_progress":
                result = await run_in_threadpool(request_progress, ctx, grant, arguments)
            elif operation == "progress":
                result = await run_in_threadpool(progress, ctx, grant, arguments)
            elif operation == "start_task":
                result = await start_project_task(ctx, grant, arguments)
            elif operation == "stop_task":
                result = await run_in_threadpool(stop_project_task, ctx, grant, arguments)
            elif operation in WORK_OPERATIONS:
                result = await run_in_threadpool(invoke_work, ctx, grant, operation, arguments)
            else:
                result = await run_in_threadpool(
                    invoke,
                    ctx,
                    grant,
                    arguments["projectId"],
                    operation,
                    arguments,
                )
            encoded = json.dumps(result, ensure_ascii=False)
            if len(encoded.encode()) > MAX_RESULT_BYTES:
                raise McpError(400, "Tool result too large; narrow the query.")
            reply = CallToolResult(content=[TextContent(type="text", text=encoded)], structuredContent=result)
            if len(reply.model_dump_json(exclude_none=True).encode()) > MAX_RESULT_BYTES - 4096:
                raise McpError(400, "Tool result too large; narrow the query.")
            if grant.get("access") == "manage" and grant.get("workspaceProjectId"):
                # Keep the tool result authoritative even if the conversation closed
                # after a successful write. Never ask the Agent to repeat that write.
                try:
                    if task_ids := referenced_task_ids(operation, result, arguments):
                        await run_in_threadpool(_record_task_references, ctx, grant, task_ids)
                except Exception as error:  # noqa: BLE001 - a failed reference must never trigger a retry of a completed write.
                    logger.warning("Could not attach Project Bot Tasks (%s)", type(error).__name__)
            return reply
        except McpError as error:
            return CallToolResult(isError=True, content=[TextContent(type="text", text=error.code)])
        except Exception as error:  # noqa: BLE001 - never disclose storage/credential details in tool output.
            logger.error("Relay MCP tool failed: %s (%s)", name, type(error).__name__)
            return CallToolResult(
                isError=True,
                content=[TextContent(type="text", text="Relay tool failed; retry or check Project availability.")],
            )

    validated_call = server.request_handlers[CallToolRequest]

    async def call_visible_tool(request: CallToolRequest) -> ServerResult:
        # Unknown names have no schema or implementation. Reject them before
        # SDK lookup; known tools retain their existing authorization errors.
        if request.params.name not in TOOL_OPERATIONS:
            return ServerResult(CallToolResult(
                isError=True,
                content=[TextContent(type="text", text="Unknown or unavailable Relay MCP tool.")],
            ))
        return await validated_call(request)

    server.request_handlers[CallToolRequest] = call_visible_tool

    return StreamableHTTPSessionManager(
        app=server, stateless=True, json_response=True, max_request_body_size=128 * 1024
    )
