from __future__ import annotations

from datetime import UTC, datetime
from typing import Any, Protocol, cast
from uuid import UUID

from fastapi import APIRouter, HTTPException, Request, Response
from loguru import logger

from ...collaboration.conversation.turns import stopped_chat
from ...collaboration.live_queue import send_live_message
from ...collaboration.queue import change_queue, stop_and_send
from ...core.computer_identity import computer_id as resolve_computer_id
from ...core.thread_queue import workflow_holds_queue
from ...execution.session_deletion import ThreadRequiredByTask, delete_thread
from ...persistence.events import relay_event
from ...persistence.session.transfers import task_transfers
from ...core.daemon_records import (
    TERMINAL_CLAIM_EXPIRES_STATE_KEY,
    TERMINAL_CLAIM_ID_STATE_KEY,
)
from ...security.actor import Actor
from ...sessions.controller import SessionController
from ...sessions.errors import SessionArchivedError, SessionRunInFlightError
from ...sessions.task_scope import thread_task_scope
from ...tasks.assignment import validate_task_owner_assignment
from ...tasks.requests import TaskRequestError
from ...teams.dispatch import (
    TeamDispatchError,
    task_thread_assignments,
    task_thread_ownership,
)
from ..actors import (
    get_session_header_for_actor,
    get_session_or_404,
    get_task_for_actor,
    owner_user_id_for_create,
    request_actor,
    request_actor_or_sandbox,
)
from ..bodies import JsonBodyDep, assignment_list, string_field
from ..deps import AppContext, AppContextDep
from ..projects.access import (
    ensure_project_node_matches,
    owned_workspace_project,
    project_for_owner,
    project_session_fields,
)
from ..schemas import ThreadCreateBody, ThreadCreateBodyDep, openapi_body
from .full_snapshot import FULL_SNAPSHOT_EVENT_THRESHOLD, full_thread_response
from .projections import ensure_session_managed_affinity, with_chat_providers
from .transcript import BROWSER_WINDOW, HISTORY_WINDOW, compact_mutation_snapshot, read_transcript_page, transcript_response
from .workflow_decisions import assert_workflow_owner_session

router = APIRouter()


class _RunRequestRecovery(Protocol):
    """Run-request reads and writes both daemon stores implement but the
    ``DaemonStore`` protocol does not yet declare."""

    def active_run_request_for_session_any_node(
        self, session_id: str
    ) -> dict[str, Any] | None: ...

    def update_run_request_if_claimed(
        self, request_id: str, claim_key: str, claim_id: str, patch: dict[str, Any]
    ) -> dict[str, Any] | None: ...


@router.post("/threads", status_code=201, openapi_extra=openapi_body(ThreadCreateBody))
def create_session(
    request: Request, ctx: AppContextDep, *, _request_body: ThreadCreateBodyDep
) -> dict[str, Any]:
    actor = request_actor_or_sandbox(request, ctx.auth_store, ctx.registry)
    body = _request_body
    task_goal = body.task_goal
    if not task_goal:
        raise HTTPException(400, "taskGoal is required.")
    assignments = assignment_list(body.assignments)
    owner_agent_id = next(
        (
            assignment.get("agentId")
            for assignment in assignments
            if assignment.get("agentId")
        ),
        None,
    )
    workspace_path = body.workspace_path or "/workspace"
    daemon_node_id = body.node_id()
    managed_node_id = None
    session_computer_id = None
    task_id = body.task_id
    task = get_task_for_actor(ctx.task_store, task_id, actor) if task_id else None
    requested_project_id = body.project_id or None
    task_project_id = task.get("projectId") if task else None
    if requested_project_id and task_project_id and requested_project_id != task_project_id:
        raise HTTPException(400, "thread_project_task_mismatch")
    project_id = task_project_id or requested_project_id
    if project_id and body.is_set("assignments"):
        raise HTTPException(400, "project_assignment_override_unsupported")
    owner = owner_user_id_for_create(actor, body.as_dict())
    thread_ownership = {
        "owner_user_id": owner,
        **({"owner_agent_id": owner_agent_id} if owner_agent_id else {}),
    }
    if task:
        thread_ownership, assignments, owner = _task_thread_ownership(
            ctx, task, body, assignments, owner
        )
    node = _selected_thread_node(ctx, daemon_node_id, owner) if daemon_node_id else None
    if node:
        managed_node_id = node.get("managedNodeId")
        session_computer_id = resolve_computer_id(node)
    project = project_for_owner(ctx, project_id, owner, require_enabled=True) if project_id and owner else None
    project_fields: dict[str, Any] = {}
    if project:
        ensure_project_node_matches(project, node)
        project_fields = project_session_fields(ctx, project)
        workspace_path = project_fields.pop("workspace_path")
        session_computer_id = project_fields.pop("computer_id")
    controller = SessionController(
        ctx.session_store,
        task_store=ctx.task_store,
        task_id=task_id,
        workspace_path=workspace_path,
        daemon_node_id=daemon_node_id,
        managed_node_id=managed_node_id,
        computer_id=session_computer_id,
        **project_fields,
        **thread_ownership,
    )
    session = controller.create_session(
        task_goal,
        list(
            dict.fromkeys(
                ["human", *(assignment["agent"] for assignment in assignments)]
            )
        ),
    )
    if assignments:
        controller.assign_session(session["id"], assignments, hydrate=False)
    logger.info(
        "Session created",
        session_id=session["id"],
        workspace_path=workspace_path,
        owner=owner,
    )
    return ctx.session_store.get_session(session["id"])


def _task_thread_ownership(
    ctx: AppContext,
    task: dict[str, Any],
    body: ThreadCreateBody,
    assignments: list[dict[str, Any]],
    owner: str,
) -> tuple[dict[str, Any], list[dict[str, Any]], str]:
    """A task thread's ownership and assignments come from the task."""
    try:
        validate_task_owner_assignment(task.get("ownerUserId"), task.get("assigneeUserId"))
        thread_ownership = task_thread_ownership(
            task, team_store=ctx.team_store, agent_store=ctx.agent_store
        )
        assignments = task_thread_assignments(
            task,
            assignments,
            team_store=ctx.team_store,
            agent_store=ctx.agent_store,
        )
    except TaskRequestError as error:
        raise HTTPException(error.status, error.detail) from error
    except TeamDispatchError as error:
        raise HTTPException(409, error.code) from error
    expected_owner = thread_ownership.get("owner_user_id")
    requested_owner = body.owner_user_id or body.user_id
    if requested_owner and requested_owner != expected_owner:
        raise HTTPException(
            403, "Session owner must match the linked task assignee."
        )
    owner = expected_owner or owner
    if owner and "owner_user_id" not in thread_ownership:
        thread_ownership = {**thread_ownership, "owner_user_id": owner}
    return thread_ownership, assignments, owner


def _selected_thread_node(
    ctx: AppContext, daemon_node_id: str, owner: str
) -> dict[str, Any]:
    node = next(
        (
            item
            for item in ctx.registry.monitor_nodes()
            if item.get("id") == daemon_node_id
        ),
        None,
    )
    if not node or not node.get("online") or node.get("stale"):
        raise HTTPException(
            409,
            {
                "code": "node_offline",
                "message": "The selected computer is not available.",
            },
        )
    if owner and node.get("userId") != owner:
        raise HTTPException(
            403, "The selected computer belongs to another user."
        )
    return node


@router.get("/threads/{session_id}", response_model=dict[str, Any])
def get_session(
    session_id: str, request: Request, ctx: AppContextDep
) -> dict[str, Any] | Response:
    actor = request_actor_or_sandbox(request, ctx.auth_store, ctx.registry)
    view = request.query_params.get("view")
    before = request.query_params.get("before") if view == "transcript" else None
    session = get_session_header_for_actor(
        ctx.session_store, session_id, actor, projection="access" if before is not None else "header",
    )
    if view == "workflow":
        return {
            "id": session["id"],
            "ownerUserId": session.get("ownerUserId"),
            "status": session["status"],
            **task_transfers(session),
            "workflowRuns": session.get("workflowRuns", []),
            "activeWorkflowRunId": session.get("activeWorkflowRunId"),
        }
    transcript = view == "transcript"
    compact = request.query_params.get("window") == "compact"
    large_history = not transcript and session["eventCount"] >= FULL_SNAPSHOT_EVENT_THRESHOLD
    if transcript:
        window = BROWSER_WINDOW if compact and before is None else HISTORY_WINDOW
        page = read_transcript_page(ctx.session_store, session, before, window=window)
        if before is not None:
            return page
        session = {**session, **page}
    elif not large_history:
        session = get_session_or_404(ctx.session_store, session_id)
    session = ensure_session_managed_affinity(ctx, session)
    [session] = with_chat_providers(ctx, [session])
    index_status = getattr(ctx.session_store, "artifact_index_status", None)
    snapshot = {
        **session,
        "execution": ctx.execution_lifecycle.status(session),
        **(
            {"artifactIndexStatus": index_status(session_id)}
            if index_status is not None
            else {}
        ),
    }
    if transcript:
        return transcript_response(request, snapshot, compact=compact)
    if large_history:
        return full_thread_response(request, ctx.session_store, snapshot)
    return snapshot


@router.get("/threads/{session_id}/execution")
def get_execution_status(session_id: str, request: Request, ctx: AppContextDep) -> dict[str, Any]:
    actor = request_actor(request, ctx.auth_store)
    session = get_session_header_for_actor(ctx.session_store, session_id, actor)
    return ctx.execution_lifecycle.status(session)


@router.post("/threads/{session_id}/execution/recovery")
def retry_execution_recovery(session_id: str, request: Request, ctx: AppContextDep) -> dict[str, Any]:
    actor = request_actor(request, ctx.auth_store)
    session = get_session_header_for_actor(ctx.session_store, session_id, actor)

    daemon_store = cast(_RunRequestRecovery, ctx.daemon_store)
    with ctx.registry.dispatch_lock:
        run = daemon_store.active_run_request_for_session_any_node(session_id)
        candidates = [run] if run else []
        if run and run["state"].get("_relay_parallel_workflow"):
            candidates = [
                item for item in ctx.daemon_store.list_active_run_requests(session_ids={session_id})
                if item.get("parentRequestId") == run["id"]
            ]
        for candidate in candidates:
            state = dict(candidate.get("state") or {})
            if candidate.get("status") == "finalizing" and state.get("_relay_recovery_required"):
                claim = state.get(TERMINAL_CLAIM_ID_STATE_KEY)
                if claim:
                    state.pop("_relay_recovery_required", None)
                    state.pop("_relay_finalization_retry_at", None)
                    state["_relay_finalization_attempts"] = 0
                    state[TERMINAL_CLAIM_EXPIRES_STATE_KEY] = datetime.now(UTC).isoformat()
                    daemon_store.update_run_request_if_claimed(candidate["id"], TERMINAL_CLAIM_ID_STATE_KEY, claim, {"state": state})
    return ctx.execution_lifecycle.status(session)


@router.post("/threads/{session_id}/execution/reconcile")
def reconcile_execution(session_id: str, request: Request, ctx: AppContextDep) -> dict[str, Any]:
    """Release a blocked execution on a person's word that the agent is gone.

    The retry above repairs a save that failed after the daemon reported exit.
    This one covers the case where the report is never coming: without it a
    thread whose computer died can never be deleted, and the node cannot be
    deleted either while its stuck request counts as active work.
    """
    actor = request_actor(request, ctx.auth_store)
    session = get_session_header_for_actor(ctx.session_store, session_id, actor)
    assert_workflow_owner_session(request, ctx, session)
    status = ctx.execution_lifecycle.reconcile(session_id, actor["userId"])
    if status is None:
        raise HTTPException(
            409,
            "Only an execution Relay has given up on can be reported gone.",
        )
    return status


@router.patch("/threads/{session_id}")
def update_session(
    session_id: str, request: Request, ctx: AppContextDep, *, _request_body: JsonBodyDep
) -> dict[str, Any]:
    actor = request_actor_or_sandbox(request, ctx.auth_store, ctx.registry)
    get_session_header_for_actor(ctx.session_store, session_id, actor)
    body = _request_body
    unknown = set(body) - {"title", "archived"}
    if unknown or not body:
        fields = ", ".join(sorted(unknown)) if unknown else "none"
        raise HTTPException(400, f"Unsupported thread field(s): {fields}.")
    controller = SessionController(
        ctx.session_store,
        task_store=ctx.task_store,
        owner_user_id=actor["userId"],
    )
    compact = request.query_params.get("view") == "compact"
    if "archived" in body and body["archived"] is not True:
        raise HTTPException(400, "archived currently supports only true.")
    if "title" in body:
        title = string_field(body, "title").strip()
        if not title:
            raise HTTPException(400, "title is required.")
        if len(title) > 200:
            raise HTTPException(400, "title must be 200 characters or fewer.")
        result = controller.rename_session(session_id, title, hydrate=not compact and "archived" not in body)
    if "archived" in body:
        result = controller.archive_session(session_id, hydrate=not compact)
    return compact_mutation_snapshot(ctx.session_store, result, request) if compact else result


@router.put("/threads/{session_id}/discussion-pin", status_code=204)
def set_discussion_pin(
    session_id: str, request: Request, ctx: AppContextDep, *, _request_body: JsonBodyDep,
) -> Response:
    actor = request_actor(request, ctx.auth_store)
    pinned = _request_body.get("pinned")
    if not isinstance(pinned, bool) or len(_request_body) != 1:
        raise HTTPException(400, "pinned must be a boolean.")
    store = ctx.session_store
    try:
        with store.mutation_scope(session_id):
            session = get_session_header_for_actor(store, session_id, actor)
            project_id = session.get("projectId")
            if not project_id:
                raise HTTPException(409, "Only Project discussions can be pinned.")
            owned_workspace_project(ctx, actor, project_id)
            if session.get("deletionRequestedAt"):
                raise HTTPException(409, "The discussion is pending deletion.")
            thread_id = session["id"]
            links, _ = ctx.task_store.thread_list_task_links([thread_id], actor["userId"])
            if links:
                raise HTTPException(409, "Only Project discussions can be pinned.")
            if bool(session.get("discussionPinned")) != pinned:
                store.append_event(
                    thread_id, relay_event("session.discussion_pin_changed", thread_id, {"pinned": pinned}),
                    hydrate_events=False,
                )
    except KeyError:
        raise HTTPException(404, "Session not found.") from None
    return Response(status_code=204)


@router.post("/threads/{session_id}/cancellations", status_code=202)
def cancel_session_run(
    session_id: str, request: Request, ctx: AppContextDep, *, _request_body: JsonBodyDep
) -> dict[str, Any]:
    actor = request_actor_or_sandbox(request, ctx.auth_store, ctx.registry)
    session = get_session_header_for_actor(ctx.session_store, session_id, actor)
    assert_workflow_owner_session(request, ctx, session)
    reason = string_field(_request_body, "reason") or "Cancelled by user."
    compact = request.query_params.get("view") == "compact"
    if "expectedRunRequestId" in _request_body:
        try:
            expected = str(UUID(string_field(_request_body, "expectedRunRequestId")))
        except ValueError as error:
            raise HTTPException(400, "expectedRunRequestId must be a run request ID.") from error
        result = _cancel_message_run(
            ctx, session_id, actor, reason, expected, _request_body.get("preserveQueue") is True, compact=compact,
        )
    else:
        with ctx.registry.dispatch_lock:
            if _request_body.get("preserveQueue") is not True:
                change_queue(ctx.session_store, session_id, "pause")
            result = _cancel_thread_execution(ctx, session_id, actor, reason, hydrate=not compact)
    if not compact:
        return result
    return {**compact_mutation_snapshot(ctx.session_store, result, request),
            "execution": ctx.execution_lifecycle.status(result)}


def _cancel_message_run(
    ctx: AppContext, session_id: str, actor: Actor, reason: str, expected: str, preserve_queue: bool,
    *, compact: bool = False,
) -> dict[str, Any]:
    read = ctx.session_store.get_session_header if compact else ctx.session_store.get_session
    with ctx.registry.dispatch_lock:
        candidate = ctx.daemon_store.active_run_request_for_session_any_node(session_id)
        if not candidate or candidate["id"] != expected:
            return read(session_id)
        with ctx.registry.dispatch_scope([candidate["nodeId"]]), ctx.session_store.mutation_scope(session_id):
            current = ctx.daemon_store.active_run_request_for_session_any_node(session_id)
            if not current or current["id"] != expected or current["nodeId"] != candidate["nodeId"]:
                return read(session_id)
            cancelled = ctx.backend.cancel_run(
                current["nodeId"], session_id, reason, actor_user_id=actor["userId"],
                actor_is_admin=bool(actor.get("isAdmin")), expected_run_request_id=expected, hydrate=False,
            )
            if cancelled is not None and not preserve_queue:
                change_queue(ctx.session_store, session_id, "pause")
            return read(session_id)


def steer_thread_queue(
    request: Request, ctx: AppContext, session: dict[str, Any], actor: Actor, message_id: str,
) -> dict[str, Any]:
    assert_workflow_owner_session(request, ctx, session)
    session_id = session["id"]
    with ctx.registry.dispatch_lock:
        session = ctx.session_store.get_session_header(session_id)
        if workflow_holds_queue(session):
            raise HTTPException(409, "workflow_run_in_progress")
        # A run that can take the message keeps going; any other stops first.
        live = send_live_message(ctx, session, message_id)
        if live is not None:
            return live
        return stop_and_send(
            ctx.session_store, session_id, message_id,
            lambda: _cancel_thread_execution(ctx, session_id, actor, "Send queued message first.", hydrate=False),
        )


def _cancel_thread_execution(
    ctx: AppContext, session_id: str, actor: Actor, reason: str, *, hydrate: bool = True,
) -> dict[str, Any]:
    session = ctx.session_store.get_session_header(session_id)
    daemon_store = ctx.registry.daemon_store
    node = next(
        (
            item
            for item in ctx.registry.monitor_nodes()
            if any(
                run.get("sessionId") == session_id for run in item.get("activeRuns", [])
            )
        ),
        None,
    )
    run_request = daemon_store.active_run_request_for_session_any_node(session_id)
    node_id = node["id"] if node else run_request.get("nodeId") if run_request else None
    if node_id:
        cancelled = ctx.backend.cancel_run(
            node_id,
            session_id,
            reason,
            actor_user_id=actor["userId"],
            actor_is_admin=bool(actor.get("isAdmin")),
            hydrate=hydrate,
        )
        if cancelled is not None:
            return cancelled
        # The node had no cancellable run — it finished moments ago, or its run
        # request is parked in a state list_active_runs never reports, such as
        # finalizing. Cancel the thread itself rather than failing: Stop must
        # never be a dead end that leaves a thread stuck running forever.
    if session.get("status") in ("completed", "failed", "cancelled"):
        return ctx.session_store.get_session(session_id) if hydrate else session
    task_id, task_owner = thread_task_scope(
        session, run_request, ctx.task_store, daemon_store
    )
    return SessionController(
        ctx.session_store,
        task_store=ctx.task_store,
        task_id=task_id,
        task_execution_owner=task_owner,
        owner_user_id=actor["userId"],
    ).cancel_session(
        session_id, reason, actor_user_id=actor["userId"], hydrate=hydrate,
        discussion_end=stopped_chat(run_request),
    )


@router.post("/threads/{session_id}/assignments", response_model=dict[str, Any])
def assign_session(
    session_id: str, request: Request, ctx: AppContextDep, *, _request_body: JsonBodyDep
) -> dict[str, Any] | Response:
    actor = request_actor_or_sandbox(request, ctx.auth_store, ctx.registry)
    get_session_header_for_actor(ctx.session_store, session_id, actor)
    body = _request_body
    assignments = assignment_list(body.get("assignments"))
    if not assignments:
        raise HTTPException(400, "assignments must include at least one agent.")
    controller = SessionController(
        ctx.session_store,
        task_store=ctx.task_store,
        owner_user_id=actor["userId"],
    )
    try:
        updated = controller.assign_session(session_id, assignments, hydrate=False)
    except SessionArchivedError:
        raise HTTPException(409, "Session is archived.") from None
    except SessionRunInFlightError:
        raise HTTPException(409, "Session has a run in flight.") from None
    if updated["eventCount"] >= FULL_SNAPSHOT_EVENT_THRESHOLD:
        return full_thread_response(request, ctx.session_store, ctx.session_store.get_session_header(session_id))
    return ctx.session_store.get_session(session_id)


@router.delete("/threads/{session_id}", status_code=204)
def delete_session(
    session_id: str, request: Request, ctx: AppContextDep
) -> Response:
    actor = request_actor(request, ctx.auth_store)
    session = get_session_header_for_actor(ctx.session_store, session_id, actor)
    assert_workflow_owner_session(request, ctx, session)
    stop = request.query_params.get("stop", "false")
    if stop not in ("true", "false"):
        raise HTTPException(400, "stop must be true or false.")
    try:
        if stop == "true":
            from fastapi.responses import JSONResponse
            status = ctx.execution_lifecycle.request_delete(session_id, actor["userId"])
            return JSONResponse(status, status_code=202) if status else Response(status_code=204)
        delete_thread(
            ctx,
            session_id,
            execution_lifecycle=ctx.execution_lifecycle,
            deleted_by=actor["userId"],
            reload=lambda: get_session_header_for_actor(ctx.session_store, session_id, actor),
        )
    except ThreadRequiredByTask:
        raise HTTPException(409, "thread_required_by_task") from None
    except SessionRunInFlightError:
        raise HTTPException(409, "Session has a run in flight.") from None
    return Response(status_code=204)
