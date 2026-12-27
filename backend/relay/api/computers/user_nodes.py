from __future__ import annotations

import time
from typing import Any

from fastapi import APIRouter, HTTPException, Request, Response
from sqlalchemy.exc import SQLAlchemyError
from starlette.concurrency import run_in_threadpool

from ...computer import load
from ...computer.access import actor_may_manage_computer, is_personal_computer
from ...computer.names import (
    present_computer,
    present_computer_inventory,
    rename_computer_for_actor,
)
from ...computer.node_agents import (
    assert_node_agent_runs_drained,
    remove_node_agents,
)
from ...core.computer_identity import computer_id
from ...core.daemon_capabilities import DAEMON_CAPABILITY_DURABLE_REPORTS, DAEMON_CAPABILITY_REPORT_CLEANUP, DAEMON_CAPABILITY_RUNTIME_REFRESH, has_capability
from ...core.ids import new_database_id
from ...core.report_cleanup import REPORT_CLEANUP, REPORT_CLEANUP_SCOPES, REPORT_CLEANUP_TIMEOUT_MS, report_queue_revision
from ...daemon_registry.records import public_sandbox_record
from ..actors import (
    actor_can_access_sandbox,
    bearer_token,
    request_actor,
    request_actor_or_none,
)
from ..bodies import JsonBodyDep
from ..deps import AppContextDep
from .sandboxes import require_sandbox_access

router = APIRouter()


@router.get("/daemon-nodes")
def list_daemon_nodes(request: Request, ctx: AppContextDep, view: str = "") -> dict[str, Any]:
    actor = request_actor_or_none(request, ctx.auth_store)
    token = bearer_token(request)
    if token and actor is None:
        nodes = ctx.registry.monitor_nodes_for_token(token)
        if nodes is not None:
            managed_ids = {
                node["managedNodeId"] for node in nodes if node.get("managedNodeId")
            }
            inventory = present_computer_inventory(ctx, nodes, managed_ids=managed_ids)
            return {"nodes": _web_inventory(ctx, inventory) if view == "web" else inventory}
    if actor:
        nodes = ctx.registry.monitor_nodes_for_user(
            actor["userId"], include_subscription_usage=view == "web" and bool(actor.get("account")),
        )
        inventory = present_computer_inventory(ctx, nodes, owner_user_id=actor["userId"])
        return {"nodes": _web_inventory(ctx, inventory, owner_user_id=actor["userId"]) if view == "web" else inventory}
    raise HTTPException(401, "Authentication required.")


def _web_inventory(
    ctx: AppContextDep, inventory: list[dict[str, Any]], *, owner_user_id: str | None = None,
) -> list[dict[str, Any]]:
    identities = {
        node["id"]: computer_id(node)
        for node in inventory
        if owner_user_id is not None and node.get("userId") == owner_user_id
        and node.get("lastSeenAt")
        and has_capability(node, DAEMON_CAPABILITY_DURABLE_REPORTS)
    }
    transport = ctx.daemon_store.transport_summaries(set(identities.values()))
    for node in inventory:
        # The UI uses timestamps. Derived ages would change the ETag on every read.
        node.pop("lastSeenAgeMs", None)
        node.pop("lastPollAgeMs", None)
        if summary := transport.get(identities.get(node["id"], "")):
            node["transport"] = summary
    return inventory


@router.patch("/daemon-nodes/{sandbox_id}")
def update_daemon_node(
    sandbox_id: str, request: Request, ctx: AppContextDep, *, _request_body: JsonBodyDep
) -> dict[str, Any]:
    actor = request_actor(request, ctx.auth_store)
    if not actor.get("account"):
        raise HTTPException(401, "Authentication required.")
    body = _request_body
    if set(body) != {"displayName"}:
        raise HTTPException(400, "Only displayName can be updated.")
    try:
        updated = rename_computer_for_actor(
            ctx, actor, sandbox_id, body.get("displayName")
        )
    except KeyError as error:
        raise HTTPException(404, "Daemon node not found.") from error
    except PermissionError as error:
        raise HTTPException(403, "Daemon node access denied.") from error
    except ValueError as error:
        raise HTTPException(400, str(error)) from error
    nodes = (
        ctx.registry.monitor_nodes()
        if updated.get("userId") == actor["userId"]
        else ctx.registry.control_panel_nodes()
    )
    monitor_node = next(
        (node for node in nodes if node["id"] == sandbox_id),
        public_sandbox_record(updated),
    )
    return {"node": present_computer(ctx, monitor_node)}


@router.patch("/daemon-nodes/{sandbox_id}/disabled-agents")
def update_daemon_node_disabled_agents(
    sandbox_id: str, request: Request, ctx: AppContextDep, *, _request_body: JsonBodyDep
) -> dict[str, Any]:
    actor = request_actor(request, ctx.auth_store)
    node = ctx.registry.get(sandbox_id)
    if not node:
        raise HTTPException(404, "Daemon node not found.")
    if not actor_may_manage_computer(actor, node):
        raise HTTPException(403, "Daemon node access denied.")
    body = _request_body
    raw = body.get("disabledAgents")
    if not isinstance(raw, list) or not all(isinstance(name, str) for name in raw):
        raise HTTPException(400, "disabledAgents must be an array of agent names.")
    try:
        updated = ctx.registry.set_disabled_agents(sandbox_id, raw)
    except KeyError as error:
        raise HTTPException(404, "Daemon node not found.") from error
    except ValueError as error:
        raise HTTPException(400, str(error)) from error
    nodes = (
        ctx.registry.monitor_nodes()
        if updated.get("userId") == actor["userId"]
        else ctx.registry.control_panel_nodes()
    )
    monitor_node = next(
        (node for node in nodes if node["id"] == sandbox_id),
        public_sandbox_record(updated),
    )
    return {"node": present_computer(ctx, monitor_node)}


def _runtime_refresh_node(
    request: Request, ctx: AppContextDep, sandbox_id: str, *, manage: bool = False
) -> dict[str, Any]:
    actor = request_actor(request, ctx.auth_store)
    if not actor.get("account"):
        raise HTTPException(401, "Authentication required.")
    node = ctx.registry.get(sandbox_id)
    if not node or node.get("status") == "deleted":
        raise HTTPException(404, "Computer not found.")
    allowed = (
        actor_may_manage_computer(actor, node) if manage else actor_can_access_sandbox(actor, node)
    )
    if not allowed:
        raise HTTPException(403, "Daemon node access denied.")
    return node


@router.post("/daemon-nodes/{sandbox_id}/runtime-refresh", status_code=202)
def request_runtime_refresh(sandbox_id: str, request: Request, ctx: AppContextDep) -> dict[str, Any]:
    node = _runtime_refresh_node(request, ctx, sandbox_id, manage=True)
    if not has_capability(node, DAEMON_CAPABILITY_RUNTIME_REFRESH):
        raise HTTPException(409, "Update Relay Computer to refresh runtimes.")
    if not ctx.registry.is_live(sandbox_id):
        raise HTTPException(409, "Connect this computer before refreshing runtimes.")
    command_id = new_database_id()
    try:
        ctx.registry.enqueue(sandbox_id, {"id": command_id, "type": "runtime.refresh"})
    except ValueError as error:
        raise HTTPException(409, str(error)) from error
    return {"commandId": command_id}


@router.get("/daemon-nodes/{sandbox_id}/runtime-refresh/{command_id}")
def runtime_refresh_status(sandbox_id: str, command_id: str, request: Request, ctx: AppContextDep) -> dict[str, Any]:
    _runtime_refresh_node(request, ctx, sandbox_id)
    command = ctx.daemon_store.get_command(command_id)
    if not command or command["nodeId"] != sandbox_id or command["command"]["type"] != "runtime.refresh":
        raise HTTPException(404, "Refresh request not found.")
    return {"status": command["status"]}


def _report_cleanup_node(request: Request, ctx: AppContextDep, sandbox_id: str) -> dict[str, Any]:
    actor = request_actor(request, ctx.auth_store)
    if not actor.get("account"):
        raise HTTPException(401, "Authentication required.")
    node = ctx.registry.get(sandbox_id)
    if not node or node.get("status") == "deleted":
        raise HTTPException(404, "Computer not found.")
    if node.get("userId") != actor["userId"]:
        raise HTTPException(403, "Only the owner can manage this Computer's reports.")
    return node


@router.post("/daemon-nodes/{sandbox_id}/report-cleanup", status_code=202)
def request_report_cleanup(sandbox_id: str, request: Request, ctx: AppContextDep, body: JsonBodyDep) -> dict[str, Any]:
    node = _report_cleanup_node(request, ctx, sandbox_id)
    if not has_capability(node, DAEMON_CAPABILITY_REPORT_CLEANUP):
        raise HTTPException(409, "Update Relay Computer to manage reports from the web.")
    if not ctx.registry.is_dispatchable(sandbox_id):
        raise HTTPException(409, "Connect this Computer before managing reports.")
    action = body.get("action")
    command = {
        "id": new_database_id(), "type": REPORT_CLEANUP, "action": action,
        "actorUserId": node["userId"], "expiresAt": int(time.time() * 1000) + REPORT_CLEANUP_TIMEOUT_MS,
    }
    if action == "discard":
        scope = body.get("scope")
        if scope not in REPORT_CLEANUP_SCOPES or body.get("acknowledgeOutputLoss") is not True:
            raise HTTPException(400, "Choose the reports to discard and acknowledge output loss.")
        try:
            command.update(scope=scope, revision=report_queue_revision(body.get("revision")))
        except ValueError as error:
            raise HTTPException(400, str(error)) from error
    elif action != "preview":
        raise HTTPException(400, "Choose a report cleanup action.")
    try:
        ctx.registry.enqueue(sandbox_id, command)
    except ValueError as error:
        raise HTTPException(409, str(error)) from error
    return {"commandId": command["id"]}


@router.get("/daemon-nodes/{sandbox_id}/report-cleanup/{command_id}")
def report_cleanup_status(
    sandbox_id: str, command_id: str, request: Request, response: Response, ctx: AppContextDep,
) -> dict[str, Any]:
    node = _report_cleanup_node(request, ctx, sandbox_id)
    command = ctx.daemon_store.get_command(command_id)
    if not command or command["nodeId"] != sandbox_id or command["command"]["type"] != REPORT_CLEANUP or command["command"]["actorUserId"] != node["userId"]:
        raise HTTPException(404, "Report cleanup request not found.")
    result = command["command"].get("_cleanupResult")
    response.headers["Cache-Control"] = "no-store"
    return {"status": command["status"], **({"result": result} if result else {})}


@router.delete("/daemon-nodes/{sandbox_id}", status_code=204)
def disconnect_daemon_node(
    sandbox_id: str, request: Request, ctx: AppContextDep
) -> Response:
    """Self-service removal of a computer, scoped by the same ownership seam.

    The counterpart to enrollment: a user who can connect a machine must
    be able to take it off the roster, or a mistyped workspace leaves a row
    only an admin can clear.
    """
    actor = request_actor(request, ctx.auth_store)
    if not actor.get("account"):
        raise HTTPException(401, "Authentication required.")
    try:
        with ctx.registry.dispatch_lock:
            node = ctx.registry.get(sandbox_id)
            if not node:
                raise KeyError(sandbox_id)
            if not actor_may_manage_computer(actor, node):
                raise HTTPException(403, "Daemon node access denied.")
            # Supervisor-provisioned hardware is torn down through the managed
            # node lifecycle, not by the user sitting in front of it.
            if node.get("managedNodeId"):
                raise HTTPException(
                    403, "This computer is managed by an admin and cannot be removed here."
                )
            assert_node_agent_runs_drained(ctx, sandbox_id)
            ctx.registry.retire_deleted(sandbox_id)
            remove_node_agents(ctx, sandbox_id)
    except KeyError as error:
        raise HTTPException(404, "Daemon node not found.") from error
    except ValueError as error:
        raise HTTPException(409, str(error)) from error
    return Response(status_code=204)


@router.patch("/daemon-nodes/{sandbox_id}/agent-role-overrides")
def update_daemon_node_agent_role_overrides(
    sandbox_id: str, request: Request, ctx: AppContextDep, *, _request_body: JsonBodyDep
) -> dict[str, Any]:
    sandbox = ctx.registry.get(sandbox_id)
    if not sandbox:
        raise HTTPException(404, "Daemon node not found.")
    actor = require_sandbox_access(sandbox, request, ctx)
    body = _request_body
    raw = body.get("agentRoleOverrides")
    if not isinstance(raw, dict):
        raise HTTPException(
            400, "agentRoleOverrides must be an object keyed by agent name."
        )
    try:
        updated = ctx.registry.set_agent_role_overrides(sandbox_id, raw)
    except KeyError as error:
        raise HTTPException(404, "Daemon node not found.") from error
    except ValueError as error:
        raise HTTPException(400, str(error)) from error
    nodes = (
        ctx.registry.monitor_nodes()
        if not actor or updated.get("userId") == actor["userId"]
        else ctx.registry.control_panel_nodes()
    )
    return {
        "node": next(
            (node for node in nodes if node["id"] == sandbox_id),
            public_sandbox_record(updated),
        )
    }


@router.post("/daemon-nodes/{sandbox_id}/load")
async def report_computer_load(sandbox_id: str, request: Request, response: Response, ctx: AppContextDep, *,
                               _request_body: JsonBodyDep) -> dict[str, bool]:
    try:
        key, owner = await run_in_threadpool(load.authorize_load, ctx.daemon_store, sandbox_id, bearer_token(request))
    except PermissionError as error:
        raise HTTPException(401, "Invalid personal Computer credential.") from error
    if not load.valid_load(_request_body):
        raise HTTPException(400, "Invalid Computer load.")
    if not ctx.computer_loads.watched(owner):
        response.headers["X-Relay-Load-Idle"] = "1"
    message = ctx.computer_loads.publish(key, _request_body)
    if ctx.computer_loads.notify:
        try:
            await run_in_threadpool(ctx.computer_loads.notify, message)
        except (SQLAlchemyError, OSError, RuntimeError):
            # Database exception text can contain bind parameters.
            raise HTTPException(503, "Live load delivery unavailable.") from None
    return {"ok": True}


@router.get("/computer-loads")
async def computer_loads(request: Request, response: Response, ctx: AppContextDep) -> dict[str, Any]:
    actor = await run_in_threadpool(request_actor, request, ctx.auth_store)
    if not actor.get("account"):
        raise HTTPException(401, "Authentication required.")
    nodes = await run_in_threadpool(ctx.registry.online_load_nodes_for_user, actor["userId"])
    response.headers["Cache-Control"] = "private, no-store"
    personal = [node for node in nodes if node.get("userId") == actor["userId"] and is_personal_computer(node)]
    watch = ctx.computer_loads.watch(actor["userId"]) if personal else None
    if watch and ctx.computer_loads.notify:
        try:
            await run_in_threadpool(ctx.computer_loads.notify, watch)
        except (SQLAlchemyError, OSError, RuntimeError):
            # Demand is a hint. Existing samples are still usable.
            pass
    return {"loads": {
        node["id"]: sample for node in personal if (sample := ctx.computer_loads.read(node))
    }}
