from __future__ import annotations

import math
import re
import time
from typing import Any

from fastapi import APIRouter, HTTPException, Request, Response
from loguru import logger
from sqlalchemy.exc import DBAPIError, InterfaceError, OperationalError
from sqlalchemy.exc import TimeoutError as PoolTimeoutError
from starlette.concurrency import run_in_threadpool

from ...computer.node_agents import sync_node_agents
from ...computer.transport import record_transport, transport_diagnostics
from ...core.computer_identity import computer_id
from ...computer.access import actor_may_manage_computer
from ...core.models import DaemonNodeRegistration
from ...core.repeat_log import RepeatedFailureLog, RepeatGate
from ...core.report_cleanup import REPORT_CLEANUP_RESULT, report_cleanup_result
from ...daemon_registry.runs.reports import ReportPredecessorMissing
from ...persistence.daemon.reports import ReportReceiptConflict
from ...daemon_registry.records import (
    CommandEventMismatchError,
    LateOutputLeaseMismatchError,
    DeletedDaemonNodeError,
    UnknownDaemonNodeError,
)
from ...daemon_registry import config as registry_config
from ...daemon_registry.dispatch.leases import HEARTBEAT_STATES
from ...realtime.event_notifier import daemon_command_key, session_event_key
from ..actors import (
    bearer_token,
    request_actor,
    request_actor_or_none,
)
from ..bodies import JsonBodyDep, json_body
from ..deps import AppContext, AppContextDep
from ..projects.links import registration_project_links
from .daemon_events import daemon_node_event
from ...collaboration.thread_queue.dispatcher import ThreadQueueDispatcher
from ..threads.live_messages import settle_live_message

router = APIRouter()


WORKSPACE_EVENT_TYPES = frozenset(
    {
        "workspace.listing",
        "workspace.file",
        "workspace.error",
        "workspace.deleted",
        "workspace.linked",
    }
)


MAX_COMMAND_POLL_WAIT_SECONDS = registry_config.COMMAND_POLL_MAX_WAIT_SECONDS
MAX_COMMAND_POLL_LIMIT = 50
MAX_COMMAND_LEASE_SECONDS = 60 * 60.0
MAX_ACTIVE_COMMAND_IDS = 50
# How long a command poll waits before re-reading the queue on its own when no
# wake arrives. A publish can be missed (several SQLite processes, a dropped
# notification), so this bounds the recovery wait for that case; the
# recovery read revalidates liveness and checks the durable queue.
COMMAND_NOTIFICATION_RECOVERY_SECONDS = 2.0
# A daemon replays a failed event from its outbox until it lands: log the
# first failure per (node, run, event type) in full and the rest as counts.
_event_failures = RepeatedFailureLog()
_event_rejections = RepeatGate()
# Notifications deliver commands immediately. With a healthy bridge, reserve
# periodic reads for missed wakes; liveness and lease bounds still cap the wait.
COMMAND_NOTIFICATION_CONNECTED_RECOVERY_SECONDS = 6.0


def bounded_float(
    value: str | None, *, default: float, minimum: float, maximum: float, field: str
) -> float:
    if value is None or value == "":
        return default
    if isinstance(value, bool):
        raise HTTPException(400, f"{field} must be a number.")
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        raise HTTPException(400, f"{field} must be a number.") from None
    if not math.isfinite(parsed):
        raise HTTPException(400, f"{field} must be a finite number.")
    if parsed < minimum or parsed > maximum:
        raise HTTPException(
            400, f"{field} must be between {minimum:g} and {maximum:g}."
        )
    return parsed


def bounded_int(
    value: str | None, *, default: int, minimum: int, maximum: int, field: str
) -> int:
    if value is None or value == "":
        return default
    try:
        parsed = int(value)
    except ValueError:
        raise HTTPException(400, f"{field} must be an integer.") from None
    if parsed < minimum or parsed > maximum:
        raise HTTPException(400, f"{field} must be between {minimum} and {maximum}.")
    return parsed


def active_command_leases(
    request: Request, lease_mode: str
) -> list[tuple[str, str | None]]:
    leases: list[tuple[str, str | None]] = []
    if lease_mode == "explicit":
        for raw in request.query_params.getlist("activeCommandLease"):
            command_id, separator, lease_id = raw.strip().partition(":")
            if (
                separator
                and command_id
                and lease_id
                and (command_id, lease_id) not in leases
            ):
                leases.append((command_id, lease_id))
            if len(leases) >= MAX_ACTIVE_COMMAND_IDS:
                return leases
    raw_values = (
        list(request.query_params.getlist("activeCommandId"))
        if lease_mode == "legacy"
        else []
    )
    comma_value = (
        request.query_params.get("activeCommandIds") if lease_mode == "legacy" else None
    )
    if comma_value:
        raw_values.extend(comma_value.split(","))
    for raw in raw_values:
        command_id = raw.strip()
        item = (command_id, None)
        if command_id and item not in leases:
            leases.append(item)
        if len(leases) >= MAX_ACTIVE_COMMAND_IDS:
            break
    return leases


def heartbeat_command_leases(body: dict[str, Any]) -> list[tuple[str, str | None]]:
    leases: list[tuple[str, str | None]] = []
    raw_leases = body.get("activeCommandLeases")
    if not isinstance(raw_leases, list):
        return leases
    for raw in raw_leases:
        if not isinstance(raw, dict):
            continue
        command_id = raw.get("commandId")
        lease_id = raw.get("leaseId")
        if not isinstance(command_id, str) or not command_id.strip():
            continue
        item = (
            command_id.strip(),
            lease_id.strip()
            if isinstance(lease_id, str) and lease_id.strip()
            else None,
        )
        if item not in leases:
            leases.append(item)
        if len(leases) >= MAX_ACTIVE_COMMAND_IDS:
            break
    return leases


@router.post("/daemon-node-registrations")
def register_daemon_node(
    request: Request, ctx: AppContextDep, *, _request_body: JsonBodyDep
) -> dict[str, Any]:
    body = _request_body
    if "token" not in body and bearer_token(request):
        body["token"] = bearer_token(request)
    try:
        registration = DaemonNodeRegistration.model_validate(body).relay_dump()
        # A deleted computer's daemon carries no admin session, so it must
        # learn it was deleted (410, terminal) before the enrollment gate
        # could tell it to run setup again (401).
        ctx.registry.assert_not_deleted(registration)
        prior = ctx.registry.get(registration["sandboxId"])
        actor = request_actor_or_none(request, ctx.auth_store)
        admin_authorized_ownership = bool(
            not prior
            and actor
            and actor.get("isAdmin")
            and registration.get("userId")
        )
        if not prior and not (actor and actor.get("isAdmin")):
            raise PermissionError("Computer enrollment is required before daemon registration.")
        # Registration proves node authority only. A daemon must never turn
        # its bearer token into a credential that can answer human prompts.
        ui_token = bearer_token(request)
        if (
            not actor
            or (prior and not actor_may_manage_computer(actor, prior))
            or ui_token == registration.get("token")
        ):
            ui_token = None
        sandbox = ctx.registry.register(
            registration,
            ui_token,
            authorized_node_location=(
                "user-device" if admin_authorized_ownership else None
            ),
        )
        ownership_was_control_plane_authorized = bool(
            admin_authorized_ownership
            or (
                prior
                and prior.get("userId") == sandbox.get("userId")
                and (
                    prior.get("managedNodeId")
                    or prior.get("provisioningAttemptId")
                    or prior.get("nodeLocation")
                    or prior.get("status") == "provisioning"
                )
            )
        )
        if ownership_was_control_plane_authorized:
            sync_node_agents(ctx, sandbox)
        if sandbox.get("managedNodeId") and sandbox.get("status") in (
            "ready",
            "running",
        ):
            ctx.managed_node_store.mark_ready(sandbox["id"])
        logger.info(
            "Daemon node registered",
            sandbox_id=sandbox["id"],
            user_id=sandbox.get("userId"),
            status=sandbox.get("status"),
        )
        journaled = registration.get("journaledCommandIds") or []
        acknowledged = (
            ctx.registry.account_journaled_commands(sandbox["id"], journaled)
            if journaled else []
        )
        return {
            **sandbox,
            "computerId": computer_id(sandbox),
            "heartbeat": ctx.registry.heartbeat_settings(),
            **({"acknowledgedJournalIds": acknowledged} if journaled else {}),
            **registration_project_links(
                ctx, sandbox, list(sandbox.get("capabilities") or [])
            ),
        }
    except DeletedDaemonNodeError as error:
        logger.info(
            "Daemon node registration rejected: node was deleted",
            sandbox_id=body.get("sandboxId"),
        )
        # 410 is terminal on purpose -- the daemon stops instead of retrying.
        raise HTTPException(410, str(error)) from error
    except PermissionError as error:
        logger.warning(
            "Daemon node registration denied",
            sandbox_id=body.get("sandboxId"),
            error=str(error),
        )
        raise HTTPException(401, str(error)) from error
    except ValueError as error:
        # Registration validates its payload with ValueError; anything else is
        # a server fault, answered 500 so the daemon retries with backoff.
        logger.warning(
            "Daemon node registration rejected",
            sandbox_id=body.get("sandboxId"),
            error=str(error),
        )
        raise HTTPException(400, str(error)) from error


@router.post("/daemon-nodes/{sandbox_id}/heartbeat")
async def daemon_heartbeat(
    sandbox_id: str, request: Request, ctx: AppContextDep
) -> dict[str, Any]:
    """Renew a daemon lease independently of command and event traffic."""
    body = await json_body(request)
    state = body.get("state")
    if state is not None and state not in HEARTBEAT_STATES:
        raise HTTPException(400, "state must be one of ready, draining, stopped.")
    parents = body.get("workflowSnapshotRequests", [])
    if not isinstance(parents, list) or len(parents) > 50 or any(
        not isinstance(key, str) or not re.fullmatch(r"[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}", key)
        for key in parents
    ):
        raise HTTPException(400, "Expected at most 50 Workflow request IDs.")
    try:
        return {
            "heartbeat": await run_in_threadpool(
                ctx.registry.heartbeat,
                sandbox_id,
                bearer_token(request),
                heartbeat_command_leases(body),
                lease_seconds=bounded_float(
                    body.get("leaseSeconds"), default=60.0, minimum=1.0,
                    maximum=MAX_COMMAND_LEASE_SECONDS, field="leaseSeconds",
                ),
                state=state,
            ),
            **({"settledWorkflowRequests": await run_in_threadpool(
                ctx.registry.daemon_store.settled_workflow_requests, sandbox_id, parents,
            )} if parents else {}),
        }
    except DeletedDaemonNodeError as error:
        raise HTTPException(410, str(error)) from error
    except PermissionError as error:
        logger.warning(
            "Daemon node heartbeat unauthorized",
            sandbox_id=sandbox_id,
            error=str(error),
        )
        raise HTTPException(401, str(error)) from error
    except KeyError as error:
        raise HTTPException(404, "Daemon node not found.") from error


@router.get("/daemon-nodes/{sandbox_id}/commands")
async def daemon_commands(
    sandbox_id: str, request: Request, ctx: AppContextDep
) -> dict[str, Any]:
    poll_started_at = time.monotonic()
    wait_seconds = bounded_float(
        request.query_params.get("waitSeconds"),
        default=0.0,
        minimum=0.0,
        maximum=MAX_COMMAND_POLL_WAIT_SECONDS,
        field="waitSeconds",
    )
    limit = bounded_int(
        request.query_params.get("limit"),
        default=10,
        minimum=1,
        maximum=MAX_COMMAND_POLL_LIMIT,
        field="limit",
    )
    lease_seconds = bounded_float(
        request.query_params.get("leaseSeconds"),
        default=60.0,
        minimum=1.0,
        maximum=MAX_COMMAND_LEASE_SECONDS,
        field="leaseSeconds",
    )
    admit_runs = request.query_params.get("admitRuns", "true")
    if admit_runs not in ("true", "false"):
        raise HTTPException(400, "admitRuns must be true or false.")
    lease_mode = request.query_params.get("leaseMode") or "legacy"
    if lease_mode not in ("explicit", "legacy"):
        raise HTTPException(400, 'leaseMode must be "explicit" or "legacy".')
    try:
        token = bearer_token(request)
        active_leases = active_command_leases(request, lease_mode)
        deadline = time.monotonic() + wait_seconds
        if active_leases:
            await run_in_threadpool(
                ctx.registry.renew_active_command_leases,
                sandbox_id,
                token,
                active_leases,
                lease_seconds=lease_seconds,
            )
        notification_key = daemon_command_key(sandbox_id)
        while True:
            with ctx.control_plane_notifier.observe(
                notification_key
            ) as observed_version:
                commands = await run_in_threadpool(
                    ctx.registry.take_commands,
                    sandbox_id,
                    token,
                    limit=limit,
                    lease_seconds=lease_seconds,
                    renew_known_active=lease_mode == "legacy",
                    admit_runs=admit_runs == "true",
                    recover_delivery=lease_mode == "explicit",
                )
                remaining = deadline - time.monotonic()
                if commands or remaining <= 0:
                    break
                recovery_seconds = COMMAND_NOTIFICATION_RECOVERY_SECONDS
                if ctx.notification_bridge and ctx.notification_bridge.stats()["connected"]:
                    recovery_seconds = COMMAND_NOTIFICATION_CONNECTED_RECOVERY_SECONDS
                await ctx.control_plane_notifier.wait(
                    notification_key,
                    observed_version,
                    timeout=min(
                        recovery_seconds,
                        lease_seconds / 3,
                        ctx.registry.liveness_timeout_ms / (1000 * registry_config.HEARTBEATS_PER_LIVENESS_WINDOW),
                        remaining,
                    ),
                )
            # A daemon that hung up (it is shutting down, or its request timed
            # out) reads nothing we return. Taking a command now would lease
            # it into the void, and marking the node polled would undo a drain.
            if await request.is_disconnected():
                logger.debug("Daemon node command poll abandoned", sandbox_id=sandbox_id)
                break
            if active_leases:
                await run_in_threadpool(
                    ctx.registry.renew_active_command_leases,
                    sandbox_id,
                    token,
                    active_leases,
                    lease_seconds=lease_seconds,
                )
        logger.debug(
            "Daemon node commands polled",
            sandbox_id=sandbox_id,
            command_count=len(commands),
            wait_seconds=wait_seconds,
            elapsed_ms=round((time.monotonic() - poll_started_at) * 1000),
        )
        # Return explicit lease evidence from this poll as well as heartbeats.
        # A successful empty poll alone is not proof of command ownership.
        acknowledged = await run_in_threadpool(
            ctx.registry.command_lease_observations, sandbox_id,
            list(dict(active_leases + [
                (command["id"], command.get("leaseId"))
                for command in commands if command.get("type") == "run.start"
            ]).items()),
        )
        return {
            "commands": commands,
            "heartbeat": {**ctx.registry.heartbeat_settings(), **acknowledged},
            "processingMs": (time.monotonic() - poll_started_at) * 1000,
        }
    except DeletedDaemonNodeError as error:
        raise HTTPException(410, str(error)) from error
    except PermissionError as error:
        logger.warning(
            "Daemon node commands unauthorized", sandbox_id=sandbox_id, error=str(error)
        )
        raise HTTPException(401, str(error)) from error
    except KeyError as error:
        raise HTTPException(404, "Daemon node not found.") from error


@router.get("/daemon-nodes/{sandbox_id}/auth-check")
def daemon_auth_check(
    sandbox_id: str, request: Request, ctx: AppContextDep
) -> dict[str, Any]:
    """Read-only runtime-token verification for daemon diagnostics and setup."""
    try:
        ctx.registry.assert_node_authenticated(sandbox_id, bearer_token(request))
    except (PermissionError, KeyError, DeletedDaemonNodeError) as error:
        raise HTTPException(401, "Unauthorized daemon node.") from error
    return {"sandboxId": sandbox_id, "authenticated": True}


@router.get("/daemon-nodes/{sandbox_id}/skill-blobs/{sha256}")
def daemon_skill_blob(
    sandbox_id: str, sha256: str, request: Request, ctx: AppContextDep
) -> Response:
    """Serve only content named by this node's active issuing run command."""
    try:
        ctx.registry.assert_node_event_authorized(sandbox_id, bearer_token(request))
    except (PermissionError, KeyError) as error:
        raise HTTPException(401, "Unauthorized daemon node.") from error
    command_id = request.query_params.get("commandId") or ""
    record = ctx.daemon_store.get_command(command_id) if command_id else None
    command = (record or {}).get("command") or {}
    authorized = bool(
        record
        and record.get("nodeId") == sandbox_id
        and record.get("status") == "dispatched"
        and command.get("type") == "run.start"
        and any(
            file.get("sha256") == sha256
            for skill in (command.get("skills") or {}).get("skills", [])
            if isinstance(skill, dict)
            for file in skill.get("files", [])
            if isinstance(file, dict)
        )
    )
    if not authorized:
        raise HTTPException(404, "Skill blob not found.")
    content = ctx.skill_store.blob(sha256)
    if content is None:
        raise HTTPException(404, "Skill blob not found.")
    return Response(content=content, media_type="application/octet-stream")


@router.get("/daemon-nodes/{sandbox_id}/permission-requests/{request_id}")
async def daemon_permission_request(
    sandbox_id: str, request_id: str, request: Request, response: Response, ctx: AppContextDep
) -> dict[str, Any]:
    """Wait for an authorized decision, with periodic reads if a wake is lost."""
    session_id = request.query_params.get("sessionId") or ""
    if not session_id:
        raise HTTPException(400, "sessionId is required.")
    wait_seconds = bounded_float(
        request.query_params.get("waitSeconds"), default=0, minimum=0, maximum=10, field="waitSeconds"
    )
    token = bearer_token(request)
    deadline = time.monotonic() + wait_seconds
    key = session_event_key(session_id)
    notifier = ctx.control_plane_notifier
    try:
        while True:
            with notifier.observe(key) as version:
                status = await run_in_threadpool(
                    ctx.registry.permission_request_status, sandbox_id, token, session_id, request_id
                )
                if status is None:
                    raise HTTPException(404, "Permission request not found.")
                if status["status"] != "pending":
                    return status
                remaining = deadline - time.monotonic()
                if remaining <= 0 or await request.is_disconnected():
                    if wait_seconds:
                        response.headers["X-Relay-Permission-Wait"] = "1"
                    return status
                await notifier.wait(key, version, timeout=min(1.5, remaining))
    except DeletedDaemonNodeError as error:
        raise HTTPException(410, str(error)) from error
    except UnknownDaemonNodeError as error:
        raise HTTPException(404, "Daemon node not found.") from error
    except PermissionError as error:
        raise HTTPException(401, "Unauthorized daemon node.") from error


event_router = APIRouter()


@event_router.post("/daemon-nodes/{sandbox_id}/events")
async def daemon_events(
    sandbox_id: str, request: Request, response: Response, ctx: AppContextDep
) -> dict[str, bool]:
    try:
        reuse = request.headers.get("X-Relay-Preview") == "references"
        if reuse and not request.headers.get("X-Relay-Report-Digest"):
            raise ValueError("Preview references require a durable report.")
        if reuse or request.headers.get("content-encoding", "").lower() == "gzip":
            await run_in_threadpool(ctx.registry.assert_node_event_authorized, sandbox_id, bearer_token(request))
        body = await json_body(request, report_upload=True,
                               expand=(lambda raw, limit: ctx.preview_content.expand(sandbox_id, raw, limit)) if reuse else None)
        cleanup = None
        if body.get("type") == REPORT_CLEANUP_RESULT:
            event = {}
            command_id, lease_id = body.get("commandId"), body.get("leaseId")
            if (not isinstance(command_id, str) or not 0 < len(command_id) <= 128
                    or not isinstance(lease_id, str) or not 0 < len(lease_id) <= 128):
                raise ValueError("Report cleanup result requires a command and lease.")
            cleanup = (command_id, lease_id, report_cleanup_result(body))
        else:
            event = daemon_node_event(body)
        if event.get("type") == "run.completed":
            request.state.run_completed_count = 1
            request.state.artifact_count = len(event.get("generatedFiles") or [])
            request.state.run_id = event.get("runId")
        report_id = request.headers.get("X-Relay-Report-Id")
        report_digest = request.headers.get("X-Relay-Report-Digest")
        if report_id is not None or report_digest is not None:
            if not report_id or not report_digest or not re.fullmatch(r"[0-9a-f]{64}", report_id) or report_digest != request.scope.get("relay.report_digest"):
                raise ValueError("Invalid durable report identity or digest.")
    except DeletedDaemonNodeError as error:
        raise HTTPException(410, "Computer retired.") from error
    except UnknownDaemonNodeError as error:
        raise HTTPException(404, "Computer not found.") from error
    except PermissionError as error:
        raise HTTPException(401, "Invalid Computer credential.") from error
    except ValueError as error:
        raise HTTPException(400, str(error)) from error
    try:
        if cleanup is not None:
            return await settle_report_cleanup(request, ctx, sandbox_id, *cleanup)
        if event.get("type") == "run.steered":
            # An answer to its own `run.steer` command, not a run event.
            await run_in_threadpool(ctx.registry.assert_node_event_authorized, sandbox_id, bearer_token(request))
            if await run_in_threadpool(settle_live_message, ctx, sandbox_id, event):
                ThreadQueueDispatcher(ctx).follow_requested_send(event["sessionId"])
            return {"ok": True}
        if event.get("type") in WORKSPACE_EVENT_TYPES:
            await run_in_threadpool(ctx.registry.assert_node_event_authorized, sandbox_id, bearer_token(request))
            await run_in_threadpool(
                ctx.daemon_store.record_workspace_response, sandbox_id, event
            )
            return {"ok": True}
        if report_id is not None and report_digest is not None:
            # A lost HTTP response must not make accepted completion reports
            # wait behind another run's registry locks on replay.
            await run_in_threadpool(ctx.registry.assert_node_event_authorized, sandbox_id, bearer_token(request))
            accepted = await run_in_threadpool(
                ctx.registry.daemon_store.report_was_accepted,
                sandbox_id, event["commandId"], report_id, report_digest,
            )
            if accepted:
                await run_in_threadpool(ctx.registry.settle_acknowledged_stop, sandbox_id, event)
            else:
                await run_in_threadpool(
                    ctx.registry.handle_durable_report, sandbox_id, event, bearer_token(request), report_id, report_digest,
                )
            response.headers['X-Relay-Report-Id'] = report_id
            response.headers['X-Relay-Report-Digest'] = report_digest
            if request.headers.get('X-Relay-Receipt-Release') == '1':
                generations = await run_in_threadpool(
                    ctx.registry.daemon_store.report_release_tokens,
                    sandbox_id, {(event["commandId"], report_id, report_digest)},
                )
                if generation := generations.get((report_id, report_digest)):
                    response.headers['X-Relay-Receipt-Token'] = generation
            if accepted:
                return {"ok": True}
        else:
            await run_in_threadpool(ctx.registry.handle_event, sandbox_id, event, bearer_token(request))
            if event["type"] == "run.files" and request.headers.get("X-Relay-Preview") == "offer":
                if ctx.preview_content.remember(sandbox_id, event):
                    response.headers["X-Relay-Preview"] = "accepted"
        logger.debug(
            "Daemon node event handled",
            sandbox_id=sandbox_id,
            event_type=event["type"],
            run_id=event["runId"],
        )
        return {"ok": True}
    except DeletedDaemonNodeError as error:
        raise HTTPException(410, str(error)) from error
    except ReportPredecessorMissing as error:
        raise HTTPException(503, str(error), headers={"Retry-After": "1"}) from error
    except ReportReceiptConflict as error:
        raise HTTPException(409, str(error)) from error
    except CommandEventMismatchError as error:
        # The credential is good; the event is not. 401 would stop the daemon.
        # A daemon retries a rejected event from its outbox: one line per
        # (node, run, type) window, counts after that.
        occurrence = _event_rejections.observe((sandbox_id, event.get("runId"), event.get("type")))
        (logger.warning if occurrence.report else logger.debug)(
            "Daemon node event rejected",
            sandbox_id=sandbox_id,
            event_type=event.get("type"),
            run_id=event.get("runId"),
            session_id=event.get("sessionId"),
            command_id=event.get("commandId"),
            reason="late_output_lease_mismatch" if isinstance(error, LateOutputLeaseMismatchError) else "command_event_mismatch",
            repeat_count=occurrence.count,
            error=str(error),
        )
        if isinstance(error, LateOutputLeaseMismatchError):
            raise HTTPException(503, str(error), headers={"Retry-After": "1"}) from error
        raise HTTPException(409, str(error)) from error
    except PermissionError as error:
        logger.warning(
            "Daemon node event unauthorized", sandbox_id=sandbox_id, error=str(error)
        )
        raise HTTPException(401, str(error)) from error
    except UnknownDaemonNodeError as error:
        raise HTTPException(404, "Daemon node not found.") from error
    except Exception as error:  # noqa: BLE001 - any 5xx is retried from the daemon's durable outbox, so no event is lost
        transient = is_transient_store_fault(error)
        _event_failures.failure(
            "Daemon node event failed",
            (sandbox_id, event.get("runId"), event.get("type"), type(error).__name__),
            error,
            sandbox_id=sandbox_id,
            event_type=event.get("type"),
            run_id=event.get("runId"),
            session_id=event.get("sessionId"),
            command_id=event.get("commandId"),
            transient=transient,
        )
        # 503 says "try again soon"; 500 says the backend has a bug. Both stay
        # retryable, so an event a fixed backend can take is replayed, not lost.
        if transient:
            raise HTTPException(503, "Event processing is temporarily unavailable.") from error
        raise HTTPException(500, "Event processing failed.") from error


async def settle_report_cleanup(
    request: Request, ctx: AppContext, sandbox_id: str, command_id: str, lease_id: str, result: dict[str, Any]
) -> dict[str, bool]:
    await run_in_threadpool(ctx.registry.assert_node_event_authorized, sandbox_id, bearer_token(request))
    if not await run_in_threadpool(ctx.daemon_store.complete_report_cleanup, sandbox_id, command_id, lease_id, result):
        raise CommandEventMismatchError("Report cleanup result does not match an active command lease.")
    return {"ok": True}


def is_transient_store_fault(error: BaseException) -> bool:
    """A database fault that a retry can outlast: a lost connection, an
    exhausted pool, a lock or serialization conflict. Anything else (a bad
    query, a bug) answers the same way every time."""
    if isinstance(error, (OperationalError, InterfaceError, PoolTimeoutError)):
        return True
    return isinstance(error, DBAPIError) and bool(error.connection_invalidated)


@router.post('/daemon-nodes/{sandbox_id}/transport')
async def daemon_transport(sandbox_id: str, request: Request, ctx: AppContextDep) -> dict[str, bool]:
    try:
        await run_in_threadpool(ctx.registry.assert_node_event_authorized, sandbox_id, bearer_token(request))
        snapshot = transport_diagnostics(await json_body(request))
        node = await run_in_threadpool(ctx.registry.get, sandbox_id)
        if node is None:
            raise UnknownDaemonNodeError(sandbox_id)
        await run_in_threadpool(record_transport, ctx, node, snapshot)
        return {'ok': True}
    except DeletedDaemonNodeError as error:
        raise HTTPException(410, str(error)) from error
    except PermissionError as error:
        raise HTTPException(401, 'Invalid Computer credential.') from error
    except UnknownDaemonNodeError as error:
        raise HTTPException(404, 'Computer not found.') from error
    except ValueError as error:
        raise HTTPException(400, str(error)) from error


@router.get('/daemon-nodes/{sandbox_id}/transport')
def computer_transport(sandbox_id: str, request: Request, ctx: AppContextDep) -> dict[str, Any]:
    actor = request_actor(request, ctx.auth_store)
    try:
        node = ctx.registry.get(sandbox_id)
    except UnknownDaemonNodeError as error:
        raise HTTPException(404, 'Computer not found.') from error
    if node is None:
        raise HTTPException(404, 'Computer not found.')
    if node.get('userId') != actor['userId'] and not (not node.get('userId') and actor['isAdmin']):
        raise HTTPException(403, 'Computer diagnostics access denied.')
    return ctx.daemon_store.transport_status(computer_id(node)) or {'state': 'connecting', 'verified': False}
