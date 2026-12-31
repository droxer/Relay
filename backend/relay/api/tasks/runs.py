from __future__ import annotations

from typing import Any
from uuid import UUID

from fastapi import APIRouter, HTTPException, Query, Request
from loguru import logger
from starlette.concurrency import run_in_threadpool

from ...core.task_runs import RUN_TERMINAL_STATUSES
from ...persistence.reporting.history import history
from ...persistence.task.protocol import TaskDispatchAssignment
from ...security.actor import Actor
from ...tasks.assignment import logical_agent_for_assignment, validate_project_task_assignment
from ...tasks.claims import dispatch_claim_active
from ...tasks.deletion import task_has_active_linked_session
from ...tasks.dispatch import start_task_on_ready_node
from ...tasks.dispatch_outcome import DispatchResult
from ...tasks.requests import (
    TaskRequestError,
    ensure_issue_in_project,
    update_task_unless_dispatching,
)
from ...tasks.run_usage import task_usage
from ...tasks.start import PreparedStart, prepare_task_start, start_prepared_task
from ...tasks.workspace import task_artifacts_dir
from ..actors import (
    get_task_for_actor,
    get_task_header_for_actor,
    request_actor,
)
from ..bodies import assignment_list, json_body, string_field
from ..deps import AppContext, AppContextDep
from ..threads.transcript import workflow_transcript
from ..projects.access import ensure_task_project_writable
from ..schemas import (
    TaskCreateBody,
    TaskCreateBodyDep,
    TaskStartBody,
    openapi_body,
    parse_request_body,
)
from .history import newest_artifacts_by_file
from .payloads import public_task_envelope, task_request_errors
from .records import create_task_for_actor

router = APIRouter()


def _prepare_task_start(task_id: str, ctx: AppContext, actor: Actor, body: TaskStartBody) -> PreparedStart:
    task = get_task_for_actor(ctx.task_store, task_id, actor)
    ensure_task_project_writable(ctx, task)
    raw_assignments = body.assignments
    with task_request_errors():
        return prepare_task_start(
            ctx,
            task,
            raw_assignments=raw_assignments,
            assignments=assignment_list(raw_assignments),
            agent_requested=body.requests_agent(),
        )


@router.post("/tasks/runs", status_code=202, openapi_extra=openapi_body(TaskCreateBody))
async def create_and_start_task(
    request: Request, ctx: AppContextDep, *, _request_body: TaskCreateBodyDep
) -> dict[str, Any]:
    """Create a task and start its run in a single round-trip."""
    actor = await run_in_threadpool(request_actor, request, ctx.auth_store)
    task = await run_in_threadpool(create_task_for_actor, request, ctx, actor, _request_body)
    raw_result = await _start_created_task(task, ctx, actor, _request_body)
    result = public_task_envelope(raw_result)
    if (session := result.get("session")) and session.get("workflowRuns") and "events" not in session:
        result["session"] = await run_in_threadpool(workflow_transcript, ctx.session_store, session)
    return result


async def _start_created_task(
    task: dict[str, Any], ctx: AppContext, actor: Actor, body: TaskCreateBody
) -> dict[str, Any] | DispatchResult:
    def _prepare() -> PreparedStart:
        ensure_task_project_writable(ctx, task)
        raw_assignments = body.assignments
        return prepare_task_start(
            ctx,
            task,
            raw_assignments=raw_assignments,
            assignments=assignment_list(raw_assignments),
            agent_requested=False,
        )

    try:
        prepared = await run_in_threadpool(_prepare)
    except TaskRequestError as error:
        return {
            "task": task,
            "dispatch": {"state": "rejected", "code": error.detail, "message": error.detail},
        }
    except HTTPException as error:
        message = error.detail if isinstance(error.detail, str) else "Unable to start task."
        return {
            "task": task,
            "dispatch": {"state": "rejected", "code": message, "message": message},
        }
    if isinstance(prepared, dict):
        return prepared
    prepared_task, _agent, assignments = prepared
    return await start_prepared_task(
        ctx, prepared_task, assignments, actor, automation_store=ctx.automation_store
    )


@router.post("/tasks/{task_id}/runs", status_code=202, openapi_extra=openapi_body(TaskStartBody))
async def start_task(
    task_id: str, request: Request, ctx: AppContextDep
) -> dict[str, Any]:
    # Every answer below carries a task (often the routine definition).
    result = public_task_envelope(await _start_task(task_id, request, ctx))
    if (session := result.get("session")) and session.get("workflowRuns") and "events" not in session:
        result["session"] = await run_in_threadpool(workflow_transcript, ctx.session_store, session)
    return result


async def _start_task(
    task_id: str, request: Request, ctx: AppContext
) -> dict[str, Any] | DispatchResult:
    actor = await run_in_threadpool(request_actor, request, ctx.auth_store)
    body = await parse_request_body(request, TaskStartBody)
    prepared = await run_in_threadpool(_prepare_task_start, task_id, ctx, actor, body)
    if isinstance(prepared, dict):
        return prepared
    task, _agent, assignments = prepared
    return await start_prepared_task(
        ctx, task, assignments, actor, automation_store=ctx.automation_store
    )


def _prepare_task_pickup(task_id: str, ctx: AppContext, actor: Actor, body: dict[str, Any]) -> Any:
    current = get_task_for_actor(ctx.task_store, task_id, actor)
    with task_request_errors():
        return _pick_up(ctx, actor, current, body)


def _ensure_pickup_allowed(ctx: AppContext, current: dict[str, Any]) -> None:
    task_id = current["id"]
    ensure_task_project_writable(ctx, current)
    ensure_issue_in_project(current)
    if current.get("status") not in ("backlog", "assigned", "queued"):
        raise HTTPException(409, "task_not_dispatchable")
    if ctx.task_store.open_prerequisites_for([task_id]).get(task_id):
        raise HTTPException(409, "task_prerequisites_open")
    if (dispatch_claim_active(current) or ctx.registry.daemon_store.active_run_request_for_task(task_id)
            or task_has_active_linked_session(ctx.session_store, current)):
        raise HTTPException(409, "task_execution_active")
    if current.get("isRoutine"):
        raise HTTPException(409, "automation_pickup_forbidden")
    if current.get("assignedTeamId"):
        raise HTTPException(409, "team_task_requires_team_start")
    if current.get("assignedWorkflowId"):
        raise HTTPException(409, "workflow_task_requires_workflow_start")


def _pick_up(
    ctx: AppContext, actor: Actor, current: dict[str, Any], body: dict[str, Any]
) -> tuple[dict[str, Any], str, str]:
    task_id = current["id"]
    _ensure_pickup_allowed(ctx, current)
    agent_id = string_field(body, "agentId") or string_field(body, "assignedAgentId")
    logical_agent = logical_agent_for_assignment(
        ctx,
        actor,
        agent_id,
        expected_user_id=current.get("assigneeUserId")
        or current.get("ownerUserId")
        or actor["userId"],
    )
    if not logical_agent or not agent_id:
        raise HTTPException(400, "agentId is required to pick up a task.")
    agent = logical_agent["executorKind"]
    # Agent lookup may race an owner decision. Lock only the final checks
    # and write, including same-status changes to the execution target.
    with ctx.registry.dispatch_lock, ctx.task_store.task_write_scope(task_id) as locked:
        if (locked.get("deletedAt") or locked.get("isRoutine") or locked["status"] != current["status"]
                or not TaskDispatchAssignment.capture(current).matches(locked)):
            raise HTTPException(409, "task_not_dispatchable")
        _ensure_pickup_allowed(ctx, locked)
        validate_project_task_assignment(ctx, locked, assigned_agent_id=agent_id, assigned_team_id=None)
        try:
            task = update_task_unless_dispatching(ctx, task_id, {
                "assigneeUserId": logical_agent["supervisorUserId"],
                "status": "assigned",
                "expectedStatus": locked["status"],
                "expectedExecutionRevision": (locked.get("executionOwner") or {}).get("revision", 0),
                "assignedAgent": agent,
                "assignedAgentId": agent_id,
                "assignedTeamId": None,
            })
        except ValueError as error:
            raise HTTPException(409, str(error)) from error
    return task, agent_id, agent


@router.post("/tasks/{task_id}/pickups", status_code=202)
async def pickup_task(
    task_id: str, request: Request, ctx: AppContextDep
) -> dict[str, Any]:
    actor = await run_in_threadpool(request_actor, request, ctx.auth_store)
    body = await json_body(request)
    task, agent_id, agent = await run_in_threadpool(_prepare_task_pickup, task_id, ctx, actor, body)
    result = await start_task_on_ready_node(
        ctx,
        task,
        actor,
        assignments=[
            {
                "agentId": agent_id,
                "agent": agent,
            }
        ],
    )
    if not result:
        raise HTTPException(409, "task_not_dispatchable")
    logger.info(
        "Task picked up",
        task_id=task_id,
        session_id=(result.get("session") or {}).get("id"),
        agent=agent,
    )
    return public_task_envelope(result)


# A routine that has run nightly for a year has hundreds of occurrences; the
# ledger answers "is this healthy lately", so it reads recent runs by default.
RUN_LEDGER_LIMIT = 30
RUN_LEDGER_MAX_LIMIT = 200


def run_row(
    ctx: Any, task: dict[str, Any], *, artifact_sessions: dict[str, dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """One run of `task`, summarized for the ledger.

    Timing comes from the status events rather than the snapshot: `updatedAt`
    moves for edits that have nothing to do with the run, and a run that is
    still going has no end at all.
    """
    started_at: str | None = None
    ended_at: str | None = None
    failure_message: str | None = None
    for event in task.get("events", []):
        if event.get("type") != "task.status":
            continue
        status = event.get("status")
        if status == "running" and started_at is None:
            started_at = event.get("timestamp")
        elif status in RUN_TERMINAL_STATUSES:
            ended_at = event.get("timestamp")
            failure_message = event.get("reason") if status == "blocked" else None
    if task.get("status") not in RUN_TERMINAL_STATUSES:
        ended_at = None
        failure_message = None
    session_ids = list(task.get("linkedSessionIds") or [])
    if artifact_sessions is None:
        artifact_sessions = (
            ctx.session_store.list_artifact_sources(set(session_ids), task.get("ownerUserId"))
            if session_ids else {}
        )
    usage = task_usage(task, artifact_sessions)
    artifacts = newest_artifacts_by_file(
        ctx, [(task["id"], session_id) for session_id in session_ids], owner_user_id=task.get("ownerUserId"),
        artifact_sessions=artifact_sessions,
    )
    return {
        "taskId": task["id"],
        "scheduledFor": task.get("scheduledFor") or task.get("dueDate"),
        "status": task.get("status"),
        "createdAt": task.get("createdAt"),
        "startedAt": started_at,
        "endedAt": ended_at,
        "failureMessage": failure_message,
        "sessionIds": session_ids,
        "latestSessionId": session_ids[-1] if session_ids else None,
        "artifactCount": len(artifacts),
        **({"usage": usage} if usage else {}),
        # The folder this run's deliverables live in, relative to the shared
        # workspace the Runs tab browses; null when the workspace is that folder.
        "artifactsDir": task_artifacts_dir(task),
        "triggerKind": task.get("routineTriggerKind"),
        "triggerSummary": task.get("routineTriggerSummary"),
    }


@router.get("/tasks/{task_id}/runs")
def task_runs(
    task_id: str,
    request: Request,
    ctx: AppContextDep,
    limit: int = RUN_LEDGER_LIMIT,
    before: str | None = Query(default=None, max_length=256),
) -> dict[str, Any]:
    """The task's run ledger — one row per run, newest first.

    A routine never runs itself: the scheduler promotes an occurrence and that
    occurrence carries the run, so a routine's rows are its occurrences. A
    plain task ran as itself and gets a single row, which keeps the ledger one
    component on the client instead of two shapes to switch between.

    Rows are dated by the day the run was scheduled for, so a routine reads as
    a calendar of its runs rather than as promotion bookkeeping.
    """
    if limit < 1:
        raise HTTPException(400, "limit must be at least 1.")
    actor = request_actor(request, ctx.auth_store)
    task = get_task_header_for_actor(ctx.task_store, task_id, actor)
    position = None
    if before is not None:
        parts = before.split("|")
        if len(parts) != 3 or not parts[2]:
            raise HTTPException(400, "Invalid run ledger cursor.")
        try:
            position = parts[0], parts[1], str(UUID(parts[2]))
        except ValueError as error:
            raise HTTPException(400, "Invalid run ledger cursor.") from error
    if not task.get("isRoutine"):
        records = [] if position is not None else ctx.task_store.task_run_records(actor["userId"], [task_id])
        return {"taskId": task_id, "runs": [run_row(ctx, record) for record in records], "nextCursor": None}
    page_size = min(limit, RUN_LEDGER_MAX_LIMIT)
    positions = ctx.task_store.occurrence_positions(
        task_id, actor["userId"], limit=page_size + 1, before=position,
    )
    page = positions[:page_size]
    runs = ctx.task_store.task_run_records(actor["userId"], [key for _, _, key in page])
    artifact_sessions = ctx.session_store.list_artifact_sources(
        {key for run in runs for key in run.get("linkedSessionIds") or []}, actor["userId"],
    )
    rows = {run["id"]: run_row(ctx, run, artifact_sessions=artifact_sessions) for run in runs}
    if rows and task.get("projectId"):
        for entry in history(ctx.task_store.engine, actor["userId"], task_id, list(rows)):
            rows[entry["runId"]].setdefault("reports", []).append(entry)
    return {
        "taskId": task_id,
        "runs": list(rows.values()),
        "nextCursor": "|".join(page[-1]) if len(positions) > page_size else None,
    }
