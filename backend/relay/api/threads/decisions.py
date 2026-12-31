from __future__ import annotations

from typing import Any

from fastapi import APIRouter, HTTPException, Request
from loguru import logger

from ...core.models import AGENT_NAMES
from ...core.permission_requests import (
    PERMISSION_DECISIONS,
    PERMISSION_NOTE_MAX_CHARS,
    TASK_PERMISSION_MODES,
)
from ...core.validation import valid_agent
from ...core.task_verification import CHECK_FIELD
from ...execution.task_completion import mark_task_done
from ...tasks.requests import TaskRequestError
from ...persistence.events import relay_event
from ...security.request_auth import require_user_session
from ...sessions.controller import SessionController
from ...sessions.task_scope import (
    IN_FLIGHT_TASK_STATUSES,
    MARK_DONE_TASK_STATUSES,
    thread_task_scope,
)
from ..actors import (
    chat_service_user_header,
    get_task_for_actor,
    require_task_verification_owner,
    get_session_header_for_actor,
    get_session_for_actor,
    request_actor_or_sandbox,
)
from .transcript import compact_mutation_snapshot
from ..bodies import JsonBodyDep, role_name, string_field
from ..deps import AppContextDep
from ..projects.access import ensure_task_project_writable

router = APIRouter()


def _assert_rejectable(session: dict[str, Any], ctx: Any) -> None:
    """Refuse a reject that would leave the thread and its task disagreeing.

    A reject parks the thread for feedback. While a run is in flight there is
    no finished turn to reject, and while the round's task awaits review the
    task's own review is where changes are requested — a thread reject would
    leave that task in review with nothing to resume it.
    """
    if session.get("status") == "running" or (
        ctx.registry.daemon_store.active_run_request_for_session_any_node(session["id"])
    ):
        raise HTTPException(409, "session_run_in_flight")
    active_round: dict[str, Any] = next(
        (
            item
            for item in session.get("collaborationRounds", [])
            if item.get("roundId") == session.get("activeRoundId")
        ),
        {},
    )
    scope = active_round.get("workScope") or {}
    if scope.get("kind") != "task" or not scope.get("taskId"):
        return
    try:
        task = ctx.task_store.get_task(scope["taskId"])
    except (KeyError, FileNotFoundError):
        return
    if task.get("status") == "review" and not task.get("deletedAt"):
        raise HTTPException(409, "task_review_pending")


@router.put("/threads/{session_id}/deliberations/{round_id}/pause")
def pause_discussion(
    session_id: str, round_id: str, request: Request, ctx: AppContextDep, *, _request_body: JsonBodyDep
) -> dict[str, bool]:
    actor = request_actor_or_sandbox(request, ctx.auth_store, ctx.registry)
    get_session_header_for_actor(ctx.session_store, session_id, actor)
    paused = _request_body.get("paused")
    if not isinstance(paused, bool):
        raise HTTPException(400, "Expected a boolean paused flag.")
    active = ctx.registry.daemon_store.active_run_request_for_session_any_node(session_id)
    if not active:
        raise HTTPException(409, "discussion_inactive")
    with ctx.registry.dispatch_lock, ctx.registry.dispatch_scope([active["nodeId"]]):
        with ctx.session_store.mutation_scope(session_id):
            session = get_session_header_for_actor(ctx.session_store, session_id, actor)
            plan = (session.get("collaborationRounds") or [{}])[-1]
            if (session.get("status") != "running" or session.get("deletionRequestedAt")
                    or session.get("activeRoundId") != round_id or plan.get("roundId") != round_id
                    or (plan.get("deliberation") or {}).get("mode") != "open"):
                raise HTTPException(409, "discussion_inactive")
            current = ctx.registry.daemon_store.active_run_request_for_session_any_node(session_id)
            if not current or current["id"] != active["id"]:
                raise HTTPException(409, "discussion_inactive")
            if bool(session.get("discussionPaused")) == paused:
                return {"paused": paused}
            ctx.session_store.append_event(session_id, relay_event("discussion.pause", session_id, {
                "roundId": round_id, "paused": paused, "actorUserId": actor["userId"],
            }), hydrate_events=False)
        if not paused:
            ctx.registry.resume_discussion(active["id"])
    return {"paused": paused}


@router.post("/threads/{session_id}/decisions")
def decision(
    session_id: str, request: Request, ctx: AppContextDep, *, _request_body: JsonBodyDep
) -> dict[str, Any]:
    result = _record_decision(session_id, request, ctx, _request_body)
    if request.query_params.get("view") == "compact":
        return compact_mutation_snapshot(ctx.session_store, result, request)
    return result


def _record_decision(
    session_id: str, request: Request, ctx: AppContextDep, _request_body: dict[str, Any],
) -> dict[str, Any]:
    # The sandbox credential here is the browser-minted UI token, which acts as
    # its user; the daemon (and every agent) holds only the node token,
    # which never authenticates as a person.
    actor = request_actor_or_sandbox(request, ctx.auth_store, ctx.registry)
    hydrate = request.query_params.get("view") != "compact"
    session = get_session_header_for_actor(ctx.session_store, session_id, actor)
    body = _request_body
    kind = body.get("kind")
    if kind in ("rerun", "handoff"):
        # These name the next turn, and this route dispatches nothing; recording
        # one here would mark the thread running with no run behind it.
        raise HTTPException(
            400, f"{kind} dispatches an agent; send it through POST /agent-runs."
        )
    if kind not in ("approve", "reject", "cancel", "mark_done"):
        raise HTTPException(400, "kind must be approve, reject, cancel, or mark_done.")
    if kind == "reject":
        with (
            ctx.registry.dispatch_lock,
            ctx.execution_lifecycle.admission_scope(),
            ctx.session_store.mutation_scope(session_id),
        ):
            session = get_session_header_for_actor(ctx.session_store, session_id, actor)
            _assert_rejectable(session, ctx)
            return SessionController(ctx.session_store).record_decision(
                session_id, kind, string_field(body, "note") or None,
                valid_agent(body.get("targetAgent")),
                actor_user_id=actor["userId"], hydrate=hydrate,
            )
    task_id = task_owner = None
    if kind in ("cancel", "mark_done"):
        run_request = ctx.registry.daemon_store.active_run_request_for_session_any_node(
            session_id
        )
        # Resolved before cancelling, which ends the request's task authority.
        task_id, task_owner = thread_task_scope(
            session, run_request, ctx.task_store, ctx.registry.daemon_store,
            statuses=(
                MARK_DONE_TASK_STATUSES if kind == "mark_done"
                else IN_FLIGHT_TASK_STATUSES
            ),
        )
        if kind == "mark_done" and task_id:
            task = ctx.task_store.get_task(task_id)
            if task.get(CHECK_FIELD) or task.get("requiredArtifactPaths"):
                require_task_verification_owner(request, ctx.auth_store, task["ownerUserId"])
                ensure_task_project_writable(ctx, task)
                patch = {"status": "done", **({"reviewRevision": body["reviewRevision"]}
                                              if "reviewRevision" in body else {})}
                try:
                    mark_task_done(ctx, task, actor["userId"], patch,
                                   lambda: get_task_for_actor(ctx.task_store, task_id, actor),
                                   session_id=session_id)
                except TaskRequestError as error:
                    raise HTTPException(error.status, error.detail) from error
                return ctx.session_store.get_session(session_id) if hydrate else ctx.session_store.get_session_header(session_id)
    controller = SessionController(
        ctx.session_store,
        task_store=ctx.task_store,
        task_id=task_id,
        task_execution_owner=task_owner,
        owner_user_id=actor["userId"],
    )
    if kind in ("cancel", "mark_done"):
        if run_request:
            terminal_reason = string_field(body, "note") or (
                "Session marked done by user."
                if kind == "mark_done"
                else "Cancelled by user."
            )
            if run_request["state"].get("_relay_parallel_discussion"):
                with ctx.registry.dispatch_lock, ctx.registry.dispatch_scope([run_request["nodeId"]]):
                    result = controller.record_decision(
                        session_id, kind, string_field(body, "note") or None, valid_agent(body.get("targetAgent")),
                        actor_user_id=actor["userId"], hydrate=hydrate,
                    )
                    ctx.registry.cancel_parallel_workflow(run_request, result, actor["userId"], terminal_reason)
                    return result
            ctx.registry.cancel_run_request_before_delivery(
                run_request["id"], terminal_reason
            )
            if ctx.registry.get(run_request["nodeId"]):
                ctx.registry.cancel_active_run(
                    run_request["nodeId"], session_id, terminal_reason
                )
    result = controller.record_decision(
        session_id,
        kind,
        string_field(body, "note") or None,
        valid_agent(body.get("targetAgent")),
        actor_user_id=actor["userId"], hydrate=hydrate,
    )
    logger.info("Session decision recorded", session_id=session_id, kind=kind)
    return result


def _permission_owner(request: Request, ctx: AppContextDep) -> str:
    account = require_user_session(request, ctx.auth_store)
    if chat_service_user_header(request):
        raise HTTPException(403, "Permission changes require the owner's own session.")
    return account.get("userId") or account.get("username") or account["id"]


@router.post("/threads/{session_id}/permission-requests/{request_id}")
def answer_permission_request(
    session_id: str,
    request_id: str,
    request: Request,
    ctx: AppContextDep,
    *,
    _request_body: JsonBodyDep,
) -> dict[str, Any]:
    owner = _permission_owner(request, ctx)
    compact = request.query_params.get("view") == "compact"
    try:
        with ctx.session_store.mutation_scope(session_id):
            session = ctx.session_store.get_session_header(session_id)
            if session.get("ownerUserId") != owner:
                raise HTTPException(403, "Session access denied.")
            if session.get("deletionRequestedAt"):
                raise HTTPException(409, "thread_deletion_pending")
            decision = _request_body.get("decision")
            if decision not in PERMISSION_DECISIONS:
                raise HTTPException(400, "decision must be allow or deny.")
            note = string_field(_request_body, "note")
            if len(note) > PERMISSION_NOTE_MAX_CHARS:
                raise HTTPException(400, "note is too long.")
            always = _request_body.get("always", False)
            if not isinstance(always, bool):
                raise HTTPException(400, "always must be a boolean.")
            result = SessionController(ctx.session_store).resolve_permission_request(
                session_id, request_id, decision, note or None,
                answers=_request_body.get("answers"), always=always, actor_user_id=owner, hydrate=not compact,
            )
    except KeyError as error:
        raise HTTPException(404, "Session not found.") from error
    except ValueError as error:
        raise HTTPException(400, str(error)) from error
    if result is None:
        raise HTTPException(409, "permission_request_closed")
    snapshot = {**result, "execution": ctx.execution_lifecycle.status(result)}
    return compact_mutation_snapshot(ctx.session_store, snapshot, request) if compact else snapshot


@router.put("/threads/{session_id}/permission-mode")
def set_permission_mode(
    session_id: str, request: Request, ctx: AppContextDep, *, _request_body: JsonBodyDep,
) -> dict[str, Any]:
    owner = _permission_owner(request, ctx)
    compact = request.query_params.get("view") == "compact"
    try:
        with ctx.session_store.mutation_scope(session_id):
            session = ctx.session_store.get_session_header(session_id)
            if session.get("ownerUserId") != owner:
                raise HTTPException(403, "Session access denied.")
            if session.get("deletionRequestedAt"):
                raise HTTPException(409, "thread_deletion_pending")
            mode = _request_body.get("mode")
            if mode not in TASK_PERMISSION_MODES:
                raise HTTPException(400, "mode must be ask or yolo.")
            session = SessionController(ctx.session_store).set_permission_mode(
                session, mode, actor_user_id=owner, hydrate=not compact,
            )
    except KeyError as error:
        raise HTTPException(404, "Session not found.") from error
    snapshot = {**session, "execution": ctx.execution_lifecycle.status(session)}
    return compact_mutation_snapshot(ctx.session_store, snapshot, request) if compact else snapshot


@router.post("/threads/{session_id}/handoffs")
def handoff(
    session_id: str, request: Request, ctx: AppContextDep, *, _request_body: JsonBodyDep
) -> dict[str, Any]:
    actor = request_actor_or_sandbox(request, ctx.auth_store, ctx.registry)
    get_session_for_actor(ctx.session_store, session_id, actor)
    body = _request_body
    target_agent = valid_agent(body.get("targetAgent"))
    if not target_agent:
        raise HTTPException(
            400, f"targetAgent must be one of: {', '.join(AGENT_NAMES)}."
        )
    controller = SessionController(
        ctx.session_store,
        task_store=ctx.task_store,
        owner_user_id=actor["userId"],
    )
    result = controller.handoff_session(
        session_id,
        target_agent,
        [{"agent": target_agent, "role": role_name(body.get("role"))}],
        string_field(body, "note") or None,
    )
    logger.info(
        "Session handoff recorded",
        session_id=session_id,
        target_agent=target_agent,
    )
    return result
