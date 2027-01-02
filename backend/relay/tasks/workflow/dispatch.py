"""Task entry into the dedicated Workflow runtime.

Claim, frozen ledger, navigation link and execution generation commit together,
including when the very first step waits for approval and has no command yet.
"""
from __future__ import annotations

from typing import Any
from uuid import NAMESPACE_URL, uuid5

from ...agents.routing import AgentRoutingError, resolve_workflow_roster
from ...collaboration.workflow.compilation import compile_workflow
from ...core.computer_identity import computer_id
from ...core.daemon_records import ComputerRunCapacityError
from ...core.task_attachments import TaskAttachmentClientUpdateRequired, require_task_attachment_support
from ...daemon_registry.workflow.tasks import sync_workflow_task
from ...persistence.engine import store_transaction
from ...persistence.events import relay_task_event
from ...persistence.task.protocol import TaskDispatchAssignment
from ...projects.runtime import project_runtime_nodes
from ...security.actor import Actor
from ..assignment import team_for_assignment, validate_project_task_assignment, validate_task_workflow
from ..claims import dispatch_claim_active
from ..dispatch_outcome import TaskDispatchContext, DispatchResult, _result, _record_result
from ..placement import task_goal_text
from ..requests import TaskRequestError
from ..dispatch_failure import record_computer_capacity_wait, record_dispatch_failure
from ..scheduling.admission import record_command_wait
from .acceptance import acceptance_workflow
from ..workspace import resolve_task_workspace


def dispatch_task_workflow(
    ctx: TaskDispatchContext, source: dict[str, Any], actor: Actor, *, record_pending: bool,
) -> DispatchResult:
    registry = ctx.registry
    project = ctx.project_store.get_project(source["projectId"]) if source.get("projectId") else None
    if source.get("projectId") and project is None:
        code = "project_not_found"
        if not record_pending:
            return _record_result(ctx, source["id"], "rejected", code=code)
        # A scheduled task left assigned would be refused again on every tick.
        return _record_pending_failure(ctx, source, code)
    definition = source.get("temporaryWorkflow")
    if not definition and source.get("assignedWorkflowId"):
        definition = ctx.workflow_store.get_workflow(source["assignedWorkflowId"])
    identity = project['computerId'] if project else (definition or source).get('computerId')
    try:
        with registry.dispatch_lock, registry.dispatch_scope([
            node["id"] for node in registry.monitor_nodes()
            if computer_id(node) == identity
        ]), store_transaction(registry.daemon_store.engine), ctx.task_store.task_write_scope(source["id"]) as task:
            if dispatch_claim_active(task) or registry.daemon_store.active_run_request_for_task(task["id"]):
                return _result(task, "queued", code="task_execution_active")
            if task.get("deletedAt") or task.get("status") not in ("backlog", "assigned", "queued"):
                return _result(task, "rejected", code="invalid_state")
            if TaskDispatchAssignment.capture(task) != TaskDispatchAssignment.capture(source):
                return _result(task, "queued", code="dispatch_superseded")
            owner = task["ownerUserId"]
            team = team_for_assignment(ctx, actor, task.get("assignedTeamId"),
                                       expected_user_id=owner, project_id=task.get("projectId"))
            validate_project_task_assignment(ctx, task, assigned_agent_id=None, assigned_team_id=task.get("assignedTeamId"))
            if task.get("acceptancePolicy") == "ai":
                team = acceptance_workflow(ctx, task)
            else:
                team = validate_task_workflow(ctx, task) or team
            if team is None:
                raise ValueError("workflow_definition_required")
            # Compare the exact snapshot about to be compiled, not a separate
            # preflight read. Edits after compilation cannot change this run.
            if task.get("reviewedWorkflowVersion") and task["reviewedWorkflowVersion"] != team.get("version"):
                raise TaskRequestError(409, "task_workflow_review_required")
            project = ctx.project_store.get_project(task['projectId']) if task.get('projectId') else None
            if task.get('projectId') and not project:
                raise ValueError('project_not_found')
            nodes = registry.monitor_nodes()
            candidates = project_runtime_nodes(project, nodes) if project else [
                node for node in nodes
                if computer_id(node) == team['computerId'] and node.get('userId') == owner
                and not node.get('retiredAt') and node.get('online') and not node.get('stale')
                and node.get('status') in ('ready', 'busy', 'running')
            ]
            roster, node = resolve_workflow_roster(
                team["memberAgentIds"], candidates, owner=owner,
                agent_store=ctx.agent_store, placement_store=ctx.agent_placement_store,
            )
            require_task_attachment_support(task.get("attachments", []), node)
            layout, subpath = resolve_task_workspace(
                task, node=node, project_snapshot=project, session_store=registry.store,
            )
            if not task.get('workspaceBinding'):
                task = ctx.task_store.append_event(task['id'], relay_task_event('task.workspace_bound', task['id'], {
                    'binding': {'computerId': team['computerId'], 'layout': layout, 'subpath': subpath,
                                'workspaceRoot': node.get('workspacePath') or '/workspace'},
                }))
            if task["status"] == "backlog":
                task = ctx.task_store.update_task(task["id"], {"status": "assigned"})
            claimed = ctx.task_store.claim_task_for_dispatch(
                task["id"], roster[0]["agent"], expected_assignment=TaskDispatchAssignment.capture(task),
            )
            if not claimed:
                return _result(ctx.task_store.get_task(task["id"]), "queued", code="dispatch_in_progress")
            claim_id = claimed["dispatchClaim"]["id"]
            run_id = str(uuid5(NAMESPACE_URL, "relay.task-workflow.v1:" + claim_id))
            session = registry.stage_workflow_gate({  # continues the Task's own thread when it fits
                "id": run_id, "ownerUserId": owner, "teamId": task.get("assignedTeamId"),
                "projectId": project['id'] if project else None, "computerId": team['computerId'],
                "workspacePath": node.get("workspacePath") or "/workspace",
                "workspaceLayout": layout, "workspaceSubpath": subpath,
                "taskGoal": task_goal_text(claimed),
            }, compile_workflow(team, roster, run_id=run_id, new_run=True), task=claimed, continue_thread=True)
            sid = session["id"]
            ctx.task_store.link_session(task["id"], sid)
            if (session["workflowRuns"][-1]["status"] == "ready" or "parallelSteps" in session["workflowRuns"][-1]):
                session = registry.admit_workflow_first_step(sid)
            else:
                request = registry.daemon_store.active_run_request_for_task(task["id"])
                assert request is not None
                sync_workflow_task(registry, request, session)
            ctx.task_store.clear_dispatch_retry(task["id"])
            ctx.task_store.release_dispatch_claim(task["id"], claim_id)
            updated = ctx.task_store.record_dispatch_outcome(task["id"], "started")
            return _result(updated, "started", session=session)
    except (ValueError, TaskRequestError) as error:
        if not record_pending:
            raise
        if isinstance(error, ComputerRunCapacityError):
            return _record_pending_failure(ctx, source, "capacity_exhausted")
        if isinstance(error, AgentRoutingError):
            return _record_pending_failure(ctx, source, error.code, message=str(error))
        if isinstance(error, TaskAttachmentClientUpdateRequired):
            return _record_pending_failure(ctx, source, error.code, message=str(error))
        code = error.detail if isinstance(error, TaskRequestError) else str(error)
        if code == "task_workflow_review_required":
            return _record_pending_failure(ctx, source, code, message="Review the updated Workflow before starting this Task.")
        return _record_pending_failure(ctx, source, code)


def _record_pending_failure(
    ctx: TaskDispatchContext, source: dict[str, Any], code: str, *, message: str | None = None,
) -> DispatchResult:
    """Record a retryable wait or a refusal that requires a manual start."""
    registry = ctx.registry
    with registry.dispatch_lock, ctx.task_store.task_write_scope(source["id"]) as current:
        if (not TaskDispatchAssignment.capture(source).matches(current)
            or current.get("status") not in ("backlog", "assigned", "queued")
            or current.get("deletedAt")
            or dispatch_claim_active(current)
            or registry.daemon_store.active_run_request_for_task(source["id"])):
            return _result(current, "queued", code="dispatch_superseded")
        if code == "capacity_exhausted":
            queued = record_computer_capacity_wait(ctx.task_store, current)
            return _result(queued, "queued", code=code, message=queued["dispatchOutcome"]["message"])
        if code == "workflow_computer_unavailable":
            # Failed first-step admission rolled back the original Backlog → Ready
            # transition. Only a requested start may put it back on the queue.
            if current["status"] == "backlog" and source["status"] == "backlog":
                current = ctx.task_store.update_task(current["id"], {"status": "assigned"})
            return record_command_wait(ctx.task_store, current, code=code)
        updated = record_dispatch_failure(ctx.task_store, current, code=code, message=message or code)
        return _result(updated, updated["dispatchOutcome"]["state"], code=code,
                       message=updated["dispatchOutcome"].get("message"))
