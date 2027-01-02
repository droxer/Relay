"""Owner-session decisions for durable workflow gates.

Approval and first-step command publication share a transaction. The dedicated
registry adapter rechecks live admission against the frozen ledger.
"""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, HTTPException, Request

from ...agents.snapshots import PLACEMENT_RELEVANT_AGENT_FIELDS
from ...collaboration.queue import change_queue
from ...collaboration.workflow.events import current_workflow_attempt
from ...collaboration.workflow.parallel import parallel_attempt_index
from ...collaboration.workflow.results import workflow_answer_text
from ...core.model_policy import UNSUPPORTED_REASONING_EFFORT
from ...core.workflows import workflow_thread_matches_snapshot
from ...daemon_registry.workflow.requests import workflow_gate_lock_key, workflow_node_ids, workflow_request_id
from ...daemon_registry.workflow.tasks import sync_workflow_task
from ...persistence.events import relay_event
from ...persistence.resource_lock import resource_transaction
from ...security.request_auth import require_user_session
from ...teams.workflow import validate_workflow_write
from ..actors import chat_service_user_header, get_session_header_for_actor
from ..bodies import JsonBodyDep
from ..deps import AppContext, AppContextDep
from .transcript import workflow_transcript

router = APIRouter()
_FIELDS = frozenset({
    "kind", "workflowRunId", "workflowStepId", "workflowAttempt",
    "assignmentId", "expectedRevision",
})


def assert_workflow_owner_session(
    request: Request, ctx: AppContext, session: dict[str, Any],
) -> None:
    """A stop/deletion must not turn service access into workflow authority.

    Keep the owner's exit available after Project/Agent admission becomes
    invalid. Only the recorded owner's real session is needed to stop work.
    Legacy Threads retain their existing authorization behavior.
    """
    if not session.get("workflowRuns"):
        return
    if chat_service_user_header(request):
        raise HTTPException(403, "workflow_owner_session_required")
    account = require_user_session(request, ctx.auth_store)
    if account.get("userId") != session.get("ownerUserId"):
        raise HTTPException(403, "workflow_owner_required")


def _validate_body(body: dict[str, Any]) -> None:
    kind = body.get("kind")
    fields = _FIELDS
    if kind == "resume":
        fields = fields | (body.keys() & {"answer", "extraMinutes", "extraTokens"})
        for key, maximum in (("extraMinutes", 10080), ("extraTokens", 100_000_000)):
            if key in body and (type(body[key]) is not int or not 1 <= body[key] <= maximum):
                raise HTTPException(400, "workflow_budget_invalid")
    elif kind in ("answer", "guide"):
        fields = fields | {"answer"}
    elif kind == "rework":
        fields = fields | {"redoStepId"}
    if set(body) != fields or kind not in ("approve", "reject", "retry", "cancel", "answer", "rework", "pause", "resume", "guide"):
        raise HTTPException(400, "workflow_gate_decision_invalid")
    if "answer" in body:
        try:
            body["answer"] = workflow_answer_text(body["answer"])
        except ValueError as error:
            raise HTTPException(400, str(error)) from error
    for key in ("workflowRunId", "workflowStepId", "assignmentId", *(("redoStepId",) if kind == "rework" else ())):
        value = body[key]
        if not isinstance(value, str) or not value.strip() or len(value) > 200:
            raise HTTPException(400, "workflow_gate_identity_invalid")
    for key, minimum in (("workflowAttempt", 1), ("expectedRevision", 0)):
        if type(body[key]) is not int or body[key] < minimum:
            raise HTTPException(400, "workflow_gate_revision_invalid")


def _retry_profile(
    ctx: AppContext, session: dict[str, Any], decision: dict[str, Any],
) -> dict[str, Any] | None:
    """Refresh only the model of the step the owner is sending back to work."""
    run = current_workflow_attempt(session, {**decision, "sessionId": session["id"]})
    if decision["kind"] == "rework":
        # The binding names the review. Only the frozen loop chooses the developer.
        if "parallelSteps" in run or not run.get("loop"):
            return None
        index = run["loop"]["startIndex"]
    else:
        index = parallel_attempt_index(run, decision) if "parallelSteps" in run else run["currentIndex"]
    step = run["assignments"][index]
    version = step.get("agentVersion")
    if type(version) is not int:
        return None
    agent = ctx.agent_store.get_agent(step["agentId"], for_update=True)
    if (not agent or agent.get("deletedAt") or not agent.get("enabled")
            or agent.get("supervisorUserId") != session["ownerUserId"]
            or agent["version"] <= version):
        return None
    # The assignment doesn't include the Agent's skill policy. Compare the
    # recorded version before allowing a newer model to cross the version fence.
    previous = ctx.agent_store.get_agent_version(step["agentId"], version)
    protected = (PLACEMENT_RELEVANT_AGENT_FIELDS - {"modelPolicy"}) | {"computerId", "executorKind"}
    if not previous or any(previous.get(key) != agent.get(key) for key in protected):
        return None
    return {"version": agent["version"], "modelPolicy": agent["modelPolicy"]}


@router.post("/threads/{session_id}/workflow-decisions")
def workflow_decision(
    session_id: str, request: Request, ctx: AppContextDep, *, _request_body: JsonBodyDep,
) -> dict[str, Any]:
    if chat_service_user_header(request):
        raise HTTPException(403, "workflow_owner_session_required")
    account = require_user_session(request, ctx.auth_store)
    owner = account.get("userId")
    # Do not let user input overwrite the event type, timestamp or audit actor.
    _validate_body(_request_body)
    if not owner:
        raise HTTPException(403, "workflow_owner_required")
    try:
        initial = ctx.session_store.get_session_header(session_id)
    except KeyError as error:
        raise HTTPException(404, "Session not found.") from error
    if initial.get("ownerUserId") != owner:
        raise HTTPException(403, "workflow_owner_required")
    with ctx.registry.dispatch_lock, ctx.registry.dispatch_scope(
        workflow_node_ids(initial),
    ), resource_transaction(
        ctx.registry.daemon_store.engine, workflow_gate_lock_key(session_id),
    ), ctx.session_store.mutation_scope(session_id):
        session = get_session_header_for_actor(ctx.session_store, session_id, {"userId": owner, "isAdmin": False})
        if _request_body["kind"] in ("retry", "cancel", "answer", "rework", "pause", "resume", "guide"):
            try:
                decision = {**_request_body, "actorUserId": owner}
                if decision["kind"] in ("retry", "rework") and (profile := _retry_profile(ctx, session, decision)):
                    decision["retryProfile"] = profile
                result = ctx.registry.decide_workflow_recovery(session_id, decision)
                if decision["kind"] == "cancel" and (result.get("messageQueue") or {}).get("messages"):
                    change_queue(ctx.session_store, session_id, "pause")
                    result = ctx.session_store.get_session_header(session_id)
            except ValueError as error:
                if decision["kind"] == "retry" and str(error) == UNSUPPORTED_REASONING_EFFORT:
                    raise HTTPException(409, {"code": "unsupported_reasoning_effort", "message": str(error)}) from error
                raise HTTPException(409, str(error)) from error
            return {
                **workflow_transcript(ctx.session_store, result),
                "execution": ctx.execution_lifecycle.status(result),
            }
        project_id = session.get("projectId")
        project = ctx.project_store.get_project(project_id) if project_id else None
        if project_id and (not project or project.get("ownerUserId") != owner):
            raise HTTPException(403, "workflow_project_owner_required")
        run = next((item for item in session.get("workflowRuns", [])
                    if item["workflowRunId"] == _request_body["workflowRunId"]), None)
        if not run or session.get("activeWorkflowRunId") != run["workflowRunId"]:
            raise HTTPException(409, "workflow_run_mismatch")
        snapshot = run["teamSnapshot"]
        if not workflow_thread_matches_snapshot(session, snapshot) or (
            project is not None and project["computerId"] != snapshot["computerId"]
        ):
            raise HTTPException(409, "workflow_scope_mismatch")
        try:
            if _request_body["kind"] == "approve":
                # Use the frozen definition, not the Team's latest edit. This
                # check is not a grant for later dispatch; live admission must
                # also be checked immediately before each command.
                validate_workflow_write(ctx, owner, snapshot)
            result = ctx.session_store.append_event(session_id, relay_event(
                "workflow.gate_decided", session_id,
                {**_request_body, "actorUserId": owner},
            ), hydrate_events=False)
            if _request_body["kind"] == "approve":
                result = ctx.registry.admit_workflow_first_step(
                    session_id, validate=lambda snapshot: validate_workflow_write(ctx, owner, snapshot),
                )
            else:
                workflow_request = ctx.registry.daemon_store.get_run_request(workflow_request_id(run))
                if workflow_request:
                    sync_workflow_task(ctx.registry, workflow_request, result)
        except ValueError as error:
            raise HTTPException(409, str(error)) from error
        return {**workflow_transcript(ctx.session_store, result), "execution": ctx.execution_lifecycle.status(result)}
